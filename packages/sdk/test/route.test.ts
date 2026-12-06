// Unit tests for the buyer's routing parts; the end-to-end check runs on a Sepolia fork.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Address } from "viem";
import { AlarmFeed, providerAlarm, titleAlarm } from "../src/alarms.ts";
import { ResolveCache } from "../src/cache.ts";
import { CircuitBreaker, route, seededPick } from "../src/route.ts";
import { ConsentCache, chainDirectory, erc7930, logsOrPruned, verifyProvider } from "../src/verify.ts";

const P = "0x00000000000000000000000000000000000000aa" as Address;

test("the breaker opens after n failures in the window, then lets one trial through", () => {
  let now = 0;
  const b = new CircuitBreaker({ failures: 2, windowMs: 1_000, cooldownMs: 500, now: () => now });
  b.failure(P);
  now = 2_000; // the first failure left the window
  b.failure(P);
  assert.equal(b.status(P), "closed");
  b.failure(P);
  assert.equal(b.status(P), "open");
  assert.equal(b.allow(P), false);
  now += 500;
  assert.equal(b.status(P), "half-open");
  assert.equal(b.allow(P), true);
  assert.equal(b.allow(P), false, "one trial at a time");
  b.failure(P);
  assert.equal(b.status(P), "open", "a failed trial opens it again");
  now += 500;
  assert.equal(b.allow(P), true);
  b.success(P);
  assert.equal(b.status(P), "closed");
});

test("the seeded pick is deterministic and follows the weights", () => {
  const c = [
    { id: "a", weight: 7_000 },
    { id: "b", weight: 3_000 },
    { id: "z", weight: 0 },
  ];
  const picks = new Map<string, number>();
  for (let i = 0; i < 2_000; i++) {
    const id = seededPick(c, `0x${i.toString(16).padStart(4, "0")}`)!.id;
    picks.set(id, (picks.get(id) ?? 0) + 1);
  }
  assert.equal(picks.get("z"), undefined, "weight 0 is never picked");
  assert.ok(Math.abs(picks.get("a")! / 2_000 - 0.7) < 0.05);
  assert.equal(seededPick(c, "0x01"), seededPick(c, "0x01"));
  assert.equal(seededPick([{ weight: 0 }], "0x01"), undefined);
});

test("ERC-7930 addresses are spelt as the live ENSIP-25 key spells them", () => {
  assert.equal(
    erc7930(11155111, "0x8004A818BFB912233c491871b3d84c89A494BD9e"),
    "0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e",
  );
  assert.equal(erc7930(1, P), `0x00010000010114${P.slice(2)}`);
});

test("cached consents expire and are dropped per provider", () => {
  const cache = new ConsentCache();
  cache.set("k1", P, 100n, { verified: true, reason: null });
  cache.set("k2", "0x00000000000000000000000000000000000000bb", 100n, { verified: true, reason: null });
  assert.ok(cache.get("k1", 99n));
  assert.equal(cache.get("k1", 100n), undefined);
  cache.invalidate("0x00000000000000000000000000000000000000AA");
  assert.equal(cache.get("k1", 0n), undefined);
  assert.ok(cache.get("k2", 0n));
});

const alarm = (seq: number, role: string, extra: object = {}) => ({
  kind: "unexpected_write",
  seq,
  id: `a${seq}`,
  block: 1,
  address: "0x00000000000000000000000000000000000000cc",
  slot: null,
  tx: `0x${seq}`,
  reason: "r",
  blocking: true,
  role,
  ...extra,
});

const status = (over: object = {}) => ({ instanceId: "i1", resumedFrom: 90, lastProcessedBlock: 100, lastProcessedAt: 0, ...over });

