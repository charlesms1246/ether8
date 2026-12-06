// Service contracts of on-chain protocols, and whether they are in use.
//
// DefiLlama's protocol list gives each protocol's *token*, not the contracts people use. The contracts
// are in the adapters DefiLlama publishes to measure TVL (`projects/<module>` in DefiLlama-Adapters, the `module` field of the protocol):
// factories, vaults, pools, routers. They are read as text, never run: every `0x…` address in the file
// is a candidate. Each candidate is then checked against the chain itself:
//   1. it has code on this chain;
//   2. it is not a plain token: an ERC-20 (`decimals()` answers) that is not also a vault
//      (`asset()`) or a pool (`token0()`, `getReserves()`), since tokens are called all day;
//   3. it is in use: transactions *to* it in the last `txBlocks` blocks (every block of the window is
//      read once, for all candidates), else logs *from* it in the last 10 or 1,000 blocks.
// What the address list cannot say: that an address is the protocol's own. An adapter may name a
// token, a partner's contract or a pool of a rival. `livenessBasis` states what was measured, nothing more.
import { getAddress } from "viem";
import { getTextGuarded } from "../http.ts";
import { type RpcResult, chunks, rpcBatch } from "../rpc.ts";
import { type Activity, type ChainReader, readActivity } from "./onchain.ts";

export const ADAPTER_HOST = "raw.githubusercontent.com";
/**
 * The adapter file of a protocol from the `module` DefiLlama gives it (`aave-v3/index.js`,
 * `layer-zero/index.js`): plain path segments of letters, digits, `.`, `_` and `-` only, never `..`.
 */
export function adapterUrl(module: string): string | null {
  const segments = module.split("/");
  if (segments.length > 4 || !segments.every((s) => /^[A-Za-z0-9._-]+$/.test(s) && !/^\.+$/.test(s))) return null;
  return `https://${ADAPTER_HOST}/DefiLlama/DefiLlama-Adapters/main/projects/${segments.join("/")}`;
}

export type LivenessBasis =
  /** Transactions sent to a service contract in the window. */
  | "service-transactions"
  /** Logs emitted by a service contract, none of them from a transaction to it in the window. */
  | "service-logs"
  /** Only the protocol's token emitted logs (or this entry's venue's token). */
  | "token-logs"
  /** Nothing measured, or nothing found. */
  | "none";

export type ServiceKind = "pool" | "vault" | "contract";

export type Service = {
  address: string;
  kind: ServiceKind;
  /** Transactions to it in `blocks` blocks ending at `toBlock`. */
  txs: number;
  logs: number;
  /** The log window it was read over. */
  logBlocks: number;
};

export type Traits = { erc20: boolean; vault: boolean; pool: boolean };

/** Adds what a service check needs on top of `ChainReader`. */
export type ServiceReader = ChainReader & {
  traits(chainId: number, addresses: string[]): Promise<Map<string, Traits>>;
  /** Transactions sent to each target in the last `blocks` blocks (the head included). */
  txCounts(chainId: number, targets: Set<string>, blocks: number): Promise<{ counts: Map<string, number>; toBlock: number }>;
};

const NOISE = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);

/** Every distinct address in the text, checksummed; the zero and dead addresses and runs of one digit are left out. */
export function addressesIn(text: string, max = 500): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) {
    const lower = m[0].toLowerCase();
    if (NOISE.has(lower) || /^0x(.)\1{39}$/.test(lower)) continue;
    found.add(getAddress(lower));
    if (found.size >= max) break;
  }
  return [...found];
}

/** The adapter's addresses, or [] when there is no adapter file (or it could not be read). */
export async function adapterAddresses(module: string, fetchText: (url: string) => Promise<string | null>): Promise<string[]> {
  const url = adapterUrl(module);
  const text = url ? await fetchText(url) : null;
  return text ? addressesIn(text) : [];
}

const SELECTORS = { erc20: "0x313ce567", vault: "0x38d52e0f", pool0: "0x0dfe1681", pool1: "0x0902f1ac" } as const;
const CALL_BATCH = 50;

