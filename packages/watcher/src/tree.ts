// Builds the watch set from chain. Everything follows from the organic ranker: its awarder names
// the title resolver, the root registry and the alias manager; the registries name the rest. The
// root name's entry in the .eth registry must point at the same tree, or nothing is watched.
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeFunctionResult,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBigInt,
  keccak256,
  labelhash,
  namehash,
  pad,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  toHex,
  zeroAddress,
} from "viem";
import { packetToBytes } from "viem/ens";
import { type Anchor, type Rule, type TimingTarget, type Tx, type WatchSet, type Watched, packedAddress } from "./policy.ts";

const rankerAbi = parseAbi([
  "function AWARDER() view returns (address)",
  "function SCORES() view returns (address)",
  "function PROVIDERS() view returns (address)",
]);
const awarderAbi = parseAbi([
  "function RESOLVER() view returns (address)",
  "function ROOT_REGISTRY() view returns (address)",
  "function ALIASES() view returns (address)",
]);
const ownerAbi = parseAbi(["function owner() view returns (address)"]);
const searchAbi = parseAbi(["function RESOLVER() view returns (address)", "function ALIASES() view returns (address)"]);
const sponsorAbi = parseAbi(["function sponsor() view returns (address)"]);
const recordIdAbi = parseAbi(["function getRecordId(bytes32 node) view returns (uint256)"]);
const registryAbi = parseAbi([
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function getOwner(uint256 anyId) view returns (address)",
]);
const bookAbi = parseAbi(["function membersOf(string intent) view returns (address[])"]);
const scoreAbi = parseAbi(["function EPOCH_SECONDS() view returns (uint32)"]);
const resolverAbi = parseAbi([
  "function data(bytes32 node, string key) view returns (bytes)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);
const hookAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "function poolManager() view returns (address)",
  "function poolKey(string intent) view returns (PoolKey)",
]);
const claimed = parseAbiItem("event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)");

/** Foundry's deterministic CREATE2 deployer, through which the tree's contracts were created. */
export const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
/** v4-core `StateLibrary.POOLS_SLOT`. */
const POOLS_SLOT = 6n;

export type TreeConfig = {
  ranker: Address;
  ethRegistry: Address;
  rootLabel: string;
  intents: readonly string[];
  /** The ENS factory that deploys the tree's registry and resolver proxies. */
  verifiableFactory: Address;
  routeHook?: Address;
  /** CCA auctions to time, with their clearing interval in seconds if known. */
  auctions?: readonly { address: Address; period?: number }[];
  /** Provider labels to look at besides those found in `Claimed` logs. */
  labels?: readonly string[];
  /** Where to scan `Claimed` logs from; no scan if absent. */
  claimedFromBlock?: bigint;
};

export type Tree = {
  operator: Address;
  /** The root name's resolver: the tree resolver itself, or a search resolver in front of it. */
  rootResolver: Address;
  searchResolver?: Address;
  /** The awarder's sponsor (the M6 market), if one is set. */
  sponsor?: Address;
  /** Index of the tree resolver's `node => recordId` mapping, found on chain; null if not found. */
  recordIdsIndex: bigint | null;
  anchor: Anchor;
  ranker: Address;
  awarder: Address;
  aliases: Address;
  titleResolver: Address;
  rootRegistry: Address;
  providerRegistry: Address;
  scoreBook: Address;
  providerBook: Address;
  titleRegistries: Record<string, Address>;
  providers: { address: Address; label: string; resolver: Address; accounts: Address[] }[];
  epochSeconds: number;
};

export class TreeMismatch extends Error {}

const lower = (a: string) => a.toLowerCase() as Address;
const sel = (signature: string) => toFunctionSelector(signature);

/** Labels from `Claimed` logs, scanned in chunks; a range the node has pruned is skipped. */
async function claimedLabels(client: PublicClient, book: Address, from: bigint): Promise<string[]> {
  const head = await client.getBlockNumber();
  const labels = new Set<string>();
  for (let start = from; start <= head; start += 5_000n) {
    const end = start + 4_999n > head ? head : start + 4_999n;
    for (let attempt = 1; ; attempt++) {
      try {
        for (const log of await client.getLogs({ address: book, event: claimed, fromBlock: start, toBlock: end })) {
          labels.add(log.args.label!);
        }
        break;
      } catch (error) {
        // a pruned range is covered by the configured labels; anything else is retried, then thrown
        if (/prun/i.test(String((error as { details?: string }).details ?? (error as Error).message))) break;
        if (attempt >= 4) throw error;
        await new Promise((done) => setTimeout(done, 300 * attempt));
      }
    }
  }
  return [...labels];
}

