// The read tools: what each says for each state of the chain, and what each refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer } from "@ether8/sdk";
import { ALIASES, HOOK, MARKET, PROVIDERS, RANKER, SCORES, USDC, a, connector, discovery, world } from "./fake.ts";

const live = (over: Record<string, unknown> = {}): Answer => ({
  state: "live", name: "best.swap-eth-usd.ether8.eth", qualifier: "best", intent: "swap-eth-usd", family: "organic",
  holder: a(1), providers: [{ address: a(1), weight: 6_000 }, { address: a(2), weight: 4_000 }], rankingRule: "organic-v1",
  epoch: 50n, validUntil: 1_800_000_900n, blockNumber: 1_000n, readAt: 1_800_000_000n, ...over,
}) as Answer;

const run = async (c: ReturnType<typeof connector>, name: string, input: unknown) => (await c.call(name, input)).structuredContent as Record<string, any>;

test("search: a live answer with how the name was matched, and every other state as it is", async () => {
  const w = world();
  const seen: string[] = [];
  const states: Record<string, Answer> = {
    exact: live(),
    typo: live({ matched: { query: "best.swpethusd.ether8.eth", canonical: "best.swap-eth-usd.ether8.eth", intent: "swap-eth-usd" } }),
    nomatch: { state: "no_match", reason: "unknown_intent" },
    unresolved: { state: "unresolved", name: "best.lend-usdc.ether8.eth", reason: "no_search_match" },
    pending: { state: "pending", name: "featured.swap-eth-usd.ether8.eth" },
    refused: { state: "refused", name: "best.swap-eth-usd.ether8.eth", reason: "expired" },
  };
  const c = connector(w, { resolve: async (q, cfg) => (seen.push(`${q}|${cfg.search}`), states[q.replace(/\.ether8\.eth$/, "")] ?? { state: "no_match", reason: "untrusted_root" }) });

  const exact = await run(c, "search", { query: "exact" });
  assert.equal(exact.state, "live");
  assert.deepEqual(exact.match, { kind: "exact" });
  assert.equal(exact.answer.holder, a(1).replace(/^0x/, "0x"));
  assert.equal(exact.answer.epoch, "50");
  assert.equal(exact.answer.validUntil, "1800000900");
  assert.deepEqual(exact.answer.weights, [{ address: a(1), weight: 6000 }, { address: a(2), weight: 4000 }]);
  assert.deepEqual((await run(c, "search", { query: "typo" })).match, { kind: "gateway-corrected", typed: "best.swpethusd.ether8.eth", canonical: "best.swap-eth-usd.ether8.eth" });
  assert.deepEqual(await run(c, "search", { query: "nomatch" }), { status: "ok", query: "nomatch", state: "no_match", reason: "unknown_intent", canonical: null });
  assert.equal((await run(c, "search", { query: "unresolved" })).state, "unresolved");
  assert.equal((await run(c, "search", { query: "pending" })).state, "pending");
  assert.equal((await run(c, "search", { query: "refused" })).reason, "expired");
  assert.ok(seen.every((s) => s.endsWith("|true")), "the gateway is asked: search is on");
  // typed with or without the root, as on the site; another .eth name is passed on as typed and refused
  await run(c, "search", { query: "exact.ether8.eth" });
  await run(c, "search", { query: "vitalik.eth" });
  assert.deepEqual(seen.slice(0, 1).concat(seen.slice(-2)), ["exact.ether8.eth|true", "exact.ether8.eth|true", "vitalik.eth|true"]);
});

test("search: the input is bounded and a thrown read is an error with no URL in it", async () => {
  const w = world();
  const c = connector(w, { resolve: async () => { throw new Error("fetch failed for https://rpc.example/secret-key\nstack"); } });
  assert.equal((await run(c, "search", { query: "" })).code, "bad_input");
  assert.equal((await run(c, "search", { query: "x".repeat(256) })).code, "bad_input");
  assert.equal((await run(c, "search", { query: "ok", extra: 1 })).code, "bad_input", "unknown keys are refused");
  const failed = await run(c, "search", { query: "swap" });
  assert.equal(failed.code, "unavailable");
  assert.ok(!JSON.stringify(failed).includes("secret-key"), "the RPC URL never reaches the caller");
});

test("resolve: only names under the root, within bounds; a name without a resolver is refused", async () => {
  const w = world();
  const c = connector(w);
  for (const name of ["vitalik.eth", "evil.com", "x.ether8.eth.evil.com", "a.b.c.d.e.f.g.h.ether8.eth"]) {
    assert.equal((await run(c, "resolve", { name })).code, "outside_root", name);
  }
  assert.equal((await run(c, "resolve", { name: "x".repeat(300) })).code, "bad_input");
  assert.equal((await run(c, "resolve", { name: "best.swap-eth-usd.ether8.eth", text: Array(9).fill("status") })).code, "bad_input");
  assert.equal((await run(c, "resolve", { name: "best.swap-eth-usd.ether8.eth", text: ["has space"] })).code, "bad_input");
});

