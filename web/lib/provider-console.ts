// The provider console's chain reads that no other page makes: the provider's bond, opt-ins and
// frozen state in each RouteHook pool with its settled outcomes since the deployment block; the
// probe reports behind its last score; the endpoint's MCP liveness; and the W8 signals.
import "server-only";
import { isLiveMcp } from "@ether8/indexer/http";
import { readFacts } from "@ether8/signals/read";
import { type Report, computeSignals } from "@ether8/signals";
import { type Address, getAddress, isAddressEqual, keccak256, toBytes } from "viem";
import { erc20Abi, revealed, routeBondAbi, routeBondEvents, routeEvents, routeHookAbi, scoreBookAbi, scoreRefAbi } from "./abi";
import { CHAIN, Unavailable, client, describe, scanLogs } from "./chain";
import { type Outcomes, type Reveal, medianReport, outcomeCounts } from "./console";
import { config } from "./config";
import { SCORE_HISTORY } from "./scores";
import type { Tree } from "./tree";

export type PoolStanding = {
  name: string;
  family: "organic" | "sponsored";
  /** From the hook's PoolCreated events; null when none were found and the name was guessed. */
  created: boolean | null;
  bond: { amount: bigint; reserved: bigint; open: number; unbondsAt: number; out: boolean } | { error: string };
  /** Each rule version of the pool and whether the provider opted in to it. */
  versions: { version: number; optedIn: boolean | null }[];
  /** The routing snapshot: its epoch, whether the provider is a member and frozen there. */
  snapshot: { epoch: bigint; version: number; member: boolean; frozen: boolean } | { error: string };
  /** The provider's last Frozen event in this pool, if any. */
  lastFrozenBlock: bigint | null;
};

export type Market = {
  hook: Address;
  currency: { symbol: string; decimals: number; address: Address };
  pools: PoolStanding[];
  outcomes: Outcomes;
  scan: { from: bigint; to: bigint; source: string };
};

const sponsored = (name: string) => name.startsWith("featured.");

export async function readMarket(tree: Tree, provider: Address): Promise<Market> {
  if (!tree.routeHook) throw new Unavailable(tree.routeHookNote ?? "the tree names no RouteHook");
  const fromBlock = config().fromBlock;
  if (fromBlock === null) throw new Unavailable("ETHER8_FROM_BLOCK is not configured, so the hook's events cannot be bounded");
  const hook = tree.routeHook;
  const c = client();
  const head = await c.getBlockNumber();
  const [usdc, scan] = await Promise.all([
    c.readContract({ address: hook, abi: routeHookAbi, functionName: "USDC" }),
    scanLogs({ address: hook, events: [...routeEvents, ...routeBondEvents], fromBlock, toBlock: head }),
  ]);
  const [symbol, decimals] = await Promise.all([
    c.readContract({ address: usdc, abi: erc20Abi, functionName: "symbol" }),
    c.readContract({ address: usdc, abi: erc20Abi, functionName: "decimals" }),
  ]);

  const created = scan.logs.filter((l) => l.eventName === "PoolCreated").map((l) => String(l.args.name));
  const names = created.length ? created : tree.intents.flatMap(({ intent }) => [intent, `featured.${intent}`]);
  const keyOf = (name: string) => keccak256(toBytes(name));
  const versionsOf = new Map<string, number>();
  const frozenAt = new Map<string, bigint>();
  for (const log of scan.logs) {
    const key = String(log.args.intent);
    if (log.eventName === "RuleSet") versionsOf.set(key, Math.max(versionsOf.get(key) ?? 0, Number(log.args.version)));
    if (log.eventName === "Frozen" && isAddressEqual(log.args.provider as Address, provider)) frozenAt.set(key, log.blockNumber);
  }

  const optCalls = names.flatMap((name) =>
    Array.from({ length: versionsOf.get(keyOf(name)) ?? 0 }, (_, i) => ({ name, version: i + 1 })),
  );
  const [bonds, routing, opted] = await Promise.all([
    c.multicall({
      contracts: names.map((name) => ({ address: hook, abi: routeBondAbi, functionName: "bondOf" as const, args: [keyOf(name), provider] as const })),
      allowFailure: true,
    }),
    c.multicall({
      contracts: names.map((name) => ({ address: hook, abi: routeHookAbi, functionName: "routing" as const, args: [name] as const })),
      allowFailure: true,
    }),
    c.multicall({
      contracts: optCalls.map((o) => ({
        address: hook,
        abi: routeBondAbi,
        functionName: "optedIn" as const,
        args: [keyOf(o.name), provider, o.version] as const,
      })),
      allowFailure: true,
    }),
  ]);

  const pools: PoolStanding[] = names.map((name, i) => {
    const b = bonds[i];
    const r = routing[i];
    let snapshot: PoolStanding["snapshot"];
    if (r.status !== "success") snapshot = { error: describe(r.error) };
    else {
      const [epoch, version, , , members, , , inactive] = r.result;
      const index = members.findIndex((m) => isAddressEqual(m, provider));
      snapshot = { epoch, version, member: index >= 0, frozen: index >= 0 && ((inactive >> index) & 1) === 1 };
    }
    return {
      name,
      family: sponsored(name) ? "sponsored" : "organic",
      created: created.length ? true : null,
      bond:
        b.status === "success"
          ? { amount: b.result[0], reserved: b.result[1], open: b.result[2], unbondsAt: b.result[3], out: b.result[4] }
          : { error: describe(b.error) },
      versions: optCalls.flatMap((o, j) =>
        o.name === name ? [{ version: o.version, optedIn: opted[j].status === "success" ? (opted[j].result as boolean) : null }] : [],
      ),
      snapshot,
      lastFrozenBlock: frozenAt.get(keyOf(name)) ?? null,
    };
  });

  return {
    hook,
    currency: { symbol, decimals, address: getAddress(usdc) },
    pools,
    outcomes: outcomeCounts(scan.logs, provider),
    scan: { from: scan.from, to: scan.to, source: scan.source },
  };
}