/** The pool state's first four slots in the PoolManager: slot0, both fee growths, liquidity. */
export function poolStateSlots(key: {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}): Hex[] {
  const id = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
  const base = hexToBigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, POOLS_SLOT])));
  return [0n, 1n, 2n, 3n].map((i) => pad(toHex(base + i), { size: 32 }));
}

/**
 * The index `p` of a mapping whose entry for `key` sits at `keccak256(key . p)`, found by reading
 * storage: the first `p` below `limit` whose word passes `match`. Layouts differ between releases,
 * so they are read, not assumed.
 */
export async function findMappingIndex(
  client: PublicClient,
  address: Address,
  key: Hex,
  match: (word: Hex) => boolean,
  limit = 1_024,
): Promise<bigint | null> {
  const BATCH = 64;
  for (let start = 0; start < limit; start += BATCH) {
    const indexes = Array.from({ length: BATCH }, (_, i) => BigInt(start + i));
    const words = await Promise.all(indexes.map((p) => client.getStorageAt({ address, slot: mappingSlot(key, p) })));
    const hit = words.findIndex((w) => w !== undefined && w !== "0x" && match(pad(w)));
    if (hit >= 0) return indexes[hit];
  }
  return null;
}

export const mappingSlot = (key: Hex, index: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [pad(key), index]));

/** The `.eth` registry's two entry slots for `label`: the storage key is the labelhash with its low
 *  32 version bits cleared. */
async function readAnchor(client: PublicClient, registry: Address, label: string, subregistry: Address, resolver: Address): Promise<Anchor> {
  const key = toHex(hexToBigInt(labelhash(label)) & ~0xffffffffn, { size: 32 });
  const index = await findMappingIndex(client, registry, key, (w) => packedAddress(w) === lower(subregistry));
  if (index === null) throw new TreeMismatch(`no storage entry for ${label} found in the .eth registry`);
  const subregistrySlot = mappingSlot(key, index);
  const resolverSlot = pad(toHex(hexToBigInt(subregistrySlot) + 1n));
  const word = await client.getStorageAt({ address: registry, slot: resolverSlot });
  if (!word || packedAddress(pad(word)) !== lower(resolver)) throw new TreeMismatch(`unexpected .eth registry layout for ${label}`);
  return { address: lower(registry), subregistrySlot, resolverSlot, subregistry: lower(subregistry), resolver: lower(resolver) };
}

/** The DNS-encoded name's namehash, from its wire bytes. */
export function dnsNamehash(name: Hex): Hex {
  const bytes = Buffer.from(name.slice(2), "hex");
  const labels: Buffer[] = [];
  for (let i = 0; i < bytes.length && bytes[i] !== 0; i += bytes[i] + 1) labels.push(bytes.subarray(i + 1, i + 1 + bytes[i]));
  let node: Hex = `0x${"00".repeat(32)}`;
  for (const label of labels.reverse()) node = keccak256(`${node}${keccak256(label).slice(2)}` as Hex);
  return node;
}

