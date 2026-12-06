// Follows blocks (or walks a range), reads each block's access list, and classifies every write to
// the name tree. Alarms go to the store; timing rows to the timing log.
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { type Address, type Hex, keccak256, toEventSelector } from "viem";
import type { Alarm, AlarmStore, Coverage } from "./alarms.ts";
import type { BalSource, BlockAccessList, Request } from "./bal.ts";
import { type BlockInfo, type Finding, type Planned, type TimingRow, type Tx, type WatchSet, classify } from "./policy.ts";

export { AlarmStore, serve } from "./alarms.ts";
export { jsonRpc, rpcBalSource, traceBalSource } from "./bal.ts";
export { watchSet } from "./tree.ts";

const SEED_DEGRADED = toEventSelector("SeedDegraded(uint64)");

/** What the watch set covers, as the feed publishes it. */
export function coverageOf(set: WatchSet): Coverage {
  const watched = [...set.watched.values()];
  return {
    providers: watched
      .filter((w) => w.role === "provider-resolver" && w.provider && w.label)
      .map((w) => ({ address: w.provider!, label: w.label!, resolver: w.address })),
    intents: watched.filter((w) => w.role === "title-registry" && w.intent).map((w) => w.intent!),
  };
}

/** One planned operator call: its transaction hash, or its target, selector and argument hash
 *  (`keccak256` of the calldata after the selector). `expires` is unix seconds. */
export type PlannedCall = { tx?: Hex; to?: Address; selector?: Hex; argsHash?: Hex; expires?: number; note?: string };

/**
 * Planned operator calls from a JSON file `{ "calls": [PlannedCall, ...] }` that the operator
 * writes before a planned change. It is read on every check, so it can change while the watcher
 * runs. Only a transaction from `operator()` can match.
 */
export function plannedCalls(path: string, operator: () => Address | undefined, now = () => Date.now() / 1000): Planned {
  return (tx) => {
    const op = operator();
    if (!op || tx.from.toLowerCase() !== op.toLowerCase()) return false;
    let calls: PlannedCall[];
    try {
      calls = (JSON.parse(readFileSync(path, "utf8")) as { calls: PlannedCall[] }).calls ?? [];
    } catch {
      return false;
    }
    const selector = tx.input.slice(0, 10).toLowerCase();
    const argsHash = keccak256(`0x${tx.input.slice(10)}`);
    return calls.some(
      (c) =>
        (c.expires === undefined || c.expires > now()) &&
        (c.tx
          ? c.tx.toLowerCase() === tx.hash.toLowerCase()
          : c.to !== undefined &&
            c.selector !== undefined &&
            c.argsHash !== undefined &&
            tx.to?.toLowerCase() === c.to.toLowerCase() &&
            selector === c.selector.toLowerCase() &&
            argsHash === c.argsHash.toLowerCase()),
    );
  };
}
const COLUMNS = ["block", "timestamp", "target", "address", "txIndex", "tx", "from", "selector", "writes", "reads", "phase"] as const;

/** Timing rows as JSONL and CSV, both appended. */
export class TimingLog {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    if (!existsSync(`${dir}/timing.csv`)) appendFileSync(`${dir}/timing.csv`, COLUMNS.join(",") + "\n");
  }
  write(rows: readonly TimingRow[]) {
    for (const row of rows) {
      appendFileSync(`${this.dir}/timing.jsonl`, JSON.stringify(row) + "\n");
      appendFileSync(`${this.dir}/timing.csv`, COLUMNS.map((c) => row[c] ?? "").join(",") + "\n");
    }
  }
}

export type BlockReport = {
  block: number;
  /** Whether anything watched or timed was in the block. */
  touched: boolean;
  alarms: Alarm[];
  timing: TimingRow[];
  /** Milliseconds spent fetching the access list. */
  balMs: number;
  entries: number;
};

type RpcTx = { hash: Hex; from: Address; to: Address | null; input: Hex; transactionIndex: Hex };
type RpcBlock = { number: Hex; hash: Hex; timestamp: Hex; transactions: RpcTx[] };

export type WatcherOptions = {
  source: BalSource;
  /** Reads blocks and logs; may be a different node from the one serving access lists. */
  request: Request;
  store: AlarmStore;
  set: WatchSet;
  /** Reads the watch set again after a write that can change it (a new provider, say). */
  reload?: () => Promise<WatchSet>;
  /** Operator calls announced in advance; see `plannedCalls`. */
  planned?: Planned;
  timing?: TimingLog;
};

export class Watcher extends EventEmitter {
  set: WatchSet;
  readonly options: WatcherOptions;
  constructor(options: WatcherOptions) {
    super();
    this.options = options;
    options.store.coverage = coverageOf(options.set);
    this.set = options.set;
  }

  private relevant(bal: BlockAccessList): boolean {
    const { watched, consentAccounts, timing, scoreBook, anchor } = this.set;
    return bal.some(
      (e) =>
        watched.has(e.address) ||
        e.address === anchor?.address ||
        (consentAccounts.has(e.address) && e.codeChanges.length > 0) ||
        timing.some((t) => t.address === e.address) ||
        (scoreBook !== undefined && e.address === scoreBook.toLowerCase()),
    );
  }

  private async fetch(number: bigint) {
    const started = performance.now();
    const bal = await this.options.source.get(number);
    return { bal, balMs: performance.now() - started };
  }

