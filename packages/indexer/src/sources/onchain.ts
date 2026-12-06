// Active on-chain services on Ethereum mainnet and Base: DefiLlama protocols (one entry per protocol
// and chain) and DefiLlama yields pools, checked against the chain itself. Keyless, read-only.
//
// Measured 2026-12-06:
// - api.llama.fi/protocols: one array (9,191; 2,402 list Ethereum or Base). `address` is the
//   protocol's *token*, not a service contract: plain `0x…` (Ethereum), `<chain>:0x…`, the string
//   "null", or null. `chainTvls[chain]` is that chain's TVL; `deadUrl` and `rugged` flag dead ones.
// - yields.llama.fi/pools: `{status, data}` (15,403; 6,264 on Ethereum or Base). `pool` is a UUID,
//   never a contract address, so a pool has no address of its own to read.
// - api.llama.fi/overview/dexs/<chain>: `protocols[]` with `slug` and `total24h` (24 h volume).
// - bridges.llama.fi/bridges, api.llama.fi/oracles and overview/derivatives answer 402 (paid plan).
// - publicnode RPC: JSON-RPC batches work; USDC's logs over 1,000 mainnet blocks are 63 MB, so
//   activity is read over the last 10 blocks first and over 1,000 only for quiet contracts.
import { DICTIONARY } from "@ether8/names";
import { getAddress } from "viem";
import { type Entry, type Source, intentFor, makeEntry } from "../entry.ts";
import { getJson, getTextGuarded } from "../http.ts";
import { type RpcResult, chunks, rpcBatch } from "../rpc.ts";
import { ADAPTER_HOST, type LivenessBasis, type Service, type ServiceReader, adapterAddresses, basisOf, readServices, serviceReader } from "./services.ts";

const PROTOCOLS = "https://api.llama.fi/protocols";
const POOLS = "https://yields.llama.fi/pools";
const DEX_VOLUME = (chain: string) =>
  `https://api.llama.fi/overview/dexs/${chain}?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true`;
const PAGE = 500;

type Chain = { id: number; llama: string; slug: string; prefixes: string[]; rpcEnv: string; rpc: string };
export const CHAINS: Chain[] = [
  { id: 1, llama: "Ethereum", slug: "ethereum", prefixes: ["ethereum", "eth"], rpcEnv: "ONCHAIN_RPC_1", rpc: "https://ethereum-rpc.publicnode.com" },
  { id: 8453, llama: "Base", slug: "base", prefixes: ["base"], rpcEnv: "ONCHAIN_RPC_8453", rpc: "https://base-rpc.publicnode.com" },
];
const byLlama = new Map(CHAINS.map((c) => [c.llama, c]));

// DefiLlama categories that name a dictionary action. Lending and yield families lend.
const LEND = ["Lending", "CDP", "Yield", "Yield Aggregator", "Onchain Capital Allocator", "Risk Curators", "Uncollateralized Lending"];
export const CATEGORY_ACTION: Record<string, string> = {
  Dexs: "swap",
  "DEX Aggregator": "swap",
  Bridge: "bridge",
  "Canonical Bridge": "bridge",
  "Cross Chain Bridge": "bridge",
  Derivatives: "perp",
  "Prediction Market": "market",
  Oracle: "signal",
  ...Object.fromEntries(LEND.map((c) => [c, "lend"])),
};

export type Activity = { blocks: number; logs: number; toBlock: number };