export async function readTree(client: PublicClient, cfg: TreeConfig): Promise<Tree> {
  const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;

  const [awarder, scoreBook, providerBook] = await Promise.all([
    read<Address>(cfg.ranker, rankerAbi, "AWARDER"),
    read<Address>(cfg.ranker, rankerAbi, "SCORES"),
    read<Address>(cfg.ranker, rankerAbi, "PROVIDERS"),
  ]);
  const [titleResolver, rootRegistry, aliases] = await Promise.all([
    read<Address>(awarder, awarderAbi, "RESOLVER"),
    read<Address>(awarder, awarderAbi, "ROOT_REGISTRY"),
    read<Address>(awarder, awarderAbi, "ALIASES"),
  ]);
  const [anchorRegistry, anchorResolver, awarderOwner] = await Promise.all([
    read<Address>(cfg.ethRegistry, registryAbi, "getSubregistry", [cfg.rootLabel]),
    read<Address>(cfg.ethRegistry, registryAbi, "getResolver", [cfg.rootLabel]),
    read<Address>(awarder, ownerAbi, "owner"),
  ]);
  if (lower(anchorRegistry) !== lower(rootRegistry)) throw new TreeMismatch(`${cfg.rootLabel}.eth does not point at the ranker's tree`);
  // the root may be answered by a search resolver that forwards to the tree resolver
  let searchResolver: Address | undefined;
  if (lower(anchorResolver) !== lower(titleResolver)) {
    const [forward, forwardAliases] = await Promise.all([
      read<Address>(anchorResolver, searchAbi, "RESOLVER").catch(() => zeroAddress),
      read<Address>(anchorResolver, searchAbi, "ALIASES").catch(() => zeroAddress),
    ]);
    if (lower(forward) !== lower(titleResolver) || lower(forwardAliases) !== lower(aliases)) {
      throw new TreeMismatch(`${cfg.rootLabel}.eth's resolver neither is nor forwards to the tree's resolver`);
    }
    searchResolver = lower(anchorResolver);
  }
  if (lower(awarderOwner) !== lower(cfg.ranker)) throw new TreeMismatch("the title awarder is not owned by the ranker");

  const [operator, providerRegistry, epochSeconds, sponsor] = await Promise.all([
    read<Address>(aliases, ownerAbi, "owner"),
    read<Address>(rootRegistry, registryAbi, "getSubregistry", ["providers"]),
    read<number>(scoreBook, scoreAbi, "EPOCH_SECONDS"),
    // before M6 the awarder has no sponsor role
    read<Address>(awarder, sponsorAbi, "sponsor").catch(() => zeroAddress),
  ]);
  const anchor = await readAnchor(client, cfg.ethRegistry, cfg.rootLabel, anchorRegistry, anchorResolver);

  // where the tree resolver keeps `node => recordId`, from a reserved canonical name
  let recordIdsIndex: bigint | null = null;
  const canonical = namehash(`best.${cfg.intents[0]}.${cfg.rootLabel}.eth`);
  const recordId = await read<bigint>(titleResolver, recordIdAbi, "getRecordId", [canonical]).catch(() => 0n);
  if (recordId !== 0n) recordIdsIndex = await findMappingIndex(client, titleResolver, canonical, (w) => hexToBigInt(w) === recordId);
  const titleRegistries: Record<string, Address> = {};
  for (const intent of cfg.intents) {
    const registry = await read<Address>(rootRegistry, registryAbi, "getSubregistry", [intent]);
    if (registry !== zeroAddress) titleRegistries[intent] = registry;
  }

  const labels = new Set(cfg.labels ?? []);
  if (cfg.claimedFromBlock !== undefined) {
    for (const label of await claimedLabels(client, providerBook, cfg.claimedFromBlock)) labels.add(label);
  }
  const rootName = `${cfg.rootLabel}.eth`;
  const chainId = await client.getChainId();
  const providers: Tree["providers"] = [];
  for (const label of labels) {
    const [owner, resolver] = await Promise.all([
      read<Address>(providerRegistry, registryAbi, "getOwner", [hexToBigInt(labelhash(label))]),
      read<Address>(providerRegistry, registryAbi, "getResolver", [label]),
    ]);
    if (owner === zeroAddress || resolver === zeroAddress) continue;
    const node = namehash(`${label}.providers.${rootName}`);
    // the resolver answers record reads through `resolve`, not as direct calls
    const call = encodeFunctionData({ abi: resolverAbi, functionName: "data", args: [node, `accounts[${chainId}]`] });
    const answer = await read<Hex>(resolver, resolverAbi, "resolve", [toHex(packetToBytes(`${label}.providers.${rootName}`)), call]).catch(
      () => null,
    );
    const listed = answer ? (decodeFunctionResult({ abi: resolverAbi, functionName: "data", data: answer }) as Hex) : "0x";
    const accounts: Address[] = [];
    // ENSIP-28: one address per 32-byte word, in its low 20 bytes
    for (let i = 2; i + 64 <= listed.length; i += 64) accounts.push(lower(`0x${listed.slice(i + 24, i + 64)}`));
    providers.push({ address: lower(owner), label, resolver: lower(resolver), accounts });
  }
  return {
    operator: lower(operator),
    rootResolver: lower(anchorResolver),
    searchResolver,
    sponsor: sponsor === zeroAddress ? undefined : lower(sponsor),
    recordIdsIndex,
    anchor,
    ranker: lower(cfg.ranker),
    awarder: lower(awarder),
    aliases: lower(aliases),
    titleResolver: lower(titleResolver),
    rootRegistry: lower(rootRegistry),
    providerRegistry: lower(providerRegistry),
    scoreBook: lower(scoreBook),
    providerBook: lower(providerBook),
    titleRegistries: Object.fromEntries(Object.entries(titleRegistries).map(([k, v]) => [k, lower(v)])),
    providers,
    epochSeconds: Number(epochSeconds),
  };
}

