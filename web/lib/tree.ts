// Discovers the Ether8 tree from its ENS name. The only inputs are the Universal Resolver and the
// root name of the published dictionary:
//   UR.ROOT_REGISTRY → "eth" → "<root label>": the root registry, and its resolver;
//   a SearchResolver there names the title resolver behind it (RESOLVER());
//   the root registry's labels are the intents; each intent's subregistry holds its titles;
//   a title's owner is the TitleAwarder, whose owner is the OrganicRanker, which names the
//   ScoreBook and the ProviderBook. Every link is checked back the other way.
import "server-only";
import { DICTIONARY } from "@ether8/names";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, getAddress, hexToBigInt, isAddressEqual, labelhash, zeroAddress } from "viem";
import { awarderAbi, labelRegistered, rolesChanged, providerBookAbi, rankerAbi, registryAbi, routeHookAbi, searchResolverAbi, universalResolverAbi } from "./abi";
import { Unavailable, client, describe, scanLogs } from "./chain";
import { config } from "./config";
import { dictionaryIntents } from "./intents";

export type Tree = {
  rootName: string;
  universalResolver: Address;
  ethRegistry: Address;
  rootRegistry: Address;
  /** ether8.eth's resolver: the title resolver, or a SearchResolver in front of it. */
  rootResolver: Address;
  titleResolver: Address;
  /**
   * The SearchResolver, and the dictionary hash it pins next to the one bundled with this site
   * (@ether8/names): the bundled root, qualifiers and intents are only trusted when they match.
   */
  search: { resolver: Address; dictionary: string; bundled: string; matches: boolean } | null;
  providerRegistry: Address;
  intents: { intent: string; titleRegistry: Address }[];
  awarder: Address;
  aliases: Address;
  ranker: Address;
  scoreBook: Address;
  providerBook: Address;
  /** Only set once its RANKER() is the discovered ranker. */
  routeHook: Address | null;
  routeHookNote: string | null;
  intentSource: string;
};

const same = (a: Address, b: Address) => isAddressEqual(a, b);

/**
 * SHA-256 of the dictionary file bundled with this site, as @ether8/names/hash computes it. Read
 * from the installed package by path (traced into the build by next.config.ts), because a bundler
 * cannot follow that module's import.meta.url file read.
 */
function bundledDictionaryHash(): string {
  const bytes = readFileSync(join(process.cwd(), "node_modules", "@ether8", "names", "dictionary.json"));
  return `0x${createHash("sha256").update(bytes).digest("hex")}`;
}

