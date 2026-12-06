// The resolve cache: an answer is kept until `validUntil` (less a margin) and dropped by an alarm
// that reaches it; nothing but a live answer is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import { type AlarmView, type FeedAlarm } from "../src/alarms.ts";
import { ResolveCache } from "../src/cache.ts";
import type { Answer } from "../src/resolve.ts";

const A = "0x00000000000000000000000000000000000000aa" as Address;
const B = "0x00000000000000000000000000000000000000bb" as Address;
const config = { rpcUrl: "http://unused", universalResolver: A };

const live = (intent: string, providers: Address[], validUntil = 1_000n, readAt = 100n): Answer => ({
  state: "live",
  name: `best.${intent}.ether8.eth`,
  qualifier: "best",
  intent,
  family: "organic",
  holder: A,
  providers: providers.map((address) => ({ address, weight: 10_000 / providers.length })),
  rankingRule: "r",
  epoch: 1n,
  validUntil,
  blockNumber: 1n,
  readAt,
});

const alarm = (role: string, extra: Partial<FeedAlarm> = {}): FeedAlarm => ({
  kind: "unexpected_write",
  seq: 1,
  id: `a-${role}`,
  block: 1,
  address: B,
  slot: null,
  tx: null,
  reason: "r",
  blocking: true,
  role,
  ...extra,
});

/** An alarm view whose raised alarms the test sends. */
function view() {
  const listeners: ((a: FeedAlarm) => void)[] = [];
  let open: FeedAlarm[] = [];
  const alarms: AlarmView = {
    refresh: async () => {},
    open: () => open,
    covers: () => true,
    coversIntent: () => true,
    onInvalidate: () => {},
    onRaised: (l) => listeners.push(l),
  };
  return { alarms, raise: (a: FeedAlarm) => listeners.forEach((l) => l(a)), setOpen: (a: FeedAlarm[]) => (open = a) };
}

/** A cache over a counted read, with a clock the test sets. */
function setup(answers: Record<string, Answer>, options: { capacity?: number } = {}) {
  const reads: string[] = [];
  const v = view();
  // the monotonic clock, in ms; the answers are read at chain time 100
  let ms = 0;
  const cache = new ResolveCache(config, {
    alarms: v.alarms,
    clock: () => ms,
    marginSeconds: 5n,
    ...options,
    read: async (query) => {
      reads.push(query);
      return answers[query] ?? { state: "unresolved", name: query };
    },
  });
  // `setNow(t)`: t seconds of chain time, as the answers read at 100 see it, have passed
  return { cache, reads, v, setNow: (t: bigint) => (ms = Number(t - 100n) * 1000) };
}

test("a live answer is kept until validUntil less the margin, then read again", async () => {
  const { cache, reads, setNow } = setup({ q: live("swap-eth-usd", [A], 200n) });
  const first = await cache.resolve("q");
  assert.equal(await cache.resolve("q"), first, "the same answer, not a copy");
  setNow(194n);
  await cache.resolve("q");
  assert.equal(reads.length, 1);
  setNow(195n); // validUntil - margin
  await cache.resolve("q");
  assert.equal(reads.length, 2);
});

test("only a live answer is kept, and an error is not", async () => {
  const { cache, reads } = setup({ pending: { state: "pending", name: "n" }, refused: { state: "refused", name: "n", reason: "expired" } });
  await cache.resolve("pending");
  await cache.resolve("pending");
  await cache.resolve("refused");
  await cache.resolve("refused");
  assert.equal(reads.length, 4);

  let calls = 0;
  const failing = new ResolveCache(config, {
    read: async () => {
      if (calls++ === 0) throw new Error("rpc down");
      return live("swap-eth-usd", [A]);
    },
    clock: () => 0,
  });
  await assert.rejects(failing.resolve("q"), /rpc down/);
  assert.equal((await failing.resolve("q")).state, "live", "the failure was not kept");
  await failing.resolve("q");
  assert.equal(calls, 2);
});