/** Routed providers of the intents for which no provider name was found. */
export async function missingMembers(client: PublicClient, tree: Tree, intents: readonly string[]): Promise<Address[]> {
  const known = new Set(tree.providers.map((p) => p.address));
  const missing = new Set<Address>();
  for (const intent of intents) {
    const members = (await client.readContract({
      address: tree.providerBook,
      abi: bookAbi,
      functionName: "membersOf",
      args: [intent],
    })) as readonly Address[];
    for (const m of members) if (!known.has(lower(m))) missing.add(lower(m));
  }
  return [...missing];
}

/** The known flows that write the tree. */
export function treeRules(tree: Tree, cfg: Pick<TreeConfig, "verifiableFactory">): Rule[] {
  const titleRegistries = Object.values(tree.titleRegistries);
  const everything = [
    tree.rootRegistry,
    tree.providerRegistry,
    tree.titleResolver,
    tree.aliases,
    tree.awarder,
    ...titleRegistries,
    ...tree.providers.map((p) => p.resolver),
    ...(tree.searchResolver ? [tree.searchResolver] : []),
  ];
  const rules: Rule[] = [
    {
      // permissionless; the ranker decides from scores alone and is the awarder's only owner
      name: "ranker close -> awarder",
      to: tree.ranker,
      selectors: [sel("close(string)")],
      from: "any",
      writes: [tree.titleResolver, ...titleRegistries],
    },
    {
      name: "operator alias management",
      to: tree.aliases,
      selectors: [sel("reserve(bytes)"), sel("link(bytes,bytes32)"), sel("unlink(bytes)")],
      from: [tree.operator],
      writes: [tree.aliases, tree.titleResolver],
    },
    {
      name: "operator registers a label",
      to: tree.rootRegistry,
      selectors: [sel("register(string,address,address,address,uint256,uint64)")],
      from: [tree.operator],
      writes: [tree.rootRegistry],
    },
    {
      name: "operator registers a provider",
      to: tree.providerRegistry,
      selectors: [sel("register(string,address,address,address,uint256,uint64)")],
      from: [tree.operator],
      writes: [tree.providerRegistry],
    },
    {
      name: "operator deploys the tree",
      to: CREATE2_DEPLOYER,
      selectors: [],
      from: [tree.operator],
      writes: everything,
      code: true,
    },
    {
      name: "operator deploys a tree proxy",
      to: lower(cfg.verifiableFactory),
      selectors: [],
      from: [tree.operator],
      writes: everything,
      code: true,
    },
    {
      // set once: the awarder refuses a second sponsor
      name: "operator sets the awarder's sponsor",
      to: tree.awarder,
      selectors: [sel("setSponsor(address)")],
      from: [tree.operator],
      writes: [tree.awarder],
    },
    {
      // only the owner can call it, and once the ranker owns the awarder no account can
      name: "operator hands the awarder to the ranker",
      to: tree.awarder,
      selectors: [sel("transferOwnership(address)")],
      from: [tree.operator],
      writes: [tree.awarder],
    },
  ];
  if (tree.sponsor) {
    // The sponsor is the only account the awarder lets write `featured.<intent>`, so whatever is
    // sent to it can only reach that title.
    rules.push({
      name: "sponsor award -> awarder",
      to: tree.sponsor,
      selectors: [],
      from: "any",
      writes: [tree.titleResolver, ...titleRegistries],
    });
  }
  if (tree.searchResolver && tree.recordIdsIndex !== null) {
    const index = tree.recordIdsIndex;
    const materialise = sel("materialise(bytes,bytes)");
    // Anyone may submit a checked gateway match. It links one unknown name: the only write is that
    // name's record id in the tree resolver.
    rules.push({
      name: "search materialise",
      to: tree.searchResolver,
      selectors: [materialise],
      from: "any",
      writes: [tree.titleResolver],
      slots: (tx: Tx) => {
        try {
          const [name] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], `0x${tx.input.slice(10)}`);
          return [mappingSlot(dnsNamehash(name), index)];
        } catch {
          return undefined;
        }
      },
    });
  }
  const recordSetters = [
    sel("setText(bytes,string,string)"),
    sel("setData(bytes,string,bytes)"),
    sel("setAddress(bytes,uint256,bytes)"),
    sel("multicall(bytes[])"),
  ];
  for (const p of tree.providers) {
    // the resolver's own roles limit the provider to its granted keys
    rules.push({ name: `provider ${p.label} writes its records`, to: p.resolver, selectors: recordSetters, from: [p.address], writes: [p.resolver] });
    rules.push({
      name: `operator sets up provider ${p.label}`,
      to: p.resolver,
      selectors: [
        sel("grantSetterRoles(bytes,address)"),
        sel("revokeRootRoles(uint256,address)"),
        sel("setText(bytes,string,string)"),
      ],
      from: [tree.operator],
      writes: [p.resolver],
    });
  }
  return rules;
}