/** A feed server whose answer the test sets; `since` filters the events. */
async function feedServer() {
  const state = { events: [] as object[], next: 0, status: status() as object, coverage: { providers: [{ address: P, label: "alpha", resolver: P }], intents: ["swap-eth-usd"] } };
  const server = createServer((request, response) => {
    const since = Number(new URL(request.url!, "http://x").searchParams.get("since"));
    response.end(JSON.stringify({ ...state, events: state.events.filter((e) => (e as { seq: number }).seq > since) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { state, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("the feed folds alarms, acks and invalidations, and scopes alarms to titles and providers", async () => {
  const { state, server, url } = await feedServer();
  state.events = [
    alarm(1, "provider-resolver", { provider: P }),
    alarm(2, "title-registry", { intent: "swap-eth-usd" }),
    { kind: "consent_invalidated", seq: 3, id: "c3", provider: P, blocking: false },
    { kind: "ack", seq: 4, id: "ack:4", ids: ["a2"] },
    alarm(5, "provider-registry"),
  ];
  state.next = 5;
  const feed = new AlarmFeed(url, { head: async () => 101n });
  const invalidated: Address[] = [];
  feed.onInvalidate((p) => invalidated.push(p));
  try {
    await feed.refresh();
    await feed.refresh();
  } finally {
    server.close();
  }
  assert.deepEqual(invalidated, [P], "each event is read once");
  const open = feed.open();
  assert.deepEqual(open.map((a) => a.id), ["a1", "a5"]);
  assert.equal(providerAlarm(open, P)?.id, "a1");
  assert.equal(titleAlarm(open, "swap-eth-usd")?.id, "a5", "a provider registry alarm stops every title");
  assert.equal(titleAlarm([alarm(2, "title-registry", { intent: "lend-usdc" }) as never], "swap-eth-usd"), undefined);
  assert.equal(titleAlarm([alarm(6, "eth-anchor") as never], "swap-eth-usd")?.id, "a6", "the root entry stops every title");
  assert.ok(feed.covers(P) && feed.coversIntent("swap-eth-usd"));
  assert.ok(!feed.covers("0x00000000000000000000000000000000000000bb") && !feed.coversIntent("lend-usdc"));
  await assert.rejects(new AlarmFeed("http://127.0.0.1:1", { head: async () => 0n }).refresh());
});

test("a silent, lagging, rewound or not caught-up watcher is refused", async () => {
  const { state, server, url } = await feedServer();
  let head = 100n;
  const feed = new AlarmFeed(url, { head: async () => head, maxLag: 5 });
  try {
    state.status = status({ resumedFrom: null, lastProcessedBlock: null });
    await assert.rejects(feed.refresh(), /processed no block/);
    state.status = status();
    await feed.refresh();
    head = 106n;
    await assert.rejects(feed.refresh(), /6 blocks behind/);
    head = 105n;
    await feed.refresh();

    state.next = 3;
    state.events = [alarm(1, "provider-registry"), alarm(2, "title-resolver"), alarm(3, "alias-manager")];
    await feed.refresh();
    state.next = 1; // a new log
    await assert.rejects(feed.refresh(), /went back/);
    state.next = 3;

    // a restart that skipped blocks, or has not yet reached where the last instance was
    state.status = status({ instanceId: "i2", resumedFrom: 102, lastProcessedBlock: 104 });
    await assert.rejects(feed.refresh(), /new watcher instance/);
    head = 103n;
    state.status = status({ instanceId: "i2", resumedFrom: 101, lastProcessedBlock: 99 });
    await assert.rejects(feed.refresh(), /new watcher instance/);
    state.status = status({ instanceId: "i2", resumedFrom: 101, lastProcessedBlock: 104 });
    await feed.refresh();
  } finally {
    server.close();
  }
});

test("a provider the watcher does not cover is refused before any chain read", async () => {
  const view = { refresh: async () => {}, open: () => [], covers: () => false, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} };
  const chainless = new Proxy({}, { get: () => () => assert.fail("no chain read expected") });
  const v = await verifyProvider(
    {
      client: chainless as never,
      universalResolver: P,
      rootName: "ether8.eth",
      identityRegistry: P,
      directory: { labelOf: async () => "alpha", agentIdOf: async () => 1n },
      alarms: view,
      consents: new ConsentCache(),
      now: async () => 0n,
    },
    { validUntil: 1n },
    P,
  );
  assert.equal(!v.ok && v.check, "tree_integrity");
});

test("a failed log lookup is retried and never read as an empty range, unless the node pruned it", async () => {
  let calls = 0;
  const flaky = () => (++calls < 3 ? Promise.reject(new Error("rate limited")) : Promise.resolve([1]));
  assert.deepEqual(await logsOrPruned(flaky), [1]);
  assert.equal(calls, 3);
  await assert.rejects(logsOrPruned(() => Promise.reject(new Error("down")), 2), /down/);
  const pruned = Object.assign(new Error("RPC Request failed."), { details: "pruned history unavailable" });
  assert.deepEqual(await logsOrPruned(() => Promise.reject(pruned)), []);
});

test("the feed tells a listener of each blocking alarm as it is read, even one acked in the same read", async () => {
  const { state, server, url } = await feedServer();
  state.events = [
    alarm(1, "title-registry", { intent: "swap-eth-usd" }),
    { kind: "ack", seq: 2, id: "ack:2", ids: ["a1"] },
    { ...alarm(3, "provider-registry"), blocking: false },
    alarm(4, "search-resolver"),
  ];
  state.next = 4;
  const feed = new AlarmFeed(url, { head: async () => 101n });
  const raised: string[] = [];
  feed.onRaised((a) => raised.push(a.id));
  try {
    await feed.refresh();
    await feed.refresh();
  } finally {
    server.close();
  }
  assert.deepEqual(raised, ["a1", "a4"], "each once, blocking ones only");
  assert.deepEqual(feed.open().map((a) => a.id), ["a4"]);
});

test("a route checks its providers together, reads chain time once, and reports them in rank order", async () => {
  const Q = "0x00000000000000000000000000000000000000cc" as Address;
  const labels = new Map<Address, string | null>([[P, null], [Q, null]]);
  const started: Address[] = [];
  const releases: (() => void)[] = [];
  let nowReads = 0;
  const alarms = { refresh: async () => {}, open: () => [], covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} };
  const verify = {
    client: new Proxy({}, { get: () => () => assert.fail("no chain read expected") }) as never,
    universalResolver: P,
    rootName: "ether8.eth",
    identityRegistry: P,
    // a check is held at its first step until the test lets it go, so the two overlap or they do not
    directory: {
      labelOf: (provider: Address) => {
        started.push(provider);
        return new Promise<string | null>((done) => releases.push(() => done(labels.get(provider) ?? null)));
      },
      agentIdOf: async () => 1n,
    },
    alarms,
    consents: new ConsentCache(),
    now: async () => (nowReads++, 0n),
  };
  const config = { rpcUrl: "http://unused", universalResolver: P };
  const answer = {
    state: "live" as const, name: "best.swap-eth-usd.ether8.eth", qualifier: "best", intent: "swap-eth-usd", family: "organic" as const,
    holder: P, providers: [{ address: Q, weight: 6_000 }, { address: P, weight: 4_000 }], rankingRule: "r", epoch: 1n, validUntil: 1_000n, blockNumber: 1n, readAt: 0n,
  };
  const cache = new ResolveCache(config, { read: async () => answer, clock: () => 0 });
  const routed = route({ intent: "swap-eth-usd", resolver: config, cache, verify, breaker: new CircuitBreaker(), call: async (t) => t });
  while (started.length < 2) await new Promise((done) => setImmediate(done));
  assert.deepEqual(started, [Q, P], "the second check began before the first ended");
  releases.reverse().forEach((release) => release()); // the lower-ranked one ends first
  const result = await routed;
  assert.equal(result.ok, false);
  assert.deepEqual(result.attempts.map((a) => a.provider), [Q, P], "attempts follow the ranking, not the order of completion");
  assert.equal(nowReads, 1, "one chain time for the route");
});

test("a cached answer the chain's time finds expired is dropped, and the route reads once more instead of failing", async () => {
  const alarms = { refresh: async () => {}, open: () => [], covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} };
  let chainTime = 0n;
  let reads = 0;
  const verify = {
    client: new Proxy({}, { get: () => () => assert.fail("no chain read expected") }) as never,
    universalResolver: P,
    rootName: "ether8.eth",
    identityRegistry: P,
    directory: { labelOf: async () => null, agentIdOf: async () => 1n },
    alarms,
    consents: new ConsentCache(),
    now: async () => chainTime,
  };
  const config = { rpcUrl: "http://unused", universalResolver: P };
  const answer = (validUntil: bigint) => ({
    state: "live" as const, name: "best.swap-eth-usd.ether8.eth", qualifier: "best", intent: "swap-eth-usd", family: "organic" as const,
    holder: P, providers: [{ address: P, weight: 10_000 }], rankingRule: "r", epoch: 1n, validUntil, blockNumber: 1n, readAt: 0n,
  });
  // the first read is valid until 1000; once the chain is there, the next one, valid until 5000
  const cache = new ResolveCache(config, { read: async () => answer(reads++ === 0 ? 1_000n : 5_000n), clock: () => 0 });
  const go = () => route({ intent: "swap-eth-usd", resolver: config, cache, verify, breaker: new CircuitBreaker(), call: async (t) => t });
  const check = (r: Awaited<ReturnType<typeof go>>) => (r.attempts[0].outcome === "refused" ? r.attempts[0].check : r.attempts[0].outcome);

  chainTime = 10n;
  assert.equal(check(await go()), "name", "the provider has no name here: the check after validity");
  assert.equal(check(await go()), "name");
  assert.equal(reads, 1, "kept while the chain says it is valid");

  chainTime = 1_000n; // validUntil, by the block's time, though the cache's own clock never moved
  const third = await go();
  assert.equal(check(third), "name", "refused for the provider's name, not for an expired answer: it was read again");
  assert.equal(third.attempts.length, 1, "and only the second pass is reported");
  assert.equal(reads, 2);
  await go();
  assert.equal(reads, 2, "the fresh answer is kept");

  // an answer that is expired when freshly read is refused, once, and not read in a loop
  reads = 0;
  const stale = new ResolveCache(config, { read: async () => (reads++, answer(500n)), clock: () => 0 });
  chainTime = 1_000n;
  const refused = await route({ intent: "swap-eth-usd", resolver: config, cache: stale, verify, breaker: new CircuitBreaker(), call: async (t) => t });
  assert.equal(check(refused), "valid_until");
  assert.equal(reads, 1, "nothing was cached to be doubted: one read, one refusal");
});

test("the directory's name load that failed is tried again by the next call, and shared while it runs", async () => {
  let blockReads = 0;
  const client = {
    getBlockNumber: async () => {
      if (blockReads++ === 0) throw new Error("rpc down");
      return 10n;
    },
    getLogs: async () => [],
    getEnsAddress: async () => P,
  };
  const directory = chainDirectory(client as never, { providerBook: P, identityRegistry: P, universalResolver: P, rootName: "ether8.eth", fromBlock: 1n, labels: ["alpha"] });
  // two callers at once share the one failing load
  const both = await Promise.allSettled([directory.labelOf(P), directory.labelOf(P)]);
  assert.deepEqual(both.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(blockReads, 1);
  assert.equal(await directory.labelOf(P), "alpha", "the next call loads again");
  assert.equal(await directory.labelOf(P), "alpha");
  assert.equal(blockReads, 2, "and keeps what it loaded");
});
