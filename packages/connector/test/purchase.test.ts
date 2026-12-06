// prepare_purchase and assemble_purchase: every refusal, and the transaction that comes out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ResolveCache } from "@ether8/sdk/cache";
import { route as sdkRoute } from "@ether8/sdk/route";
import type { Routed } from "@ether8/sdk/route";
import type { VerifyContext } from "@ether8/sdk/verify";
import { routerAbi } from "@ether8/sdk/buy";
import { type Hex, decodeAbiParameters, decodeFunctionData, getAddress, keccak256, stringToHex } from "viem";
import type { Deps } from "../src/ctx.ts";
import { ALIASES, HOOK, ROUTER, USDC, a, connector, discovery, world } from "./fake.ts";

const TICKET = a(0xf00);
const ROOT: Hex = `0x${"ab".repeat(32)}`;
const BUYER = a(0xbbb);
const SIGNATURE: Hex = `0x${"cd".repeat(65)}`;
const REQUEST = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_swap","arguments":{"amountInWei":"1000"}}}';

function chain(over: { epoch?: bigint; price?: bigint } = {}) {
  const w = world();
  discovery(w);
  w.at(HOOK, "routing", () => [over.epoch ?? 50n, 1, w.price ?? 10_000n, 1_000n, [a(1), a(2)], [6_000n, 4_000n], [], 0]);
  w.at(HOOK, "poolKey", { currency0: USDC, currency1: TICKET, fee: 0x800000, tickSpacing: 1, hooks: HOOK });
  w.at(ALIASES, "ROOT_NODE", ROOT);
  w.at(HOOK, "ruleOf", { price: 10_000, fee: 1_000, deliveryWindow: 120, challengeWindow: 600, providerBond: 100_000n, maxRequestBytes: 1024, activeFrom: 1n });
  w.at(HOOK, "nonceBitmap", 0n);
  return w;
}

const okRoute = (over: Partial<Extract<Routed<unknown>, { ok: true }>> = {}): Deps["route"] => (async (p: { qualifier?: string; intent: string; call: (t: any, s: AbortSignal) => Promise<unknown> }) => {
  const target = { provider: a(1), name: "alpha.providers.ether8.eth", endpoint: "https://alpha.example/agents/alpha/mcp" };
  return { ok: true, provider: a(1), name: target.name, title: `${p.qualifier ?? "best"}.${p.intent}.ether8.eth`, result: await p.call(target, new AbortController().signal), attempts: [], ...over };
}) as never;
const verifyOk = (() => ({}) as VerifyContext) as Deps["verifyContext"];
const input = { intent: "swap-eth-usd", request: REQUEST, buyer: BUYER, maxEthWei: "1000000000000000" };
const run = async (c: ReturnType<typeof connector>, name: string, args: unknown) => (await c.call(name, args)).structuredContent as Record<string, any>;

test("prepare_purchase: nothing is prepared without the watcher, for a bad cap, with no snapshot or a request that is too long", async () => {
  const noWatcher = connector(chain(), { route: okRoute(), verifyContext: () => null });
  assert.equal((await run(noWatcher, "prepare_purchase", input)).code, "watcher_not_configured");

  const c = connector(chain(), { route: okRoute(), verifyContext: verifyOk });
  assert.equal((await run(c, "prepare_purchase", { ...input, maxEthWei: "0" })).code, "bad_max_eth");
  assert.equal((await run(c, "prepare_purchase", { ...input, maxEthWei: "1000000000000000001" })).code, "bad_max_eth");
  assert.equal((await run(c, "prepare_purchase", { ...input, buyer: "0x123" })).code, "bad_input");
  assert.equal((await run(c, "prepare_purchase", { ...input, request: "" })).code, "bad_input");
  assert.equal((await run(c, "prepare_purchase", { ...input, request: "x".repeat(1025) })).code, "bad_input");
  assert.equal((await run(c, "prepare_purchase", { ...input, qualifier: "second" })).code, "bad_input");

  const none = connector(chain({ epoch: 0n }), { route: okRoute(), verifyContext: verifyOk });
  assert.equal((await run(none, "prepare_purchase", input)).code, "no_snapshot");

  // 400 characters of 3 bytes each pass the schema's character bound but not the rule's byte bound
  const w = chain();
  w.at(HOOK, "ruleOf", { price: 10_000, fee: 1_000, deliveryWindow: 120, challengeWindow: 600, providerBond: 100_000n, maxRequestBytes: 1000, activeFrom: 1n });
  const long = await run(connector(w, { route: okRoute(), verifyContext: verifyOk }), "prepare_purchase", { ...input, request: "€".repeat(400) });
  assert.equal(long.code, "request_too_long");
  assert.match(long.reason, /1200 bytes/);
});

