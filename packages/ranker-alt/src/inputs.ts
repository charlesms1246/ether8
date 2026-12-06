// The public inputs of a ranking, read from chain. See INDEX_FORMAT in index.ts for what they are.
import { type Address, type Hex, type PublicClient, keccak256, parseAbi, parseEventLogs, stringToHex } from "viem";

export const ranker = parseAbi([
  "event Published(bytes32 indexed intent, uint64 indexed epoch, address[] providers, uint32[] weights)",
  "function SHARPNESS() view returns (uint256)",
  "function SCORES() view returns (address)",
  "function PROVIDERS() view returns (address)",
]);
export const scoreBook = parseAbi([
  "event Scored(uint64 indexed epoch, address indexed provider, uint16 score, uint256 reveals)",
  "event Revealed(uint64 indexed epoch, address indexed provider, address indexed prober, uint32 latencyP50, uint16 availabilityBps, bool schemaOk)",
  "function FLOOR() view returns (uint16)",
]);
export const providerBook = parseAbi([
  "event Listed(address indexed provider)",
  "event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)",
  "event Delisted(address indexed provider)",
  "event Joined(address indexed provider, bytes32 indexed intent)",
  "function clusterOf(address account) view returns (uint256)",
]);
export const indexRoot = parseAbi(["event RootCommitted(uint64 indexed epoch, bytes32 root, uint64 count, string uri)"]);
const hook = parseAbi(["event PoolCreated(bytes32 indexed intent, string name, bytes32 node, address ticket, uint16 id)"]);

/** Where an event sits on chain; events are replayed in this order. */
export type At = { block: bigint; logIndex: number };

export type Published = At & { intent: Hex; epoch: bigint; providers: Address[]; weights: number[] };
export type Membership =
  | (At & { kind: "listed" | "claimed" | "delisted"; provider: Address })
  | (At & { kind: "joined"; provider: Address; intent: Hex });
export type Scored = { epoch: bigint; provider: Address; score: number; reveals: number };
export type Revealed = { epoch: bigint; provider: Address; prober: Address; latencyP50: number; availabilityBps: number; schemaOk: boolean };
export type RootCommit = { epoch: bigint; root: Hex; count: bigint; uri: string; block: bigint };

/** Everything a ranking is computed from, as plain data: it can be saved and replayed offline. */
export type Inputs = {
  ranker: Address;
  scoreBook: Address;
  providerBook: Address;
  /** `ScoreBook.FLOOR`: the lowest score a provider is ranked with. */
  floor: number;
  /** `OrganicRanker.SHARPNESS`: the exponent applied to scores. */
  sharpness: bigint;
  from: bigint;
  to: bigint;
  published: Published[];
  membership: Membership[];
  scored: Scored[];
  revealed: Revealed[];
  /** `ProviderBook.clusterOf` of every provider seen, as read at `to`. Clusters only ever merge. */
  clusters: Record<string, bigint>;
  /** Intent names by `keccak256(name)`: from the hook's `PoolCreated`, and any the caller names. */
  intents: Record<string, string>;
  roots: RootCommit[];
};

export const intentKey = (name: string): Hex => keccak256(stringToHex(name));

// Blocks asked for at once: public nodes refuse long ranges.
const CHUNK = 10_000n;

async function logs(client: PublicClient, address: Address, from: bigint, to: bigint) {
  const found = [];
  for (let start = from; start <= to; start += CHUNK) {
    const end = start + CHUNK - 1n < to ? start + CHUNK - 1n : to;
    found.push(...(await client.getLogs({ address, fromBlock: start, toBlock: end })));
  }
  return found;
}

export type Contracts = {
  ranker: Address;
  /** The `IndexRoot` of the search index; its commits are listed if given. */
  indexRoot?: Address;
  /** The RouteHook, only to learn intent names from its `PoolCreated` events. */
  hook?: Address;
  /** Further intent names to label rankings with. */
  intents?: readonly string[];
};

