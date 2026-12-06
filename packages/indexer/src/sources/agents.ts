// ERC-8004 agents as a source: each agent id's owner and registration (agent card) in the
// IdentityRegistry on Ethereum mainnet, Base and Sepolia, plus reputation counts from the paired
// ReputationRegistry. Keyless, read-only.
//
// Measured 2026-12-06 (publicnode):
// - Mainnet has two IdentityRegistry proxies, both getVersion 2.0.0: 0x8004A169… (56,858 agents) and
//   the Sepolia vanity address 0x8004A818… (6,912). Base has 0x8004A169… (1,234,325 agents); the
//   Sepolia vanity address on Base has code but reports 0.0.1 and holds no agent. Sepolia uses
//   0x8004A818… (11,942 agents).
// - ReputationRegistry 0x8004BAa1… pairs with 0x8004A169…, 0x8004B663… with 0x8004A818…
//   (getIdentityRegistry, checked again at run time).
// - Ids are sequential from 0 and there is no totalSupply, so the newest id is found by a binary
//   search on ownerOf; ids, not logs, are enumerated (public nodes prune old log ranges).
// - Agent URIs: inline `data:application/json[;base64]`, https (often one host for thousands of
//   agents), ipfs:// and some plain http (not fetched).
import { type Address, decodeFunctionResult, encodeFunctionData, getAddress, parseAbi } from "viem";
import { type AgentInfo, type Entry, type Source, intentFor, makeEntry } from "../entry.ts";
import { getJsonGuarded } from "../http.ts";
import { chunks, rpcBatch } from "../rpc.ts";

const identityAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);
const reputationAbi = parseAbi([
  "function getIdentityRegistry() view returns (address)",
  "function getClients(uint256 agentId) view returns (address[])",
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
]);

export type Registry = { chainId: number; identity: Address; reputation?: Address };

const RPC: Record<number, { env: string; url: string }> = {
  1: { env: "ONCHAIN_RPC_1", url: "https://ethereum-rpc.publicnode.com" },
  8453: { env: "ONCHAIN_RPC_8453", url: "https://base-rpc.publicnode.com" },
  11155111: { env: "AGENTS_RPC_11155111", url: "https://ethereum-sepolia-rpc.publicnode.com" },
};

const MAINNET_ID = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const MAINNET_REP = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63";
const TESTNET_ID = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const TESTNET_REP = "0x8004B663056A597Dffe9eCcC1965A193B7388713";

/**
 * The registries to crawl. AGENTS_REGISTRIES overrides them all (`chainId:identity[:reputation],…`);
 * otherwise the measured ones, with Sepolia's from ERC8004_IDENTITY_REGISTRY / _REPUTATION_REGISTRY.
 */
export function registries(env: NodeJS.ProcessEnv = process.env): Registry[] {
  if (env.AGENTS_REGISTRIES) {
    return env.AGENTS_REGISTRIES.split(",").map((spec) => {
      const [chain, identity, reputation] = spec.trim().split(":");
      return { chainId: Number(chain), identity: getAddress(identity), reputation: reputation ? getAddress(reputation) : undefined };
    });
  }
  return [
    { chainId: 1, identity: MAINNET_ID, reputation: MAINNET_REP },
    { chainId: 1, identity: TESTNET_ID, reputation: TESTNET_REP },
    { chainId: 8453, identity: MAINNET_ID, reputation: MAINNET_REP },
    {
      chainId: 11155111,
      identity: getAddress(env.ERC8004_IDENTITY_REGISTRY || TESTNET_ID),
      reputation: getAddress(env.ERC8004_REPUTATION_REGISTRY || TESTNET_REP),
    },
  ];
}

export type Call = { to: Address; data: `0x${string}` };

/** eth_call in batches; a reverted or failed call is null. Tests pass their own. */
export type CallReader = (chainId: number, calls: Call[]) => Promise<(`0x${string}` | null)[]>;

const CALL_BATCH = 40;

export const rpcCalls: CallReader = async (chainId, calls) => {
  const rpc = RPC[chainId];
  if (!rpc) throw new Error(`no RPC for chain ${chainId}`);
  const url = process.env[rpc.env] || rpc.url;
  const out: (`0x${string}` | null)[] = [];
  for (const group of chunks(calls, CALL_BATCH)) {
    const results = await rpcBatch(url, group.map((c) => ({ method: "eth_call", params: [c, "latest"] })));
    for (const r of results) out.push(typeof r.result === "string" && r.result !== "0x" ? (r.result as `0x${string}`) : null);
  }
  return out;
};

