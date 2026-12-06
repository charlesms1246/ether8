// Chain access. The RPC URL can carry a key, so this module is server-only.
import "server-only";
import {
  type AbiEvent,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  fallback,
  http,
} from "viem";
import { sepolia } from "viem/chains";
import { config } from "./config";

export const CHAIN = sepolia;
export const EXPLORER = CHAIN.blockExplorers.default.url;

/** Blocks back from the head that the RPC still serves logs for (publicnode prunes older ones). */
const RECENT_LOG_SPAN = 9_000n;
const RPC_LOG_CHUNK = 5_000n;
const ETHERSCAN_PAGE = 1_000;

let cached: { key: string; client: PublicClient } | null = null;

/** CCIP-Read stays off here: a gateway answer is only followed where it is shown as one. */
export function client(): PublicClient {
  const { rpcUrls } = config();
  if (rpcUrls.length === 0) throw new Unavailable("no RPC endpoint is configured (SEPOLIA_RPC_URL)");
  const key = rpcUrls.join("|");
  if (cached?.key !== key) {
    cached = {
      key,
      client: createPublicClient({
        chain: CHAIN,
        transport: fallback(rpcUrls.map((url) => http(url, { timeout: 12_000, retryCount: 1 }))),
        batch: { multicall: { wait: 0 } },
        ccipRead: false,
      }) as PublicClient,
    };
  }
  return cached.client;
}

/** A client that follows EIP-3668 offchain lookups, for search resolution. */
export function ccipClient(): PublicClient {
  const { rpcUrls } = config();
  if (rpcUrls.length === 0) throw new Unavailable("no RPC endpoint is configured (SEPOLIA_RPC_URL)");
  return createPublicClient({
    chain: CHAIN,
    transport: fallback(rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 1 }))),
  }) as PublicClient;
}

/** A failure that is shown to the reader as "data unavailable", with its reason. */
export class Unavailable extends Error {}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** Turns any failure into a shown reason; never into made-up data. */
export async function attempt<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: describe(error) };
  }
}

export function describe(error: unknown): string {
  if (error instanceof Unavailable) return error.message;
  const e = error as { shortMessage?: string; details?: string; message?: string };
  const text = e?.shortMessage ?? e?.message ?? String(error);
  // RPC errors can echo the request URL, which may hold a key.
  return text.replace(/https?:\/\/\S+/g, "<rpc>").split("\n")[0].slice(0, 240);
}

export type DecodedLog = {
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
};

export type LogScan = { logs: DecodedLog[]; from: bigint; to: bigint; source: "rpc" | "etherscan" };

type LogQuery = {
  address: Address;
  events: readonly AbiEvent[];
  /** Indexed argument filter, applied when exactly one event is queried. */
  args?: Record<string, unknown>;
  fromBlock: bigint;
  toBlock: bigint;
};

const isPruned = (error: unknown) => /prun|history|not available|missing trie/i.test(describe(error));

async function rpcLogs(q: LogQuery): Promise<DecodedLog[]> {
  const c = client();
  const out: DecodedLog[] = [];
  for (let start = q.fromBlock; start <= q.toBlock; start += RPC_LOG_CHUNK) {
    const end = start + RPC_LOG_CHUNK - 1n < q.toBlock ? start + RPC_LOG_CHUNK - 1n : q.toBlock;
    for (let attempt = 1; ; attempt++) {
      try {
        const logs = await c.getLogs({
          address: q.address,
          events: q.events,
          args: q.events.length === 1 ? (q.args as never) : undefined,
          fromBlock: start,
          toBlock: end,
          strict: true,
        } as never);
        for (const log of logs as unknown as {
          eventName: string;
          args: Record<string, unknown>;
          blockNumber: bigint;
          transactionHash: Hex;
          logIndex: number;
        }[]) {
          out.push({
            eventName: log.eventName,
            args: log.args,
            blockNumber: log.blockNumber,
            transactionHash: log.transactionHash,
            logIndex: log.logIndex,
          });
        }
        break;
      } catch (error) {
        // The load-balanced RPC answers some requests from nodes that pruned the range.
        if (attempt >= 3) throw error;
        await new Promise((done) => setTimeout(done, 250 * attempt));
      }
    }
  }
  return out;
}