export async function watchSet(client: PublicClient, cfg: TreeConfig): Promise<{ tree: Tree; set: WatchSet }> {
  const tree = await readTree(client, cfg);
  const watched = new Map<Address, Watched>();
  const add = (w: Watched) => watched.set(lower(w.address), { ...w, address: lower(w.address) });
  add({ address: tree.rootRegistry, role: "root-registry" });
  add({ address: tree.providerRegistry, role: "provider-registry" });
  add({ address: tree.titleResolver, role: "title-resolver" });
  add({ address: tree.aliases, role: "alias-manager" });
  add({ address: tree.awarder, role: "title-awarder" });
  // its signer, dictionary and gateways decide search answers: written only by planned calls
  if (tree.searchResolver) add({ address: tree.searchResolver, role: "search-resolver" });
  for (const [intent, address] of Object.entries(tree.titleRegistries)) add({ address, role: "title-registry", intent });
  for (const p of tree.providers) add({ address: p.resolver, role: "provider-resolver", provider: p.address, label: p.label });

  const consentAccounts = new Map<Address, Address[]>();
  for (const p of tree.providers) {
    for (const account of new Set([...p.accounts, p.address])) {
      consentAccounts.set(account, [...(consentAccounts.get(account) ?? []), p.address]);
    }
  }

  const timing: TimingTarget[] = [
    { name: "scorebook", address: tree.scoreBook, period: tree.epochSeconds },
    { name: "ranker", address: tree.ranker, period: tree.epochSeconds },
    { name: "title-resolver", address: tree.titleResolver, period: tree.epochSeconds },
  ];
  if (cfg.routeHook) {
    timing.push({ name: "routehook", address: lower(cfg.routeHook), period: tree.epochSeconds });
    const poolManager = (await client.readContract({ address: cfg.routeHook, abi: hookAbi, functionName: "poolManager" })) as Address;
    for (const intent of cfg.intents) {
      const key = await client
        .readContract({ address: cfg.routeHook, abi: hookAbi, functionName: "poolKey", args: [intent] })
        .catch(() => null);
      if (!key || key.hooks === zeroAddress) continue;
      timing.push({ name: `pool:${intent}`, address: lower(poolManager), slots: poolStateSlots(key), period: tree.epochSeconds });
    }
  }
  for (const a of cfg.auctions ?? []) timing.push({ name: `cca:${lower(a.address)}`, address: lower(a.address), period: a.period });

  return {
    tree,
    set: {
      watched,
      rules: treeRules(tree, cfg),
      consentAccounts,
      timing,
      scoreBook: tree.scoreBook,
      reloadOn: [tree.providerBook, tree.providerRegistry, tree.rootRegistry, ...tree.providers.map((p) => p.resolver)],
      anchor: tree.anchor,
      operator: tree.operator,
    },
  };
}