/** The SDK's own routing, with the answer and the watcher made up: its refusals are the connector's. */
function realRoute(answer: unknown, alarms: Partial<Record<"refresh" | "open" | "covers" | "coversIntent", unknown>> = {}) {
  const view = { refresh: async () => {}, open: () => [], covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {}, ...alarms };
  const verify = { client: {} as never, universalResolver: a(1), rootName: "ether8.eth", identityRegistry: a(2), directory: { labelOf: async () => null, agentIdOf: async () => null }, alarms: view, consents: undefined as never, now: async () => 0n } as unknown as VerifyContext;
  const deps: Partial<Deps> = {
    verifyContext: () => verify,
    route: ((p: Parameters<typeof sdkRoute>[0]) => sdkRoute({ ...p, cache: new ResolveCache(p.resolver, { read: async () => answer as never, clock: () => 0 }) })) as never,
  };
  return deps;
}
const liveAnswer = { state: "live", name: "best.swap-eth-usd.ether8.eth", qualifier: "best", intent: "swap-eth-usd", family: "organic", holder: a(1), providers: [{ address: a(1), weight: 6000 }], rankingRule: "organic-v1", epoch: 50n, validUntil: 10_000n, blockNumber: 1n, readAt: 0n };

test("prepare_purchase refuses what the buyer SDK refuses: no watcher coverage, an alarm, a dead watcher, an answer that is not live, and providers that fail", async () => {
  const cases: [string, any, any, string][] = [
    ["the tree is not watched", liveAnswer, { coversIntent: () => false }, "not_watched"],
    ["an alarm is open on the title", liveAnswer, { open: () => [{ id: "a1", role: "title-registry", intent: "swap-eth-usd", reason: "unexpected write", blocking: true }] }, "title_alarm"],
    ["the watcher cannot be read", liveAnswer, { refresh: async () => { throw new Error("watcher is behind"); } }, "watcher_unusable"],
    ["the answer is expired", { state: "refused", name: "best.swap-eth-usd.ether8.eth", reason: "expired" }, {}, "no_answer"],
    ["the name is pending", { state: "pending", name: "best.swap-eth-usd.ether8.eth" }, {}, "no_answer"],
    ["no provider passes its checks", liveAnswer, {}, "no_candidate"],
  ];
  for (const [what, answer, alarms, code] of cases) {
    const r = await run(connector(chain(), realRoute(answer, alarms)), "prepare_purchase", input);
    assert.equal(r.status, "refused", what);
    assert.equal(r.code, code, what);
  }
  const refused = await run(connector(chain(), realRoute({ state: "refused", name: "x", reason: "expired" })), "prepare_purchase", input);
  assert.match(refused.reason, /expired/);
});

test("prepare_purchase refuses when a provider the hook can route to fails its checks", async () => {
  const failing: Deps["route"] = (async (p: { call: (t: any, s: AbortSignal) => Promise<unknown> }) => ({
    ok: true, provider: a(1), name: "alpha", title: "best.swap-eth-usd.ether8.eth", result: await p.call({ provider: a(1) }, new AbortController().signal),
    attempts: [{ provider: a(2), outcome: "refused", check: "accounts", reason: "consent of 0x3 fails: expired" }, { provider: a(9), outcome: "refused", check: "name", reason: "not in the snapshot" }, { provider: a(1), outcome: "ok" }],
  })) as never;
  const r = await run(connector(chain(), { route: failing, verifyContext: verifyOk }), "prepare_purchase", input);
  assert.equal(r.code, "provider_failed_check");
  assert.deepEqual(r.providers, [{ provider: a(2), outcome: "refused", check: "accounts", reason: "consent of 0x3 fails: expired" }], "only a provider the hook can route to counts");
});