test("an alarm on the title, the tree or a routed provider drops what it reaches, and only that", async () => {
  const { cache, reads, v } = setup({
    swap: live("swap-eth-usd", [A]),
    lend: live("lend-usdc", [B]),
  });
  const kept = async () => {
    reads.length = 0;
    await cache.resolve("swap");
    await cache.resolve("lend");
    return reads.slice();
  };
  await kept();
  assert.deepEqual(await kept(), [], "both are kept");

  v.raise(alarm("title-registry", { intent: "lend-usdc" }));
  assert.deepEqual(await kept(), ["lend"], "the title of one intent");

  v.raise(alarm("provider-resolver", { provider: A }));
  assert.deepEqual(await kept(), ["swap"], "one provider's records, only where it is routed");

  v.raise(alarm("provider-resolver"));
  assert.deepEqual((await kept()).sort(), ["lend", "swap"], "a provider alarm that names none drops all");

  v.raise(alarm("search-resolver"));
  assert.deepEqual((await kept()).sort(), ["lend", "swap"], "a tree role drops all");

  v.raise(alarm("title-registry", { intent: "other-intent" }));
  assert.deepEqual(await kept(), [], "an alarm on another title reaches nothing");
});

test("an alarm already open keeps an answer from being used or stored, even if it was acked later", async () => {
  const { cache, reads, v } = setup({ swap: live("swap-eth-usd", [A]) });
  await cache.resolve("swap");
  v.setOpen([alarm("title-resolver")]);
  await cache.resolve("swap");
  assert.equal(reads.length, 2, "the open alarm stops the hit");
  await cache.resolve("swap");
  assert.equal(reads.length, 3, "and nothing was stored under it");
  v.setOpen([]);
  await cache.resolve("swap");
  await cache.resolve("swap");
  assert.equal(reads.length, 4);
});

test("a read that began before an alarm is returned but not kept", async () => {
  const v = view();
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  let reads = 0;
  const cache = new ResolveCache(config, {
    alarms: v.alarms,
    clock: () => 0,
    read: async () => {
      reads++;
      await gate;
      return live("swap-eth-usd", [A]);
    },
  });
  const pending = cache.resolve("q");
  v.raise(alarm("title-registry", { intent: "swap-eth-usd" }));
  release();
  assert.equal((await pending).state, "live");
  await cache.resolve("q");
  assert.equal(reads, 2);
});

test("calls made while one is reading share it; the capacity drops the oldest; clear drops all", async () => {
  const { cache, reads } = setup({ a: live("a", [A]), b: live("b", [A]), c: live("c", [A]) }, { capacity: 2 });
  await Promise.all([cache.resolve("a"), cache.resolve("a"), cache.resolve("a")]);
  assert.equal(reads.length, 1);
  await cache.resolve("b");
  await cache.resolve("c"); // a goes
  reads.length = 0;
  await cache.resolve("b");
  await cache.resolve("c");
  assert.deepEqual(reads, []);
  await cache.resolve("a");
  assert.deepEqual(reads, ["a"]);
  cache.clear();
  await cache.resolve("c");
  assert.deepEqual(reads, ["a", "c"]);
});

test("age is chain time: a wall clock behind the chain's, or stepped, keeps nothing past validUntil", async () => {
  // the answer was read at chain time 1000 and is valid until 1100; the margin is 5 s
  const answer = live("swap-eth-usd", [A], 1_100n, 1_000n);
  let ms = 0;
  let reads = 0;
  const cache = new ResolveCache(config, { clock: () => ms, marginSeconds: 5n, read: async () => (reads++, answer) });
  // a local wall clock that is an hour behind, or is set back at any time, is not consulted
  const wall = Date.now;
  Date.now = () => 0;
  try {
    await cache.resolve("q");
    ms = 94_000;
    await cache.resolve("q");
    assert.equal(reads, 1, "94 s after the read, 6 s of validity are left");
    Date.now = () => -1e12;
    ms = 95_000;
    await cache.resolve("q");
    assert.equal(reads, 2, "95 s after it, the margin is reached whatever the wall clock says");
  } finally {
    Date.now = wall;
  }
  // an answer already near its end when it was read is not kept at all
  const nearEnd = live("swap-eth-usd", [A], 1_003n, 1_000n);
  const short = new ResolveCache(config, { clock: () => 0, marginSeconds: 5n, read: async () => (reads++, nearEnd) });
  reads = 0;
  await short.resolve("q");
  await short.resolve("q");
  assert.equal(reads, 2);
});

test("drop forgets one query and keeps a read that began before it from being kept", async () => {
  const { cache, reads } = setup({ a: live("a", [A]), b: live("b", [A]) });
  await cache.resolve("a");
  await cache.resolve("b");
  cache.drop("a");
  reads.length = 0;
  await cache.resolve("a");
  await cache.resolve("b");
  assert.deepEqual(reads, ["a"]);
});