/** A protocol on one chain, or a pool, with what the chain said. Handed from `pages` to `normalise`. */
export type OnchainItem =
  | {
      kind: "protocol";
      chainId: number;
      slug: string;
      /** DefiLlama's adapter path for it (`aave-v3/index.js`). */
      module?: string;
      name: string;
      category: string;
      description: string;
      url?: string;
      tvlUsd: number;
      volume24h?: number;
      /** Token address on this chain, if the protocol lists one here. */
      address?: string;
      /** Undefined when not read; null when the address has no code. */
      activity?: Activity | null;
      /** The service contracts found and in use; undefined when they were not looked for. */
      services?: Service[];
      /** The window the services' transactions were counted over. */
      serviceWindow?: { txBlocks: number; toBlock: number };
    }
  | {
      kind: "pool";
      chainId: number;
      pool: string;
      venue: string;
      category: string;
      symbol: string;
      poolMeta?: string;
      url?: string;
      tvlUsd: number;
      apy?: number;
      volume24h?: number;
      /** The venue's activity on the same chain, when its token was read and emitted logs. */
      venueActivity?: Activity;
      venueServices?: Service[];
      serviceWindow?: { txBlocks: number; toBlock: number };
    };

/** `0x…` (Ethereum by DefiLlama's convention) or `<chain>:0x…`; null for other chains or junk. */
export function parseLlamaAddress(raw: unknown): { chainId: number; address: string } | null {
  if (typeof raw !== "string") return null;
  const m = /^(?:([a-z0-9_ -]+):)?(0x[0-9a-fA-F]{40})$/.exec(raw.trim());
  if (!m) return null;
  const prefix = (m[1] ?? "ethereum").toLowerCase();
  const chain = CHAINS.find((c) => c.prefixes.includes(prefix));
  return chain ? { chainId: chain.id, address: getAddress(m[2]) } : null;
}

const ASSET = new Map<string, string>();
for (const [value, synonyms] of Object.entries(DICTIONARY.assets)) for (const w of [value, ...synonyms]) ASSET.set(w, value);

/** The pool's assets when every part of its symbol (`WETH-USDC`) is a dictionary asset, else null. */
export function symbolAssets(symbol: string): string[] | null {
  const parts = symbol.toLowerCase().split("-").filter(Boolean);
  const assets = parts.map((p) => ASSET.get(p));
  if (parts.length === 0 || assets.some((a) => !a) || new Set(assets).size !== assets.length) return null;
  return assets as string[];
}

/**
 * activityScore, 0–10000, for "top N per intent and chain".
 * Zero unless active on chain (the status still stays "listed"): the entry's own address has code
 * and emitted at least one log in the window, or, for a pool (which has no address), its venue's
 * token did on the same chain.
 *   size = min(1, log10(1 + tvlUsd + volume24h) / 11)   saturates at $100bn          -> up to 6000
 *   rate = min(1, log10(1 + 100 * logs / blocks) / 4)   saturates at 100 logs/block  -> up to 4000
 *   score = round(6000 * size + 4000 * rate)
 * Size (TVL plus volume) carries the rank. The rate part (up to 4000) comes from the venue's
 * token logs, which anyone can inflate cheaply with token transfers; it only says the venue is in
 * use, not how much.
 */
export function activityScore(metrics: { tvlUsd: number; volume24h?: number }, activity: Activity | undefined): number {
  if (!activity || activity.logs <= 0 || activity.blocks <= 0) return 0;
  const size = Math.min(1, Math.log10(1 + Math.max(0, metrics.tvlUsd) + Math.max(0, metrics.volume24h ?? 0)) / 11);
  const rate = Math.min(1, Math.log10(1 + (100 * activity.logs) / activity.blocks) / 4);
  return Math.round(6000 * size + 4000 * rate);
}

/** What the evidence supports: services first, then the token's logs, then nothing. */
function basisFor(services: Service[], token: Activity | undefined): LivenessBasis {
  const fromServices = basisOf(services);
  if (fromServices !== "none") return fromServices;
  return token && token.logs > 0 ? "token-logs" : "none";
}

/** What a protocol may count: its busiest few, so a long adapter list cannot pad it. */
const MAX_SERVICES = 10;
const TOP_SERVICES = 3;
/** The busiest few, by transactions and then logs. */
function topServices(services: Service[]): Service[] {
  return [...services].sort((a, b) => b.txs - a.txs || b.logs - a.logs).slice(0, TOP_SERVICES);
}