export function serviceKind(t: Traits): ServiceKind | null {
  if (t.pool) return "pool";
  if (t.vault) return "vault";
  // a plain token is not a service
  return t.erc20 ? null : "contract";
}

export const TX_BLOCKS: Record<number, number> = { 1: 30, 8453: 100 };
const BLOCK_BATCH = 5;

export function serviceReader(base: ChainReader, rpcUrl: (chainId: number) => string): ServiceReader {
  return {
    ...base,
    async traits(chainId, addresses) {
      const out = new Map<string, Traits>();
      const calls = addresses.flatMap((a) => Object.values(SELECTORS).map((data) => ({ method: "eth_call", params: [{ to: a, data }, "latest"] })));
      const answered: RpcResult[] = [];
      for (const group of chunks(calls, CALL_BATCH)) answered.push(...(await rpcBatch(rpcUrl(chainId), group)));
      const ok = (r: RpcResult) => typeof r.result === "string" && r.result.length > 2;
      addresses.forEach((a, i) => {
        const [erc20, vault, pool0, pool1] = answered.slice(i * 4, i * 4 + 4);
        out.set(a, { erc20: ok(erc20), vault: ok(vault), pool: ok(pool0) || ok(pool1) });
      });
      return out;
    },
    async txCounts(chainId, targets, blocks) {
      const lower = new Set([...targets].map((a) => a.toLowerCase()));
      const counts = new Map<string, number>();
      const head = await base.head(chainId);
      const numbers = Array.from({ length: blocks }, (_, i) => head - i);
      for (const group of chunks(numbers, BLOCK_BATCH)) {
        const results = await rpcBatch(rpcUrl(chainId), group.map((n) => ({ method: "eth_getBlockByNumber", params: [`0x${n.toString(16)}`, true] })));
        for (const r of results) {
          const txs = r.result?.transactions;
          if (!Array.isArray(txs)) continue;
          for (const t of txs) {
            const to = typeof t?.to === "string" ? t.to.toLowerCase() : "";
            if (lower.has(to)) counts.set(to, (counts.get(to) ?? 0) + 1);
          }
        }
      }
      return { counts, toBlock: head };
    },
  };
}

export type ServiceReading = { services: Map<string, Service>; txBlocks: number; toBlock: number };

/**
 * For candidate addresses on one chain: the service contracts among them with what they did. An
 * address without code, a plain token, or one with neither transactions nor logs is not returned.
 */
export async function readServices(reader: ServiceReader, chainId: number, candidates: string[], txBlocks = TX_BLOCKS[chainId] ?? 30): Promise<ServiceReading> {
  const services = new Map<string, Service>();
  if (candidates.length === 0) return { services, txBlocks, toBlock: 0 };
  const logs = await readActivity(reader, chainId, candidates);
  const coded = candidates.filter((a) => logs.get(a) !== null && logs.get(a) !== undefined);
  const traits = await reader.traits(chainId, coded);
  const kinds = new Map<string, ServiceKind>();
  for (const a of coded) {
    const kind = serviceKind(traits.get(a) ?? { erc20: false, vault: false, pool: false });
    if (kind) kinds.set(a, kind);
  }
  const { counts, toBlock } = await reader.txCounts(chainId, new Set(kinds.keys()), txBlocks);
  for (const [a, kind] of kinds) {
    const activity: Activity = logs.get(a)!;
    const txs = counts.get(a.toLowerCase()) ?? 0;
    if (txs === 0 && activity.logs === 0) continue;
    services.set(a, { address: a, kind, txs, logs: activity.logs, logBlocks: activity.blocks });
  }
  return { services, txBlocks, toBlock };
}

/** The basis a set of services supports, strongest first. */
export function basisOf(services: Service[]): LivenessBasis {
  if (services.some((s) => s.txs > 0)) return "service-transactions";
  if (services.some((s) => s.logs > 0)) return "service-logs";
  return "none";
}
