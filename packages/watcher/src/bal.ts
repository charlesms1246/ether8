// Block access lists (EIP-7928), from a node that serves them or derived from transaction traces.
//
// What `eth_getBlockAccessList` returns on Sepolia: one entry per touched address with
// `storageChanges` [{ key, changes: [{ index, value }] }], `storageReads` [key], `codeChanges`
// [{ index, code }], `balanceChanges` and `nonceChanges` [{ index, value }]. `index` is the
// transaction's position plus one; 0 is the system calls before the first transaction and n + 1
// the withdrawals after the last. Values are the state after that index. Keys are hex numbers,
// not always padded to 32 bytes.
import { type Address, type Hex, pad } from "viem";

export type Change = { index: number; value: Hex };
export type AccountAccess = {
  /** Lower case. */
  address: Address;
  /** Slot (32 bytes, lower case) to its writes in index order. */
  storageChanges: { slot: Hex; changes: Change[] }[];
  /** Slots read and not written. A trace-derived list without reads leaves this empty. */
  storageReads: Hex[];
  codeChanges: { index: number; code: Hex }[];
};
export type BlockAccessList = AccountAccess[];

export interface BalSource {
  /** `rpc`: the node's own list. `trace`: rebuilt from prestate traces of each transaction. */
  readonly kind: "rpc" | "trace";
  get(block: bigint): Promise<BlockAccessList>;
}

export type Request = (method: string, params: unknown[]) => Promise<unknown>;

/** A JSON-RPC error. Its message never carries the URL, which can hold an API key. */
export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** JSON-RPC over HTTP. */
export function jsonRpc(url: string, timeoutMs = 30_000): Request {
  let id = 0;
  return async (method, params) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new RpcError(-1, `${method}: transport failed (${(error as Error).name})`);
    }
    if (!response.ok) throw new RpcError(-response.status, `${method}: HTTP ${response.status}`);
    const body = (await response.json()) as { result?: unknown; error?: { code: number; message: string } };
    if (body.error) throw new RpcError(body.error.code, `${method}: ${body.error.message}`);
    return body.result;
  };
}

const word = (hex: string) => pad(hex.toLowerCase() as Hex, { size: 32 });
const num = (hex: string) => Number(BigInt(hex));

type RawEntry = {
  address: string;
  storageChanges?: { key?: string; slot?: string; changes: { index: string; value: string }[] }[];
  storageReads?: string[];
  codeChanges?: { index: string; code: string }[];
};

