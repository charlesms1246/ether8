// What every tool works with: the chain through two clients, the contracts found from RouteHook,
// and the buyer SDK's own pieces (resolution, routing, verification). The pieces are injectable so
// a test can stand in for the chain; by default they are the SDK's.
import { DICTIONARY } from "@ether8/names";
import { AlarmFeed } from "@ether8/sdk/alarms";
import { type Answer, type Config as ResolveConfig, resolve as sdkResolve } from "@ether8/sdk";
import { route as sdkRoute } from "@ether8/sdk/route";
import { type Directory, type VerifyContext, buyerContext, chainDirectory } from "@ether8/sdk/verify";
import { type Address, type PublicClient, createPublicClient, http, keccak256, toBytes } from "viem";
import { sepolia } from "viem/chains";
import * as abi from "./abi.ts";
import { ccipRequest, gatewayOrigins } from "./ccip.ts";
import type { Config } from "./config.ts";

/** The contracts a tool reads, all found from RouteHook and the market. */
export type Discovered = {
  hook: Address;
  aliases: Address;
  usdc: Address;
  ranker: Address;
  scores: Address;
  providers: Address;
  /** The sponsored market; null while the hook names none. */
  market: Address | null;
  /** The market's eligibility hook and its currency. */
  eligibility: Address | null;
  currency: Address | null;
};

export type Deps = {
  resolve(query: string, config: ResolveConfig): Promise<Answer>;
  route: typeof sdkRoute;
  /** The SDK's checks of a provider, with the watcher feed behind them; null if none is configured. */
  verifyContext(d: Discovered): VerifyContext | null;
  /** Provider names and agent ids, from the provider book's `Claimed` logs and the identity registry. */
  directory(d: Discovered): Directory;
};

export type Ctx = {
  config: Config;
  /** Chain reads. CCIP-Read is off. */
  client: PublicClient;
  /** For `resolve`: follows CCIP-Read, only to the gateways the chain lists. */
  ccip: PublicClient;
  deps: Deps;
  discover(): Promise<Discovered>;
};

export const intentKey = (intent: string) => keccak256(toBytes(intent));
export const ROOT = DICTIONARY.root;
/** The chain every tool works on. */
export const CHAIN_ID = sepolia.id;

const ZERO = /^0x0*$/;

export function createCtx(config: Config, overrides: Partial<Pick<Ctx, "client" | "ccip">> & { deps?: Partial<Deps> } = {}): Ctx {
  const client =
    overrides.client ?? (createPublicClient({ chain: sepolia, transport: http(config.rpcUrl), ccipRead: false }) as PublicClient);

  let origins: { at: number; set: Promise<Set<string>> } | undefined;
  const allowed = async () => {
    if (!origins || Date.now() - origins.at > 5 * 60_000) {
      const set = (async () => {
        const resolver = await client.getEnsResolver({ name: ROOT, universalResolverAddress: config.universalResolver });
        return gatewayOrigins(client, resolver);
      })();
      set.catch(() => (origins = undefined));
      origins = { at: Date.now(), set };
    }
    return origins.set;
  };
  const ccip =
    overrides.ccip ??
    (createPublicClient({
      chain: sepolia,
      transport: http(config.rpcUrl),
      ccipRead: { request: ccipRequest(allowed) },
    }) as PublicClient);

  let found: Promise<Discovered> | undefined;
  const discover = () =>
    (found ??= (async () => {
      const read = <T>(address: Address, abis: readonly unknown[], functionName: string): Promise<T> =>
        client.readContract({ address, abi: abis, functionName } as never) as Promise<T>;
      const hook = config.routeHook;
      const [aliases, usdc, ranker, scores, providers, market] = await Promise.all([
        read<Address>(hook, [{ type: "function", name: "ALIASES", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }], "ALIASES"),
        read<Address>(hook, [{ type: "function", name: "USDC", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }], "USDC"),
        read<Address>(hook, abi.hookExtra, "RANKER"),
        read<Address>(hook, abi.hookExtra, "SCORES"),
        read<Address>(hook, abi.hookExtra, "PROVIDERS"),
        read<Address>(hook, abi.hookExtra, "MARKET"),
      ]);
      const hasMarket = !ZERO.test(market);
      const [eligibility, currency] = hasMarket
        ? await Promise.all([read<Address>(market, abi.market, "HOOK"), read<Address>(market, abi.market, "CURRENCY")])
        : [null, null];
      return { hook, aliases, usdc, ranker, scores, providers, market: hasMarket ? market : null, eligibility, currency };
    })().catch((error) => {
      found = undefined;
      throw error;
    }));

  // the SDK's checks of a provider, shared between calls so that its caches and the feed's state are
  let verify: VerifyContext | null | undefined;
  let names: Directory | undefined;
  const deps: Deps = {
    resolve: sdkResolve,
    route: sdkRoute,
    directory(d) {
      return (names ??= chainDirectory(client, {
        providerBook: d.providers,
        identityRegistry: config.identityRegistry,
        universalResolver: config.universalResolver,
        rootName: ROOT,
        fromBlock: config.fromBlock,
        labels: config.labels,
      }));
    },
    verifyContext(d) {
      if (verify !== undefined) return verify;
      if (!config.alarmsUrl) return (verify = null);
      verify = buyerContext({
        client,
        universalResolver: config.universalResolver,
        rootName: ROOT,
        identityRegistry: config.identityRegistry,
        alarms: new AlarmFeed(config.alarmsUrl, { head: () => client.getBlockNumber({ cacheTime: 0 }) }),
        directory: deps.directory(d),
        now: async () => (await client.getBlock()).timestamp,
      });
      return verify;
    },
    ...overrides.deps,
  };
  return { config, client, ccip, deps, discover };
}

/** The result of a tool: what it found, or why it will not go on. */
export type Refused = { status: "refused"; code: string; reason: string; [extra: string]: unknown };
export type Done<T> = { status: "ok" } & T;
export const refuse = (code: string, reason: string, extra: Record<string, unknown> = {}): Refused => ({
  status: "refused",
  code,
  reason,
  ...extra,
});
