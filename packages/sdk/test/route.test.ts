// Unit tests for the buyer's routing parts; the end-to-end check runs on a Sepolia fork.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Address } from "viem";
import { AlarmFeed, providerAlarm, titleAlarm } from "../src/alarms.ts";
import { CircuitBreaker, seededPick } from "../src/route.ts";
import { ConsentCache, erc7930, logsOrPruned, verifyProvider } from "../src/verify.ts";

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
  const view = { refresh: async () => {}, open: () => [], covers: () => false, coversIntent: () => true, onInvalidate: () => {} };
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