/** The node's list, normalised. */
export function normalise(raw: readonly RawEntry[]): BlockAccessList {
  return raw.map((e) => ({
    address: e.address.toLowerCase() as Address,
    storageChanges: (e.storageChanges ?? []).map((s) => ({
      slot: word((s.key ?? s.slot) as string),
      changes: s.changes.map((c) => ({ index: num(c.index), value: word(c.value) })),
    })),
    storageReads: (e.storageReads ?? []).map(word),
    codeChanges: (e.codeChanges ?? []).map((c) => ({ index: num(c.index), code: c.code.toLowerCase() as Hex })),
  }));
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The node's own list. On Sepolia, publicnode is a pool in which only some backends serve the
 * method (about half the calls answer -32601), and the others may lag the head: both are retried.
 */
export function rpcBalSource(request: Request, attempts = 12, pauseMs = 250): BalSource {
  return {
    kind: "rpc",
    async get(block) {
      let last: unknown;
      for (let i = 0; i < attempts; i++) {
        try {
          const raw = await request("eth_getBlockAccessList", [`0x${block.toString(16)}`]);
          if (raw === null) throw new RpcError(-32000, "eth_getBlockAccessList: block not found");
          return normalise(raw as RawEntry[]);
        } catch (error) {
          last = error;
          const code = error instanceof RpcError ? error.code : 0;
          // a backend without the method, a lagging one, a rate limit or a dropped connection
          if (!(code === -32601 || code === -32000 || code === -32005 || code === -429 || code === -1)) throw error;
          if (code !== -32601) await sleep(pauseMs * (i + 1));
        }
      }
      throw last;
    },
  };
}

type Prestate = Record<string, { code?: string; storage?: Record<string, string> }>;

/** One transaction's writes from a prestate diff trace. A slot in `pre` and missing from `post`
 *  was set to zero (geth and anvil leave zeroes out of `post`). */
export function diffToAccess(
  diff: { pre: Prestate; post: Prestate },
  index: number,
  reads?: Prestate,
): Map<Address, AccountAccess> {
  const out = new Map<Address, AccountAccess>();
  const entry = (address: string) => {
    const key = address.toLowerCase() as Address;
    let e = out.get(key);
    if (!e) out.set(key, (e = { address: key, storageChanges: [], storageReads: [], codeChanges: [] }));
    return e;
  };
  for (const address of new Set([...Object.keys(diff.pre), ...Object.keys(diff.post)])) {
    const pre = diff.pre[address] ?? {};
    const post = diff.post[address];
    if (!post) continue;
    const slots = new Set([...Object.keys(pre.storage ?? {}), ...Object.keys(post.storage ?? {})]);
    for (const slot of slots) {
      const before = BigInt(pre.storage?.[slot] ?? "0x0");
      const after = BigInt(post.storage?.[slot] ?? "0x0");
      if (before === after) continue;
      entry(address).storageChanges.push({ slot: word(slot), changes: [{ index, value: word(`0x${after.toString(16)}`) }] });
    }
    if (post.code !== undefined && post.code.toLowerCase() !== (pre.code ?? "0x").toLowerCase()) {
      entry(address).codeChanges.push({ index, code: post.code.toLowerCase() as Hex });
    }
  }
  for (const [address, state] of Object.entries(reads ?? {})) {
    const e = entry(address);
    const written = new Set(e.storageChanges.map((s) => s.slot));
    for (const slot of Object.keys(state.storage ?? {})) if (!written.has(word(slot))) e.storageReads.push(word(slot));
  }
  return out;
}

/** Merges per-transaction accesses into one block list in transaction order. */
export function mergeAccesses(perTx: Map<Address, AccountAccess>[]): BlockAccessList {
  const block = new Map<Address, AccountAccess>();
  for (const tx of perTx) {
    for (const [address, a] of tx) {
      let e = block.get(address);
      if (!e) block.set(address, (e = { address, storageChanges: [], storageReads: [], codeChanges: [] }));
      for (const s of a.storageChanges) {
        const existing = e.storageChanges.find((x) => x.slot === s.slot);
        if (existing) existing.changes.push(...s.changes);
        else e.storageChanges.push({ slot: s.slot, changes: [...s.changes] });
      }
      e.codeChanges.push(...a.codeChanges);
      for (const r of a.storageReads) if (!e.storageReads.includes(r)) e.storageReads.push(r);
    }
  }
  // a slot written anywhere in the block is not a read
  for (const e of block.values()) {
    const written = new Set(e.storageChanges.map((s) => s.slot));
    e.storageReads = e.storageReads.filter((r) => !written.has(r));
  }
  return [...block.values()];
}

/**
 * A list rebuilt from `debug_traceTransaction` with the prestate tracer: diff mode for the writes,
 * and, if `reads`, plain mode for the slots touched. For a node without `eth_getBlockAccessList`
 * (anvil). It sees only what transactions do: system calls and withdrawals are missing.
 */
export function traceBalSource(request: Request, options: { reads?: boolean } = {}): BalSource {
  const reads = options.reads ?? true;
  return {
    kind: "trace",
    async get(block) {
      const b = (await request("eth_getBlockByNumber", [`0x${block.toString(16)}`, false])) as {
        transactions: Hex[];
      } | null;
      if (!b) throw new RpcError(-32000, "eth_getBlockByNumber: block not found");
      const perTx = await Promise.all(
        b.transactions.map(async (hash, i) => {
          const diff = (await request("debug_traceTransaction", [
            hash,
            { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
          ])) as { pre: Prestate; post: Prestate };
          const touched = reads
            ? ((await request("debug_traceTransaction", [hash, { tracer: "prestateTracer" }])) as Prestate)
            : undefined;
          return diffToAccess(diff, i + 1, touched);
        }),
      );
      return mergeAccesses(perTx);
    },
  };
}