/** Reads every input from `from` to `to`. The score book and provider book are found from the ranker. */
export async function readInputs(client: PublicClient, contracts: Contracts, from: bigint, to: bigint): Promise<Inputs> {
  const [sharpness, scores, providers] = await Promise.all([
    client.readContract({ address: contracts.ranker, abi: ranker, functionName: "SHARPNESS" }),
    client.readContract({ address: contracts.ranker, abi: ranker, functionName: "SCORES" }),
    client.readContract({ address: contracts.ranker, abi: ranker, functionName: "PROVIDERS" }),
  ]);
  const floor = await client.readContract({ address: scores, abi: scoreBook, functionName: "FLOOR" });

  const [rankerLogs, scoreLogs, bookLogs, rootLogs, hookLogs] = await Promise.all([
    logs(client, contracts.ranker, from, to),
    logs(client, scores, from, to),
    logs(client, providers, from, to),
    contracts.indexRoot ? logs(client, contracts.indexRoot, from, to) : [],
    contracts.hook ? logs(client, contracts.hook, from, to) : [],
  ]);

  const published: Published[] = parseEventLogs({ abi: ranker, eventName: "Published", logs: rankerLogs }).map((l) => ({
    intent: l.args.intent,
    epoch: l.args.epoch,
    providers: [...l.args.providers],
    weights: [...l.args.weights],
    block: l.blockNumber,
    logIndex: l.logIndex,
  }));
  const scored: Scored[] = parseEventLogs({ abi: scoreBook, eventName: "Scored", logs: scoreLogs }).map((l) => ({
    epoch: l.args.epoch,
    provider: l.args.provider,
    score: l.args.score,
    reveals: Number(l.args.reveals),
  }));
  const revealed: Revealed[] = parseEventLogs({ abi: scoreBook, eventName: "Revealed", logs: scoreLogs }).map((l) => ({
    epoch: l.args.epoch,
    provider: l.args.provider,
    prober: l.args.prober,
    latencyP50: l.args.latencyP50,
    availabilityBps: l.args.availabilityBps,
    schemaOk: l.args.schemaOk,
  }));
  const membership: Membership[] = parseEventLogs({ abi: providerBook, logs: bookLogs }).flatMap((l): Membership[] => {
    const at = { block: l.blockNumber, logIndex: l.logIndex };
    if (l.eventName === "Joined") return [{ ...at, kind: "joined", provider: l.args.provider, intent: l.args.intent }];
    if (l.eventName === "Listed") return [{ ...at, kind: "listed", provider: l.args.provider }];
    if (l.eventName === "Claimed") return [{ ...at, kind: "claimed", provider: l.args.provider }];
    if (l.eventName === "Delisted") return [{ ...at, kind: "delisted", provider: l.args.provider }];
    return [];
  });
  const roots: RootCommit[] = parseEventLogs({ abi: indexRoot, logs: rootLogs }).map((l) => ({
    epoch: l.args.epoch,
    root: l.args.root,
    count: l.args.count,
    uri: l.args.uri,
    block: l.blockNumber,
  }));

  const intents: Record<string, string> = {};
  for (const l of parseEventLogs({ abi: hook, logs: hookLogs })) intents[l.args.intent] = l.args.name;
  for (const name of contracts.intents ?? []) intents[intentKey(name)] = name;

  const seen = new Set<Address>();
  for (const m of membership) seen.add(m.provider);
  for (const p of published) for (const a of p.providers) seen.add(a);
  const clusters: Record<string, bigint> = {};
  await Promise.all(
    [...seen].map(async (a) => {
      clusters[a.toLowerCase()] = await client.readContract({
        address: providers,
        abi: providerBook,
        functionName: "clusterOf",
        args: [a],
        blockNumber: to,
      });
    }),
  );

  return { ranker: contracts.ranker, scoreBook: scores, providerBook: providers, floor, sharpness, from, to, published, membership, scored, revealed, clusters, intents, roots };
}

/** JSON for a report: bigints are written as plain decimal strings. */
export const toPlainJson = (value: unknown, space?: number): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), space);

/** JSON for `Inputs`, to be read back by `fromJson`: bigints are written as "<digits>n". */
export const toJson = (value: unknown, space?: number): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v), space);

export const fromJson = <T>(text: string): T => JSON.parse(text, (_k, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

/** The inputs of the rankings published for epochs `from` to `to` only: all of membership, which
 *  the members of any epoch depend on, and the probes of the epochs before those. */
export function window(inputs: Inputs, from: bigint, to: bigint): Inputs {
  const published = inputs.published.filter((p) => p.epoch >= from && p.epoch <= to);
  const probed = (epoch: bigint) => epoch >= from - 1n && epoch <= to - 1n;
  return {
    ...inputs,
    published,
    scored: inputs.scored.filter((s) => probed(s.epoch)),
    revealed: inputs.revealed.filter((r) => probed(r.epoch)),
    roots: inputs.roots,
  };
}