  async processBlock(number: bigint, fetched?: { bal: BlockAccessList; balMs: number }): Promise<BlockReport> {
    const { source, request, store, timing } = this.options;
    const { bal, balMs } = fetched ?? (await this.fetch(number));
    if (!this.relevant(bal)) {
      return { block: Number(number), touched: false, alarms: [], timing: [], balMs, entries: bal.length };
    }

    const raw = (await request("eth_getBlockByNumber", [`0x${number.toString(16)}`, true])) as RpcBlock | null;
    if (!raw) throw new Error(`block ${number} not found`);
    const block: BlockInfo = { number, hash: raw.hash, timestamp: BigInt(raw.timestamp) };
    const txs: Tx[] = raw.transactions.map((t) => ({
      index: Number(BigInt(t.transactionIndex)),
      hash: t.hash,
      from: t.from,
      to: t.to,
      input: t.input,
    }));
    const result = classify(block, bal, txs, this.set, this.options.planned ?? (() => false));

    const scoreBook = this.set.scoreBook?.toLowerCase();
    const findings: Finding[] = [...result.findings];
    if (scoreBook && bal.some((e) => e.address === scoreBook && e.storageChanges.length > 0)) {
      findings.push(...(await this.seedDegraded(number, block, txs, scoreBook as Address)));
    }
    const alarms = store.add(findings, source.kind);
    timing?.write(result.timing);
    for (const alarm of alarms) this.emit(alarm.blocking ? "alarm" : "notice", alarm);
    if (result.reload && this.options.reload) {
      try {
        this.set = await this.options.reload();
        store.coverage = coverageOf(this.set);
      } catch (error) {
        // e.g. the root now points elsewhere: that write is already an alarm; keep watching the
        // tree as it was rather than stop
        this.emit("fault", error);
      }
    }
    return { block: Number(number), touched: true, alarms, timing: result.timing, balMs, entries: bal.length };
  }

  private async seedDegraded(number: bigint, block: BlockInfo, txs: Tx[], scoreBook: Address): Promise<Finding[]> {
    const hex = `0x${number.toString(16)}`;
    const logs = (await this.options.request("eth_getLogs", [
      { address: scoreBook, topics: [SEED_DEGRADED], fromBlock: hex, toBlock: hex },
    ])) as { transactionIndex: Hex; topics: Hex[] }[];
    return logs.map((log) => {
      const index = Number(BigInt(log.transactionIndex));
      const tx = txs[index];
      return {
        kind: "seed_degraded",
        block: Number(number),
        timestamp: Number(block.timestamp),
        address: scoreBook,
        slot: null,
        value: null,
        tx: tx?.hash ?? null,
        txIndex: index,
        from: tx ? (tx.from.toLowerCase() as Address) : null,
        to: tx?.to ? (tx.to.toLowerCase() as Address) : null,
        selector: tx ? (tx.input.slice(0, 10) as Hex) : null,
        reason: `epoch ${BigInt(log.topics[1])} closed on the predictable fallback seed`,
        // the prober assignment is predictable; no title's tree changed
        blocking: false,
      } satisfies Finding;
    });
  }

  /** Walks `[from, to]` in order, fetching up to `ahead` access lists in advance. */
  async run(from: bigint, to: bigint, onBlock?: (report: BlockReport) => void, ahead = 4, signal?: AbortSignal): Promise<BlockReport[]> {
    const reports: BlockReport[] = [];
    const pending = new Map<bigint, ReturnType<Watcher["fetch"]>>();
    const prefetch = (n: bigint) => {
      if (n > to || pending.has(n)) return;
      const p = this.fetch(n);
      p.catch(() => {}); // awaited below
      pending.set(n, p);
    };
    for (let n = from; n <= to && !signal?.aborted; n++) {
      for (let k = 0n; k < BigInt(ahead); k++) prefetch(n + k);
      const fetched = await pending.get(n)!;
      pending.delete(n);
      const report = await this.processBlock(n, fetched);
      reports.push(report);
      onBlock?.(report);
    }
    return reports;
  }

  /**
   * Follows the head, `lag` blocks behind it (a load-balanced node can serve a stale head). It
   * starts after the store's cursor if there is one, so a restart first backfills what it missed,
   * and marks each block processed, in order, only once it is.
   */
  async follow(options: { from?: bigint; lag?: number; pollMs?: number; signal?: AbortSignal; onBlock?: (r: BlockReport) => void }) {
    const { store } = this.options;
    const lag = BigInt(options.lag ?? 2);
    const head = async () => BigInt((await this.options.request("eth_blockNumber", [])) as Hex) - lag;
    let next = options.from ?? (store.cursor !== null ? BigInt(store.cursor) + 1n : await head());
    while (!options.signal?.aborted) {
      const target = await head().catch(() => next - 1n);
      if (next <= target) {
        try {
          await this.run(next, target, (report) => {
            store.processed(report.block);
            next = BigInt(report.block) + 1n;
            options.onBlock?.(report);
          }, 4, options.signal);
        } catch (error) {
          // "error" would throw without a listener; a fault only pauses until the next poll
          this.emit("fault", error);
        }
      }
      if (options.signal?.aborted) break;
      await new Promise((done) => setTimeout(done, options.pollMs ?? 4_000));
    }
  }
}