export type Why = {
  epoch: bigint;
  latencyRef: number;
  reveals: (Reveal & { prober: Address })[];
  median: ReturnType<typeof medianReport>;
  scan: { from: bigint; to: bigint; source: string };
};

/** The reveals of `epoch` for one provider and the median report the ScoreBook scored. */
export async function readWhy(tree: Tree, provider: Address, epoch: bigint): Promise<Why> {
  const c = client();
  const [head, latencyRef, epochSeconds] = await Promise.all([
    c.getBlockNumber(),
    c.readContract({ address: tree.scoreBook, abi: scoreRefAbi, functionName: "LATENCY_REF" }),
    c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: "EPOCH_SECONDS" }),
  ]);
  // The same look-back as the scorebook's Scored scan (lib/scores.ts).
  const span = BigInt(Math.ceil(epochSeconds / 12)) * BigInt(SCORE_HISTORY + 2) * 2n;
  const fromBlock = head > span ? head - span : 0n;
  const scan = await scanLogs({ address: tree.scoreBook, events: [revealed], args: { epoch, provider }, fromBlock, toBlock: head });
  const reveals = scan.logs.map((l) => ({
    prober: getAddress(l.args.prober as Address),
    latencyP50: Number(l.args.latencyP50),
    availabilityBps: Number(l.args.availabilityBps),
    schemaOk: Boolean(l.args.schemaOk),
  }));
  return { epoch, latencyRef: Number(latencyRef), reveals, median: medianReport(reveals, Number(latencyRef)), scan: { from: scan.from, to: scan.to, source: scan.source } };
}

/** The guarded MCP probe of the indexer (https only, public addresses only, no redirects, never pays). */
export async function probeMcp(url: string): Promise<boolean> {
  return isLiveMcp(url);
}

/** How many blocks before each listing the signals look for funding transfers. */
export const SIGNAL_LOOKBACK = 1_000;

export type Signals = { reports: Report[]; lookbackBlocks: number; fromBlock: bigint };

/** W8: the anti-spam signals of every listed provider, from public chain data. */
export async function readSignals(tree: Tree): Promise<Signals> {
  const cfg = config();
  if (cfg.fromBlock === null) throw new Unavailable("ETHER8_FROM_BLOCK is not configured, so the provider book cannot be scanned");
  if (!cfg.universalResolver) throw new Unavailable("ENS_UNIVERSAL_RESOLVER is not configured");
  if (cfg.rpcUrls.length === 0) throw new Unavailable("no RPC endpoint is configured (SEPOLIA_RPC_URL)");
  let last = "no RPC endpoint answered";
  for (const rpcUrl of cfg.rpcUrls) {
    try {
      const facts = await readFacts({
        rpcUrl,
        providerBook: tree.providerBook,
        fromBlock: cfg.fromBlock,
        universalResolver: cfg.universalResolver,
        rootName: tree.rootName,
        chainId: CHAIN.id,
        lookbackBlocks: SIGNAL_LOOKBACK,
      });
      return { reports: computeSignals(facts), lookbackBlocks: SIGNAL_LOOKBACK, fromBlock: cfg.fromBlock };
    } catch (error) {
      // The RPC URL can carry a key; describe() strips URLs, and the raw URL is cut out besides.
      last = describe(error).split(rpcUrl).join("<rpc>");
    }
  }
  throw new Unavailable(`signals unavailable: ${last}`);
}