test("prepare_purchase: the order to sign, what it costs and the steps; nothing is signed", async () => {
  const w = chain();
  let called: any;
  const route: Deps["route"] = (async (p: any) => ((called = p), okRoute()(p))) as never;
  const c = connector(w, { route, verifyContext: verifyOk });
  const r = await run(c, "prepare_purchase", { ...input, qualifier: "featured", validForSeconds: 600 });

  assert.equal(r.status, "ok");
  assert.equal(called.qualifier, "featured");
  assert.equal(called.intent, "swap-eth-usd");
  assert.equal(r.cost.totalUsdc, "0.011000");
  assert.equal(r.cost.maxEth, "0.001");
  assert.equal(r.order.buyer, getAddress(BUYER), "the buyer, checksummed");
  assert.equal(r.order.requestHash, keccak256(stringToHex(REQUEST)));
  assert.equal(r.order.maxPrice, "10000");
  assert.equal(r.order.deadline, String(w.timestamp + 600n), "valid for the time asked");
  assert.equal(r.typedData.primaryType, "Order");
  assert.equal(r.typedData.domain.verifyingContract, HOOK);
  assert.equal(r.typedData.domain.chainId, "11155111");
  assert.deepEqual(r.typedData.types.Order.map((f: any) => f.name), ["buyer", "intentNode", "maxPrice", "requestHash", "deadline", "nonce"]);
  assert.ok(r.typedData.types.EIP712Domain, "in the shape a wallet's eth_signTypedData_v4 takes");
  assert.deepEqual(r.typedData.message, r.order);
  assert.equal(r.steps.length, 5);
  assert.match(r.note, /nothing was signed or sent/);
});

test("assemble_purchase: every way an order can no longer be sent, and the transaction when it can", async () => {
  const w = chain();
  const c = connector(w, { route: okRoute(), verifyContext: verifyOk });
  const prepared = await run(c, "prepare_purchase", input);
  const base = { intent: "swap-eth-usd", request: REQUEST, maxEthWei: input.maxEthWei, order: prepared.order, signature: SIGNATURE };

  assert.equal((await run(c, "assemble_purchase", { ...base, maxEthWei: "0" })).code, "bad_max_eth");
  assert.equal((await run(c, "assemble_purchase", { ...base, signature: "0x12" })).code, "bad_input");
  assert.equal((await run(c, "assemble_purchase", { ...base, qualifier: "featured" })).code, "wrong_title");
  assert.equal((await run(c, "assemble_purchase", { ...base, request: `${REQUEST} ` })).code, "request_mismatch");
  assert.equal((await run(c, "assemble_purchase", { ...base, order: { ...prepared.order, deadline: String(w.timestamp) } })).code, "order_expired");
  w.price = 10_001n;
  assert.equal((await run(c, "assemble_purchase", base)).code, "price_rose");
  w.price = undefined;
  w.verified = false;
  assert.equal((await run(c, "assemble_purchase", base)).code, "bad_signature");
  w.verified = true;
  w.at(HOOK, "nonceBitmap", 1n << (BigInt(prepared.order.nonce) & 0xffn));
  assert.equal((await run(c, "assemble_purchase", base)).code, "nonce_used");
  w.at(HOOK, "nonceBitmap", 0n);

  const ok = await run(c, "assemble_purchase", base);
  assert.equal(ok.status, "ok");
  assert.equal(ok.transaction.to, ROUTER);
  assert.equal(ok.transaction.value, input.maxEthWei);
  assert.equal(ok.transaction.chainId, 11155111);
  const { functionName, args } = decodeFunctionData({ abi: routerAbi, data: ok.transaction.data });
  assert.equal(functionName, "execute");
  assert.equal(args![0], "0x1004");
  assert.equal(args![2], BigInt(prepared.order.deadline));
  // the buyer's signature travels inside the second swap's hookData
  const [actions, params] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], (args![1] as Hex[])[0]);
  assert.equal(actions, "0x08080c0f");
  assert.ok(params[1].toLowerCase().includes(SIGNATURE.slice(2).toLowerCase()), "the signature is in the swap that buys the ticket");
});
