// A stand-in for the chain: reads answered from a table, so each tool's refusals can be driven
// without a node. A read that is not in the table fails the test, so nothing is read by accident.
import type { Address, Hex, PublicClient } from "viem";
import { type Config } from "../src/config.ts";
import { type Deps, createCtx } from "../src/ctx.ts";
import { createConnector } from "../src/server.ts";

export const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
export const HOOK = a(0xa01);
export const SCORES = a(0xa02);
export const RANKER = a(0xa03);
export const PROVIDERS = a(0xa04);
export const MARKET = a(0xa05);
export const ELIGIBILITY = a(0xa06);
export const USDC = a(0xa07);
export const ALIASES = a(0xa08);
export const ROUTER = a(0xa09);
export const UR = a(0xa0a);
export const REGISTRY = a(0xa0b);

export const config: Config = {
  rpcUrl: "https://rpc.example/secret-key",
  universalResolver: UR,
  routeHook: HOOK,
  universalRouter: ROUTER,
  identityRegistry: REGISTRY,
  alarmsUrl: "https://watcher.example",
  fromBlock: 100n,
};

type Handler = (args: readonly unknown[]) => unknown;
export type World = {
  handlers: Record<string, Handler>;
  block: bigint;
  timestamp: bigint;
  logs: (params: { address: Address; args?: unknown; fromBlock: bigint; toBlock: bigint }) => unknown[];
  code: Record<string, Hex>;
  call: (params: { account?: string; to: Address; data: Hex }) => unknown;
  verified: boolean;
  reads: string[];
  /** A price a test may move: tests read it in their `routing` handler. */
  price?: bigint;
};

/** `at("0xaddr", "functionName", fn)` registers a handler. */
export function world(): World & { at(address: Address, fn: string, handler: Handler | unknown): void } {
  const w: World = { handlers: {}, block: 1_000n, timestamp: 1_800_000_000n, logs: () => [], code: {}, call: () => "0x", verified: true, reads: [] };
  return Object.assign(w, {
    at(address: Address, fn: string, handler: Handler | unknown) {
      w.handlers[`${address.toLowerCase()}:${fn}`] = typeof handler === "function" ? (handler as Handler) : () => handler;
    },
  });
}

export function fakeClient(w: World): PublicClient {
  const read = (address: Address, fn: string, args: readonly unknown[] = []) => {
    const key = `${address.toLowerCase()}:${fn}`;
    w.reads.push(key);
    const h = w.handlers[key];
    if (!h) throw new Error(`unexpected read ${key}`);
    return h(args);
  };
  return {
    chain: { id: 11155111 },
    getBlock: async () => ({ number: w.block, timestamp: w.timestamp }),
    getBlockNumber: async () => w.block,
    getCode: async ({ address }: { address: Address }) => w.code[address.toLowerCase()] ?? "0x",
    getEnsResolver: async () => a(0xe01),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => read(address, functionName, args),
    multicall: async ({ contracts }: { contracts: { address: Address; functionName: string; args?: readonly unknown[] }[] }) =>
      contracts.map((c) => {
        try {
          return { status: "success", result: read(c.address, c.functionName, c.args) };
        } catch (error) {
          return { status: "failure", error };
        }
      }),
    getLogs: async (p: { address: Address; args?: unknown; fromBlock: bigint; toBlock: bigint }) => w.logs(p),
    call: async (p: { account?: string; to: Address; data: Hex }) => w.call(p),
    verifyTypedData: async () => w.verified,
    request: async ({ method }: { method: string }) => (method === "eth_chainId" ? "0xaa36a7" : method === "eth_getCode" ? "0x" : (() => { throw new Error(`unexpected rpc ${method}`); })()),
  } as unknown as PublicClient;
}

/** A connector over the fake chain, with the SDK's resolution and routing replaced by `deps`. */
export function connector(w: World, deps: Partial<Deps> = {}, over: Partial<Config> = {}) {
  const client = fakeClient(w);
  return createConnector({ ...config, ...over }, { client, ccip: client, deps });
}

export function ctxFor(w: World, deps: Partial<Deps> = {}, over: Partial<Config> = {}) {
  const client = fakeClient(w);
  return createCtx({ ...config, ...over }, { client, ccip: client, deps });
}

/** The reads every tool starts with: the contracts RouteHook names. */
export function discovery(w: ReturnType<typeof world>, market = true) {
  w.at(HOOK, "ALIASES", ALIASES);
  w.at(HOOK, "USDC", USDC);
  w.at(HOOK, "RANKER", RANKER);
  w.at(HOOK, "SCORES", SCORES);
  w.at(HOOK, "PROVIDERS", PROVIDERS);
  w.at(HOOK, "MARKET", market ? MARKET : a(0));
  if (market) {
    w.at(MARKET, "HOOK", ELIGIBILITY);
    w.at(MARKET, "CURRENCY", USDC);
  }
}