export async function discoverTree(): Promise<Tree> {
  const cfg = config();
  if (!cfg.universalResolver) throw new Unavailable("ENS_UNIVERSAL_RESOLVER is not configured");
  const c = client();
  const ur = cfg.universalResolver;
  const rootName = DICTIONARY.root;
  const [rootLabel, tld] = rootName.split(".");
  const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    c.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;

  const ensRootRegistry = await read<Address>(ur, universalResolverAbi, "ROOT_REGISTRY");
  const ethRegistry = await read<Address>(ensRootRegistry, registryAbi, "getSubregistry", [tld]);
  const [rootRegistry, rootResolver] = await Promise.all([
    read<Address>(ethRegistry, registryAbi, "getSubregistry", [rootLabel]),
    read<Address>(ethRegistry, registryAbi, "getResolver", [rootLabel]),
  ]);
  if (rootRegistry === zeroAddress) throw new Unavailable(`${rootName} has no registry on chain`);
  if (rootResolver === zeroAddress) throw new Unavailable(`${rootName} has no resolver on chain`);

  // A SearchResolver forwards to the title resolver; a plain resolver is the title resolver.
  let titleResolver = rootResolver;
  let search: Tree["search"] = null;
  const inner = await read<Address>(rootResolver, searchResolverAbi, "RESOLVER").catch(() => null);
  if (inner && inner !== zeroAddress) {
    titleResolver = inner;
    const dictionary = await read<string>(rootResolver, searchResolverAbi, "dictionary");
    const bundled = bundledDictionaryHash();
    search = { resolver: rootResolver, dictionary, bundled, matches: dictionary.toLowerCase() === bundled.toLowerCase() };
  }

  const providerRegistry = await read<Address>(rootRegistry, registryAbi, "getSubregistry", ["providers"]);

  // Intents: every label registered under the root, and every intent the dictionary spells.
  const labels = new Set(dictionaryIntents());
  let intentSource = "dictionary only: ETHER8_FROM_BLOCK is not configured, so LabelRegistered events are not read";
  const head = await c.getBlockNumber();
  if (cfg.fromBlock !== null) {
    try {
      const scan = await scanLogs({ address: rootRegistry, events: [labelRegistered], fromBlock: cfg.fromBlock, toBlock: head });
      for (const log of scan.logs) labels.add(String(log.args.label));
      intentSource = `dictionary + LabelRegistered (${scan.source})`;
    } catch (error) {
      intentSource = `dictionary only: LabelRegistered events unavailable (${describe(error)})`;
    }
  }
  labels.delete("providers");
  const candidates = [...labels].sort();
  const subregistries = await c.multicall({
    contracts: candidates.map((label) => ({
      address: rootRegistry,
      abi: registryAbi,
      functionName: "getSubregistry" as const,
      args: [label] as const,
    })),
    allowFailure: true,
  });
  const intents = candidates
    .map((intent, i) => ({ intent, titleRegistry: subregistries[i].result as Address | undefined }))
    .filter((x): x is { intent: string; titleRegistry: Address } => !!x.titleRegistry && x.titleRegistry !== zeroAddress);
  if (intents.length === 0) throw new Unavailable(`no intent is registered under ${rootName}`);

  // The awarder owns every title it ever registered, expired or not.
  let awarder: Address | null = null;
  for (const { titleRegistry } of intents) {
    for (const qualifier of Object.keys(DICTIONARY.qualifiers.organic)) {
      const tokenId = await read<bigint>(titleRegistry, registryAbi, "getTokenId", [hexToBigInt(labelhash(qualifier))]).catch(() => null);
      if (tokenId === null) continue;
      const owner = await read<Address>(titleRegistry, registryAbi, "latestOwnerOf", [tokenId]).catch(() => zeroAddress);
      if (owner !== zeroAddress) {
        awarder = owner;
        break;
      }
    }
    if (awarder) break;
  }
  // Before any award, the awarder is found as the account granted roles on a title registry.
  if (!awarder && cfg.fromBlock !== null) {
    for (const { titleRegistry } of intents) {
      const scan = await scanLogs({ address: titleRegistry, events: [rolesChanged], fromBlock: cfg.fromBlock, toBlock: head }).catch(
        () => null,
      );
      for (const log of scan?.logs ?? []) {
        const account = log.args.account as Address;
        const [res, root] = await Promise.all([
          read<Address>(account, awarderAbi, "RESOLVER").catch(() => null),
          read<Address>(account, awarderAbi, "ROOT_REGISTRY").catch(() => null),
        ]);
        if (res && root && same(res, titleResolver) && same(root, rootRegistry)) {
          awarder = account;
          break;
        }
      }
      if (awarder) break;
    }
  }
  if (!awarder) throw new Unavailable("no title has been awarded and no awarder holds a role on a title registry");

  const [awarderResolver, awarderRoot, aliases, ranker] = await Promise.all([
    read<Address>(awarder, awarderAbi, "RESOLVER"),
    read<Address>(awarder, awarderAbi, "ROOT_REGISTRY"),
    read<Address>(awarder, awarderAbi, "ALIASES"),
    read<Address>(awarder, awarderAbi, "owner"),
  ]);
  if (!same(awarderResolver, titleResolver) || !same(awarderRoot, rootRegistry)) {
    throw new Unavailable(`the title owner ${awarder} does not write ${rootName}'s tree`);
  }
  const [rankerAwarder, scoreBook, providerBook] = await Promise.all([
    read<Address>(ranker, rankerAbi, "AWARDER"),
    read<Address>(ranker, rankerAbi, "SCORES"),
    read<Address>(ranker, rankerAbi, "PROVIDERS"),
  ]);
  if (!same(rankerAwarder, awarder)) throw new Unavailable("the awarder's owner is not its ranker");
  const bookRegistry = await read<Address>(providerBook, providerBookAbi, "PROVIDER_REGISTRY");
  if (!same(bookRegistry, providerRegistry)) throw new Unavailable("the ProviderBook names another provider registry");

  // The hook cannot be reached from the names, so it is configured, then checked against the tree.
  let routeHook: Address | null = null;
  let routeHookNote: string | null = null;
  if (cfg.routeHook) {
    const hookRanker = await read<Address>(cfg.routeHook, routeHookAbi, "RANKER").catch(() => null);
    if (hookRanker && same(hookRanker, ranker)) routeHook = cfg.routeHook;
    else routeHookNote = `ROUTE_HOOK ${cfg.routeHook} does not route for the discovered ranker; not shown`;
  } else {
    routeHookNote = "ROUTE_HOOK is not configured";
  }

  return {
    rootName,
    universalResolver: ur,
    ethRegistry,
    rootRegistry: getAddress(rootRegistry),
    rootResolver: getAddress(rootResolver),
    titleResolver: getAddress(titleResolver),
    search,
    providerRegistry: getAddress(providerRegistry),
    intents,
    awarder: getAddress(awarder),
    aliases: getAddress(aliases),
    ranker: getAddress(ranker),
    scoreBook: getAddress(scoreBook),
    providerBook: getAddress(providerBook),
    routeHook,
    routeHookNote,
    intentSource,
  };
}