/** The services' activity as one reading: their logs over their log window, else their transactions over the transaction window. */
function serviceActivity(services: Service[], window?: { txBlocks: number; toBlock: number }): Activity | undefined {
  if (services.length === 0 || !window) return undefined;
  const logs = services.reduce((n, s) => n + s.logs, 0);
  if (logs > 0) return { blocks: Math.max(...services.map((s) => s.logBlocks)), logs, toBlock: window.toBlock };
  const txs = services.reduce((n, s) => n + s.txs, 0);
  return txs > 0 ? { blocks: window.txBlocks, logs: txs, toBlock: window.toBlock } : undefined;
}

const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function normaliseOnchain(item: OnchainItem): Entry | null {
  let host = "";
  try {
    if (item.url) host = new URL(item.url).host;
  } catch {}
  const networks = [`eip155:${item.chainId}`];
  if (item.kind === "protocol") {
    const action = CATEGORY_ACTION[item.category];
    const metrics = { tvlUsd: item.tvlUsd, volume24h: item.volume24h };
    const token = item.activity ?? undefined;
    const services = item.services ?? [];
    const basis = basisFor(services, token);
    // The service evidence ranks when there is any; otherwise the token's logs, which say less.
    const evidence = serviceActivity(services, item.serviceWindow) ?? token;
    const entry = makeEntry({
      source: "onchain",
      endpoint: item.address ? `eip155:${item.chainId}:${item.address}` : `defillama:${item.slug}`,
      host,
      networks,
      description: item.description,
      intent: intentFor(`${item.name} ${item.category} ${item.description}`, action),
      chainId: item.chainId,
      address: item.address,
      addressKind: item.address ? "token" : undefined,
      venue: item.slug,
      metrics,
      activity: evidence && { ...evidence, scope: services.length > 0 ? "service" : "self" },
      activityScore: activityScore(metrics, evidence),
      services: services.length > 0 ? topServices(services) : undefined,
      livenessBasis: basis,
      livenessScope: "entry",
      livenessWindow: item.serviceWindow,
    });
    // "live" means a service contract of the entry was in use; the token's logs alone never do.
    if (basis === "service-transactions" || basis === "service-logs") entry.status = "live";
    return entry;
  }
  const action = CATEGORY_ACTION[item.category];
  const assets = symbolAssets(item.symbol);
  const intent = action && assets && action !== "signal" ? intentFor(assets.join(" "), action) : null;
  const metrics = { tvlUsd: item.tvlUsd, apy: item.apy, volume24h: item.volume24h };
  // A pool has no address of its own: it stays listed, and scores on its venue's activity.
  return makeEntry({
    source: "onchain",
    endpoint: `defillama-yields:${item.pool}`,
    host,
    networks,
    description: `${item.venue} ${item.symbol} pool${item.poolMeta ? ` (${item.poolMeta})` : ""}`,
    intent,
    chainId: item.chainId,
    venue: item.venue,
    pool: item.pool,
    metrics,
    activity: item.venueActivity && { ...item.venueActivity, scope: "venue" },
    activityScore: activityScore(metrics, item.venueActivity),
    livenessBasis: basisFor(item.venueServices ?? [], item.venueActivity),
    livenessScope: "venue",
    livenessWindow: item.serviceWindow,
  });
}

/** Read-only chain access; `rpcReader` is the JSON-RPC one, tests pass their own. */
export type ChainReader = {
  head(chainId: number): Promise<number>;
  /** Which addresses have code. */
  hasCode(chainId: number, addresses: string[]): Promise<Set<string>>;
  /** Number of logs each address emitted in [from, to]; an address whose query failed is absent. */
  logCounts(chainId: number, addresses: string[], from: number, to: number): Promise<Map<string, number>>;
};