const ownerCall = (registry: Address, id: bigint): Call => ({
  to: registry,
  data: encodeFunctionData({ abi: identityAbi, functionName: "ownerOf", args: [id] }),
});

/** The highest agent id with an owner, or -1 when there is none. Assumes ids are dense from 0. */
export async function topAgentId(read: CallReader, chainId: number, registry: Address): Promise<bigint> {
  const exists = async (id: bigint) => (await read(chainId, [ownerCall(registry, id)]))[0] !== null;
  if (!(await exists(0n)) && !(await exists(1n))) return -1n;
  let hi = 1n;
  while (hi < 1n << 48n && (await exists(hi))) hi *= 2n;
  let lo = hi / 2n;
  while (lo + 1n < hi) {
    const mid = (lo + hi) / 2n;
    if (await exists(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

export type Card = {
  name?: string;
  description?: string;
  services: { name: string; endpoint: string }[];
  supportedTrust?: string[];
};

// Cards are written by anyone: bound what an entry can carry from one.
export const CARD_LIMITS = { dataUri: 256 * 1024, services: 16, trust: 8, name: 64, ens: 255, endpoint: 2048 };

/**
 * The registration fields we use; anything malformed or over CARD_LIMITS is dropped (at most 16
 * services with names up to 64 chars and endpoints up to 2,048; at most 8 trust models up to 64).
 * `endpoints` is the pre-v1 name of `services`.
 */
export function parseCard(json: unknown): Card | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const j = json as Record<string, unknown>;
  const list = Array.isArray(j.services) ? j.services : Array.isArray(j.endpoints) ? j.endpoints : [];
  const services = list
    .flatMap((s: any) =>
      typeof s?.name === "string" && typeof s?.endpoint === "string" &&
      s.name.length <= CARD_LIMITS.name && s.endpoint.length <= CARD_LIMITS.endpoint
        ? [{ name: s.name, endpoint: s.endpoint }]
        : [],
    )
    .slice(0, CARD_LIMITS.services);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const trust = Array.isArray(j.supportedTrust)
    ? j.supportedTrust
        .filter((t): t is string => typeof t === "string" && t.length <= CARD_LIMITS.name)
        .slice(0, CARD_LIMITS.trust)
    : undefined;
  return { name: str(j.name), description: str(j.description), services, supportedTrust: trust };
}

/** A data: URI decoded in place, or null when the URI is not inline JSON or is over 256 KB. */
export function decodeDataUri(uri: string): unknown | null {
  if (uri.length > CARD_LIMITS.dataUri) return null;
  const m = /^data:(?:application\/json)?((?:;[^,;]+)*)?,(.*)$/s.exec(uri);
  if (!m) return null;
  try {
    const base64 = /;base64/i.test(m[1] ?? "");
    return JSON.parse(base64 ? Buffer.from(m[2], "base64").toString("utf8") : decodeURIComponent(m[2]));
  } catch {
    return null;
  }
}

/** Where a URI would be fetched from: https as is, ipfs:// through the gateway, anything else null. */
export function fetchUrl(uri: string, gateway: string): string | null {
  if (uri.startsWith("https://")) return uri;
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?(.+)$/.exec(uri);
  return ipfs ? gateway + ipfs[1] : null;
}

// Service names in the order an endpoint is chosen; ENS, DID and wallets are identifiers, not endpoints.
const PREFERRED = ["mcp", "a2a", "x402", "web"];
const NOT_ENDPOINTS = new Set(["ens", "did", "agentwallet", "wallet", "email"]);

/** An https URL of at most 2,048 chars without credentials (user:pass@). */
function usableUrl(endpoint: string): boolean {
  if (!endpoint.startsWith("https://") || endpoint.length > CARD_LIMITS.endpoint) return false;
  try {
    const url = new URL(endpoint);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** The service endpoint to index (https only, no credentials) and how to probe it. */
export function chooseEndpoint(services: Card["services"]): { endpoint: string; probe: "get" | "mcp" } | null {
  const https = services.filter((s) => usableUrl(s.endpoint) && !NOT_ENDPOINTS.has(s.name.toLowerCase()));
  const rank = (s: { name: string }) => {
    const i = PREFERRED.indexOf(s.name.toLowerCase());
    return i < 0 ? PREFERRED.length : i;
  };
  const best = [...https].sort((a, b) => rank(a) - rank(b))[0];
  return best ? { endpoint: best.endpoint, probe: best.name.toLowerCase() === "mcp" ? "mcp" : "get" } : null;
}

export type AgentItem = {
  chainId: number;
  registry: Address;
  id: string;
  owner: Address;
  cardSource: AgentInfo["card"];
  card: Card | null;
  reputation?: { clients: number; feedback: number };
};

export function normaliseAgent(item: AgentItem): Entry | null {
  if (!item.owner) return null;
  const card = item.card;
  const chosen = card ? chooseEndpoint(card.services) : null;
  const ens = card?.services.find((s) => s.name.toLowerCase() === "ens")?.endpoint;
  const name = card?.name?.slice(0, 200);
  const description = (card?.description ?? "").slice(0, 1000);
  return makeEntry({
    source: "agents",
    endpoint: chosen?.endpoint ?? `eip155:${item.chainId}:${item.registry}#${item.id}`,
    networks: [`eip155:${item.chainId}`],
    description,
    intent: card ? intentFor(`${name ?? ""} ${description}`) : null,
    chainId: item.chainId,
    address: item.registry,
    addressKind: "registry",
    agent: {
      id: item.id,
      owner: item.owner,
      card: item.cardSource,
      name,
      services: card ? [...new Set(card.services.map((s) => s.name))] : undefined,
      ens: ens && ens.length <= CARD_LIMITS.ens && ens.endsWith(".eth") ? ens : undefined,
      supportedTrust: card?.supportedTrust,
      reputation: item.reputation,
    },
  });
}

export type AgentDeps = {
  read: CallReader;
  fetchJson: (url: string) => Promise<unknown | null>;
  registries: () => Registry[];
  /** Agents per chain, split evenly between its registries (newest ids first). */
  maxPerChain: number;
  /** Card fetches per chain, and per host on a chain. */
  maxFetch: number;
  maxFetchPerHost: number;
  ipfsGateway: string;
  log?: (line: string) => void;
};

async function reputationOf(deps: AgentDeps, reg: Registry, ids: bigint[]): Promise<Map<bigint, { clients: number; feedback: number }> | null> {
  if (!reg.reputation) return null;
  const [paired] = await deps.read(reg.chainId, [
    { to: reg.reputation, data: encodeFunctionData({ abi: reputationAbi, functionName: "getIdentityRegistry" }) },
  ]);
  if (!paired) return null;
  const identity = decodeFunctionResult({ abi: reputationAbi, functionName: "getIdentityRegistry", data: paired });
  if (getAddress(identity) !== getAddress(reg.identity)) {
    deps.log?.(`agents: ${reg.reputation} on ${reg.chainId} belongs to ${identity}, not ${reg.identity}; no reputation`);
    return null;
  }
  const clientsRaw = await deps.read(
    reg.chainId,
    ids.map((id) => ({ to: reg.reputation!, data: encodeFunctionData({ abi: reputationAbi, functionName: "getClients", args: [id] }) })),
  );
  const clients = new Map<bigint, readonly Address[]>();
  ids.forEach((id, i) => {
    const raw = clientsRaw[i];
    clients.set(id, raw ? decodeFunctionResult({ abi: reputationAbi, functionName: "getClients", data: raw }) : []);
  });
  const rated = ids.filter((id) => clients.get(id)!.length > 0);
  const summaries = await deps.read(
    reg.chainId,
    rated.map((id) => ({
      to: reg.reputation!,
      data: encodeFunctionData({ abi: reputationAbi, functionName: "getSummary", args: [id, clients.get(id)!, "", ""] }),
    })),
  );
  const out = new Map<bigint, { clients: number; feedback: number }>();
  for (const id of ids) out.set(id, { clients: clients.get(id)!.length, feedback: 0 });
  rated.forEach((id, i) => {
    const raw = summaries[i];
    if (!raw) return;
    const [count] = decodeFunctionResult({ abi: reputationAbi, functionName: "getSummary", data: raw });
    out.get(id)!.feedback = Number(count);
  });
  return out;
}

/** The newest agents of one registry, cards read within the chain's fetch budget. */
async function registryItems(deps: AgentDeps, reg: Registry, limit: number, budget: { left: number; perHost: Map<string, number> }): Promise<AgentItem[]> {
  const top = await topAgentId(deps.read, reg.chainId, reg.identity);
  if (top < 0n) {
    deps.log?.(`agents: no agent in ${reg.identity} on ${reg.chainId}`);
    return [];
  }
  const ids: bigint[] = [];
  for (let id = top; id >= 0n && ids.length < limit; id--) ids.push(id);
  const raw = await deps.read(
    reg.chainId,
    ids.flatMap((id) => [ownerCall(reg.identity, id), { to: reg.identity, data: encodeFunctionData({ abi: identityAbi, functionName: "tokenURI", args: [id] }) }]),
  );
  const reputation = await reputationOf(deps, reg, ids);
  const items: AgentItem[] = [];
  for (const [i, id] of ids.entries()) {
    const ownerRaw = raw[2 * i];
    if (!ownerRaw) continue; // burned or missing
    const owner = decodeFunctionResult({ abi: identityAbi, functionName: "ownerOf", data: ownerRaw });
    const uriRaw = raw[2 * i + 1];
    const uri = uriRaw ? decodeFunctionResult({ abi: identityAbi, functionName: "tokenURI", data: uriRaw }) : "";
    let cardSource: AgentInfo["card"] = "none";
    let json: unknown = null;
    if (uri.startsWith("data:")) {
      json = decodeDataUri(uri);
      cardSource = "data";
    } else if (uri) {
      const url = fetchUrl(uri, deps.ipfsGateway);
      cardSource = "unreadable";
      if (url) {
        const host = new URL(url).host;
        const used = budget.perHost.get(host) ?? 0;
        if (budget.left > 0 && used < deps.maxFetchPerHost) {
          budget.left--;
          budget.perHost.set(host, used + 1);
          json = await deps.fetchJson(url);
          cardSource = uri.startsWith("ipfs://") ? "ipfs" : "https";
        } else cardSource = "unfetched";
      }
    }
    const card = parseCard(json);
    if (!card && (cardSource === "data" || cardSource === "https" || cardSource === "ipfs")) cardSource = "unreadable";
    items.push({ chainId: reg.chainId, registry: reg.identity, id: id.toString(), owner, cardSource, card, reputation: reputation?.get(id) });
  }
  return items;
}

/** Every chain's items, interleaved so a liveness budget reaches each chain. */
export async function agentItems(deps: AgentDeps): Promise<AgentItem[]> {
  const regs = deps.registries();
  const perChain = new Map<number, AgentItem[]>();
  for (const chainId of [...new Set(regs.map((r) => r.chainId))]) {
    const mine = regs.filter((r) => r.chainId === chainId);
    const budget = { left: deps.maxFetch, perHost: new Map<string, number>() };
    const items: AgentItem[] = [];
    const started = Date.now();
    for (const reg of mine) {
      try {
        items.push(...(await registryItems(deps, reg, Math.ceil(deps.maxPerChain / mine.length), budget)));
      } catch (err) {
        // One registry failing must not read as "no agents": the source fails.
        throw new Error(`agents: ${reg.identity} on ${chainId}: ${err instanceof Error ? err.message : err}`);
      }
    }
    deps.log?.(`agents: chain ${chainId}: ${items.length} agents, ${deps.maxFetch - budget.left} cards fetched, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    perChain.set(chainId, items);
  }
  const lists = [...perChain.values()];
  const out: AgentItem[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

const PAGE = 500;
const int = (v: string | undefined, d: number) => (v && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : d);

export function agentsSource(deps: () => AgentDeps): Source {
  return {
    name: "agents",
    async *pages(maxPages) {
      const items = (await agentItems(deps())).slice(0, maxPages * PAGE);
      for (let i = 0; i < items.length; i += PAGE) yield items.slice(i, i + PAGE);
    },
    normalise: (item) => normaliseAgent(item as AgentItem),
    probeKind: (item) => {
      const card = (item as AgentItem).card;
      return (card && chooseEndpoint(card.services)?.probe) || "get";
    },
  };
}

export const agents = agentsSource(() => ({
  read: rpcCalls,
  fetchJson: (url) => getJsonGuarded(url),
  registries: () => registries(),
  maxPerChain: int(process.env.AGENTS_MAX_PER_CHAIN, 2000),
  maxFetch: int(process.env.AGENTS_MAX_FETCH, 100),
  maxFetchPerHost: int(process.env.AGENTS_MAX_FETCH_PER_HOST, 25),
  ipfsGateway: process.env.AGENTS_IPFS_GATEWAY || "https://ipfs.io/ipfs/",
  log: (line) => console.error(line),
}));