type EtherscanLog = { topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex; logIndex: Hex };

/** The free Etherscan tier allows three calls a second; calls are spaced across the process. */
const ETHERSCAN_GAP_MS = 400;
let etherscanQueue: Promise<unknown> = Promise.resolve();

export function etherscan<T>(params: Record<string, string>): Promise<T> {
  const run = async (): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      const query = new URLSearchParams({ chainid: String(CHAIN.id), ...params });
      const response = await fetch(`https://api.etherscan.io/v2/api?${query}`, { cache: "no-store" });
      if (!response.ok) throw new Unavailable(`log index answered HTTP ${response.status}`);
      const body = (await response.json()) as { message?: string; result?: unknown };
      if (typeof body.result === "string" && /rate limit/i.test(body.result) && attempt < 5) {
        await new Promise((done) => setTimeout(done, ETHERSCAN_GAP_MS * attempt));
        continue;
      }
      return body as T;
    }
  };
  const next = etherscanQueue.then(run, run);
  etherscanQueue = next.catch(() => undefined).then(() => new Promise((done) => setTimeout(done, ETHERSCAN_GAP_MS)));
  return next;
}

async function etherscanLogs(q: LogQuery, key: string): Promise<DecodedLog[]> {
  const out: DecodedLog[] = [];
  // One event: filter by its topics. Several: fetch the address's logs once and decode locally.
  const topics =
    q.events.length === 1
      ? encodeEventTopics({ abi: [q.events[0]], eventName: q.events[0].name, args: q.args as never } as never)
      : [];
  for (let page = 1; ; page++) {
    const params: Record<string, string> = {
      module: "logs",
      action: "getLogs",
      address: q.address,
      fromBlock: q.fromBlock.toString(),
      toBlock: q.toBlock.toString(),
      page: String(page),
      offset: String(ETHERSCAN_PAGE),
      apikey: key,
    };
    topics.forEach((topic, i) => {
      if (!topic || Array.isArray(topic)) return;
      params[`topic${i}`] = topic;
      if (i > 0) params[`topic0_${i}_opr`] = "and";
    });
    const body = await etherscan<{ message: string; result: EtherscanLog[] | string }>(params);
    if (!Array.isArray(body.result)) {
      if (/no records/i.test(body.message)) break;
      throw new Unavailable(`log index: ${String(body.result).slice(0, 120)}`);
    }
    for (const raw of body.result) {
      try {
        const decoded = decodeEventLog({ abi: q.events, topics: raw.topics as [Hex, ...Hex[]], data: raw.data, strict: true });
        out.push({
          eventName: decoded.eventName as string,
          args: decoded.args as unknown as Record<string, unknown>,
          blockNumber: BigInt(raw.blockNumber),
          transactionHash: raw.transactionHash,
          logIndex: raw.logIndex === "0x" ? 0 : Number(BigInt(raw.logIndex)),
        });
      } catch {
        // another event of the same contract
      }
    }
    if (body.result.length < ETHERSCAN_PAGE) break;
  }
  return out;
}

/**
 * Logs in a bounded block range. Recent ranges come from the RPC; older ones, which public nodes
 * prune, from the Etherscan log index when a key is configured. Sorted by position on chain.
 */
export async function scanLogs(q: LogQuery): Promise<LogScan> {
  const { etherscanKey } = config();
  const head = await client().getBlockNumber();
  const toBlock = q.toBlock > head ? head : q.toBlock;
  const query = { ...q, toBlock };
  const old = head - q.fromBlock > RECENT_LOG_SPAN;
  let logs: DecodedLog[];
  let source: LogScan["source"];
  if (old && etherscanKey) {
    logs = await etherscanLogs(query, etherscanKey);
    source = "etherscan";
  } else {
    try {
      logs = await rpcLogs(query);
      source = "rpc";
    } catch (error) {
      if (!etherscanKey || !isPruned(error)) throw error;
      logs = await etherscanLogs(query, etherscanKey);
      source = "etherscan";
    }
  }
  logs.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
  return { logs, from: q.fromBlock, to: toBlock, source };
}