const CODE_BATCH = 50;
const LOG_BATCH = 10;

export function rpcUrl(chainId: number): string {
  const chain = CHAINS.find((c) => c.id === chainId);
  if (!chain) throw new Error(`no RPC for chain ${chainId}`);
  return process.env[chain.rpcEnv] || chain.rpc;
}

export function rpcReader(): ChainReader {
  return {
    async head(chainId) {
      const [r] = await rpcBatch(rpcUrl(chainId), [{ method: "eth_blockNumber", params: [] }]);
      if (typeof r.result !== "string") throw new Error(`eth_blockNumber failed on chain ${chainId}`);
      return Number(BigInt(r.result));
    },
    async hasCode(chainId, addresses) {
      const withCode = new Set<string>();
      for (const group of chunks(addresses, CODE_BATCH)) {
        const results = await rpcBatch(rpcUrl(chainId), group.map((a) => ({ method: "eth_getCode", params: [a, "latest"] })));
        results.forEach((r, i) => {
          if (typeof r.result === "string" && r.result !== "0x") withCode.add(group[i]);
        });
      }
      return withCode;
    },
    async logCounts(chainId, addresses, from, to) {
      const counts = new Map<string, number>();
      const range = { fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` };
      for (const group of chunks(addresses, LOG_BATCH)) {
        let results: RpcResult[];
        try {
          results = await rpcBatch(rpcUrl(chainId), group.map((address) => ({ method: "eth_getLogs", params: [{ address, ...range }] })));
        } catch {
          continue;
        }
        results.forEach((r, i) => {
          if (Array.isArray(r.result)) counts.set(group[i], r.result.length);
        });
      }
      return counts;
    },
  };
}

const SHORT_WINDOW = 10;
const LONG_WINDOW = 1000;

/**
 * Activity of each address on one chain: null without code; otherwise the logs it emitted in the
 * last 10 blocks, or, when that is zero, in the last 1,000. An address whose log query failed both
 * times is left out (not verified).
 */
export async function readActivity(reader: ChainReader, chainId: number, addresses: string[]): Promise<Map<string, Activity | null>> {
  const out = new Map<string, Activity | null>();
  if (addresses.length === 0) return out;
  const head = await reader.head(chainId);
  const withCode = await reader.hasCode(chainId, addresses);
  for (const a of addresses) if (!withCode.has(a)) out.set(a, null);
  const coded = addresses.filter((a) => withCode.has(a));
  const short = await reader.logCounts(chainId, coded, head - SHORT_WINDOW + 1, head);
  const quiet: string[] = [];
  for (const a of coded) {
    const n = short.get(a);
    if (n !== undefined && n > 0) out.set(a, { blocks: SHORT_WINDOW, logs: n, toBlock: head });
    else quiet.push(a);
  }
  const long = await reader.logCounts(chainId, quiet, head - LONG_WINDOW + 1, head);
  for (const a of quiet) {
    const n = long.get(a);
    if (n !== undefined) out.set(a, { blocks: LONG_WINDOW, logs: n, toBlock: head });
  }
  return out;
}

export type OnchainDeps = {
  reader: () => ChainReader;
  log?: (line: string) => void;
  /** Look for the service contracts of the largest protocols; absent, entries keep their token's evidence only. */
  services?: { reader: () => ServiceReader; fetchText: (url: string) => Promise<string | null>; top: number };
};

/** The items, largest first, protocols before pools, bounded to `limit`; activity read for those kept. */
export async function onchainItems(limit: number, deps: OnchainDeps): Promise<OnchainItem[]> {
  const protocols: unknown = await getJson(PROTOCOLS);
  if (!Array.isArray(protocols)) throw new Error(`no protocol array from ${PROTOCOLS}`);
  const pools: any = await getJson(POOLS);
  if (!Array.isArray(pools?.data)) throw new Error(`no pool array from ${POOLS}`);

  // 24 h DEX volume per chain. Optional: a failure leaves volume out, it does not fail the source.
  const volume = new Map<string, number>();
  for (const chain of CHAINS) {
    try {
      const data = await getJson(DEX_VOLUME(chain.slug));
      for (const p of data?.protocols ?? []) {
        const v = finite(p?.total24h);
        if (typeof p?.slug === "string" && v !== undefined) volume.set(`${chain.id}|${p.slug}`, v);
      }
    } catch (err) {
      deps.log?.(`onchain: DEX volume for ${chain.slug} unavailable (${err instanceof Error ? err.message : err})`);
    }
  }

  const bySlug = new Map<string, any>();
  const protocolItems: Extract<OnchainItem, { kind: "protocol" }>[] = [];
  for (const p of protocols as any[]) {
    if (typeof p?.slug !== "string") continue;
    bySlug.set(p.slug, p);
    if (p.rugged || p.deadUrl || !Array.isArray(p.chains)) continue;
    const token = parseLlamaAddress(p.address);
    for (const name of p.chains) {
      const chain = byLlama.get(name);
      if (!chain) continue;
      protocolItems.push({
        kind: "protocol",
        chainId: chain.id,
        slug: p.slug,
        module: typeof p.module === "string" ? p.module : undefined,
        name: String(p.name ?? p.slug),
        category: String(p.category ?? ""),
        description: typeof p.description === "string" ? p.description : "",
        url: typeof p.url === "string" ? p.url : undefined,
        tvlUsd: finite(p.chainTvls?.[name]) ?? 0,
        volume24h: volume.get(`${chain.id}|${p.slug}`),
        address: token?.chainId === chain.id ? token.address : undefined,
      });
    }
  }
  const poolItems: Extract<OnchainItem, { kind: "pool" }>[] = [];
  for (const y of pools.data as any[]) {
    const chain = byLlama.get(y?.chain);
    if (!chain || typeof y.pool !== "string" || typeof y.project !== "string") continue;
    const venue = bySlug.get(y.project);
    const tvlUsd = finite(y.tvlUsd) ?? 0;
    if (tvlUsd <= 0) continue;
    poolItems.push({
      kind: "pool",
      chainId: chain.id,
      pool: y.pool,
      venue: y.project,
      category: String(venue?.category ?? ""),
      symbol: String(y.symbol ?? ""),
      poolMeta: typeof y.poolMeta === "string" ? y.poolMeta : undefined,
      url: typeof venue?.url === "string" ? venue.url : undefined,
      tvlUsd,
      apy: finite(y.apy),
      volume24h: finite(y.volumeUsd1d),
    });
  }
  protocolItems.sort((a, b) => b.tvlUsd - a.tvlUsd);
  poolItems.sort((a, b) => b.tvlUsd - a.tvlUsd);
  const kept = [...protocolItems, ...poolItems].slice(0, limit);

  // Read each distinct token once per chain.
  const reader = deps.reader();
  const activity = new Map<string, Activity | null>();
  for (const chain of CHAINS) {
    const addresses = [...new Set(kept.flatMap((i) => (i.kind === "protocol" && i.chainId === chain.id && i.address ? [i.address] : [])))];
    const started = Date.now();
    const read = await readActivity(reader, chain.id, addresses);
    for (const [a, act] of read) activity.set(`${chain.id}|${a}`, act);
    deps.log?.(`onchain: chain ${chain.id}: ${addresses.length} addresses read in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
  const venueActivity = new Map<string, Activity>();
  for (const item of kept) {
    if (item.kind !== "protocol" || !item.address) continue;
    item.activity = activity.get(`${item.chainId}|${item.address}`);
    if (item.activity && item.activity.logs > 0) venueActivity.set(`${item.chainId}|${item.slug}`, item.activity);
  }
  for (const item of kept) if (item.kind === "pool") item.venueActivity = venueActivity.get(`${item.chainId}|${item.venue}`);
  if (deps.services) await attachServices(kept, deps.services, deps.log);
  return kept;
}

/**
 * Finds the service contracts of the `top` largest protocols (by TVL on each chain) from their
 * adapter files, reads which are in use, and sets `services` on those protocols and `venueServices`
 * on the pools of their venues. An address named by more than one protocol's adapter is dropped for all
 * of them. Limit of the selector probe: a proxy whose fallback answers every call with data reads as a
 * pool. Protocols beyond `top`, or without an adapter file, keep `services`
 * undefined: not looked for, which the basis (`token-logs` or `none`) shows.
 */
async function attachServices(
  kept: OnchainItem[],
  options: NonNullable<OnchainDeps["services"]>,
  log?: (line: string) => void,
): Promise<void> {
  const reader = options.reader();
  const addressCache = new Map<string, string[]>();
  for (const chain of CHAINS) {
    const protocols = kept.filter((i): i is Extract<OnchainItem, { kind: "protocol" }> => i.kind === "protocol" && i.chainId === chain.id).slice(0, options.top);
    const bySlug = new Map<string, string[]>();
    const candidates = new Set<string>();
    for (const p of protocols) {
      const module = p.module ?? `${p.slug}/index.js`;
      let all = addressCache.get(module);
      if (!all) addressCache.set(module, (all = await adapterAddresses(module, options.fetchText)));
      const own = all.filter((a) => a !== p.address);
      bySlug.set(p.slug, own);
      for (const a of own) candidates.add(a);
    }
    // An adapter is text anyone can propose: an address that two protocols both name is not counted
    // for either (one could borrow the other's traffic), and a protocol keeps its busiest few.
    const named = new Map<string, number>();
    for (const own of bySlug.values()) for (const a of new Set(own)) named.set(a, (named.get(a) ?? 0) + 1);
    const shared = new Set([...named].filter(([, n]) => n > 1).map(([a]) => a));
    for (const a of shared) candidates.delete(a);
    const started = Date.now();
    const reading = await readServices(reader, chain.id, [...candidates]);
    log?.(`onchain: chain ${chain.id}: ${candidates.size} adapter addresses, ${reading.services.size} service contracts in use, read in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    const venue = new Map<string, Service[]>();
    for (const p of protocols) {
      const own = (bySlug.get(p.slug) ?? [])
        .filter((a) => !shared.has(a))
        .flatMap((a) => reading.services.get(a) ?? [])
        .sort((a, b) => b.txs - a.txs || b.logs - a.logs)
        .slice(0, MAX_SERVICES);
      p.services = own;
      p.serviceWindow = { txBlocks: reading.txBlocks, toBlock: reading.toBlock };
      venue.set(p.slug, own);
    }
    for (const item of kept) {
      if (item.kind === "pool" && item.chainId === chain.id && venue.has(item.venue)) {
        item.venueServices = venue.get(item.venue);
        item.serviceWindow = { txBlocks: reading.txBlocks, toBlock: reading.toBlock };
      }
    }
  }
}

export function onchainSource(deps: OnchainDeps): Source {
  return {
    name: "onchain",
    async *pages(maxPages) {
      const items = await onchainItems(maxPages * PAGE, deps);
      for (let i = 0; i < items.length; i += PAGE) yield items.slice(i, i + PAGE);
    },
    normalise: (item) => normaliseOnchain(item as OnchainItem),
  };
}

const SERVICE_PROTOCOLS = Number(process.env.ONCHAIN_SERVICE_PROTOCOLS ?? 150);
export const onchain = onchainSource({
  reader: rpcReader,
  log: (line) => console.error(line),
  services: {
    reader: () => serviceReader(rpcReader(), rpcUrl),
    fetchText: (url) => getTextGuarded(url, [ADAPTER_HOST]),
    top: SERVICE_PROTOCOLS,
  },
});