test("explain: not a name, a name nobody holds, an organic holder and a sponsored one", async () => {
  const w = world();
  discovery(w);
  w.at(SCORES, "scoreOf", ([p]: any) => (p === a(1) ? [8_000, true] : [6_000, true]));
  w.at(SCORES, "FLOOR", 5_000);
  w.at(RANKER, "SHARPNESS", 2n);
  const answers: Record<string, Answer> = {
    "best.swap-eth-usd.ether8.eth": live(),
    "best.lend-usdc.ether8.eth": { state: "pending", name: "best.lend-usdc.ether8.eth" },
    "featured.swap-eth-usd.ether8.eth": live({ name: "featured.swap-eth-usd.ether8.eth", qualifier: "featured", family: "sponsored", rankingRule: "sponsored-v1" }),
  };
  const c = connector(w, { resolve: async (q) => answers[q] });

  assert.equal((await run(c, "explain", { name: "vitalik.eth" })).code, "not_a_name");
  const none = await run(c, "explain", { name: "best.lend-usdc.ether8.eth" });
  assert.equal(none.state, "pending");

  const organic = await run(c, "explain", { name: "best.swap-eth-usd.ether8.eth" });
  assert.equal(organic.family, "organic");
  assert.equal(organic.probeEpoch, "49");
  assert.deepEqual(organic.providers, [
    { provider: a(1), weight: 6000, score: 8000, power: "64000000" },
    { provider: a(2), weight: 4000, score: 6000, power: "36000000" },
  ]);
  assert.match(organic.why, /largest weight/);

  w.at(MARKET, "sales", [a(0xb1), a(0xb2)]);
  w.at(MARKET, "awardedEpoch", 50n);
  w.at(a(0xb1), "isGraduated", true);
  const sponsored = await run(c, "explain", { name: "featured.swap-eth-usd.ether8.eth" });
  assert.equal(sponsored.family, "sponsored");
  assert.equal(sponsored.sold, true);
  assert.deepEqual(sponsored.sale, { auction: a(0xb1), units: a(0xb2), graduated: true, awardedEpoch: "50" });
});

test("quote: price, fee and rule from the hook, and a refusal while there is no snapshot", async () => {
  const w = world();
  discovery(w);
  w.at(HOOK, "routing", ([pool]: any) => (pool === "swap-eth-usd" ? [50n, 1, 10_000n, 1_000n, [a(1), a(2)], [6_000n, 0n], [], 0] : [0n, 0, 0n, 0n, [], [], [], 0]));
  w.at(HOOK, "ruleOf", { price: 10_000, fee: 1_000, deliveryWindow: 120, challengeWindow: 600, providerBond: 100_000n, maxRequestBytes: 1024, activeFrom: 1n });
  const c = connector(w);
  const q = await run(c, "quote", { intent: "swap-eth-usd" });
  assert.equal(q.priceUsdc, "0.01");
  assert.equal(q.feeUsdc, "0.001");
  assert.equal(q.totalUsdc, "0.011");
  assert.equal(q.rule.deliveryWindowSeconds, 120);
  assert.deepEqual(q.routedTo, [{ provider: a(1), weight: 6000 }], "a provider with weight 0 is not listed");
  assert.equal((await run(c, "quote", { intent: "lend-usdc" })).code, "no_snapshot");
  assert.equal((await run(c, "quote", { intent: "Swap ETH" })).code, "bad_input");
  assert.equal((await run(c, "quote", { intent: "swap-eth-usd", qualifier: "second" })).code, "bad_input");
});

test("list_intents: the dictionary always, and the live pools when the deployment block is known", async () => {
  const w = world();
  discovery(w);
  w.logs = () => [{ args: { name: "swap-eth-usd" } }, { args: { name: "featured.swap-eth-usd" } }, { args: { name: "swap-eth-usd" } }];
  w.at(HOOK, "routing", [50n, 1, 10_000n, 1_000n, [a(1), a(2)], [6_000n, 4_000n], [], 0]);
  const c = connector(w);
  const l = await run(c, "list_intents", {});
  assert.equal(l.root, "ether8.eth");
  assert.ok(l.dictionary.actions.swap);
  assert.deepEqual(l.live.map((p: any) => [p.intent, p.qualifier]), [["swap-eth-usd", "best"], ["swap-eth-usd", "featured"]]);

  const w2 = world();
  discovery(w2);
  const bare = await run(connector(w2, {}, { fromBlock: undefined }), "list_intents", {});
  assert.deepEqual(bare.live, []);
  assert.match(bare.note, /ETHER8_FROM_BLOCK/);
});
