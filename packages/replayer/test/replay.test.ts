// The selection rule against the Lean model's traces, and replays of hand-worked histories.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type Address, type Hex, concatHex, keccak256, toHex } from "viem";
import { type Event, normalise, pick, proof, replay, step } from "../src/replay.ts";

const TRACES = new URL("../../../lean/vectors/swrr.traces.json", import.meta.url);

// `cd lean && lake exe vectors` writes them
test("pick and step agree with the Lean traces", { skip: !existsSync(TRACES) }, () => {
  let compared = 0;
  for (const trace of JSON.parse(readFileSync(TRACES, "utf8")).traces) {
    // M5 orders constrain nobody, so traces with exclusions have nothing to say here
    if (trace.orders.some((o: any) => o.excluded.length > 0)) continue;
    let credits: bigint[] = trace.weights.map(() => 0n);
    for (const order of trace.orders) {
      const weights = trace.weights.map((w: number, i: number) => (order.removed.includes(i) ? 0n : BigInt(w)));
      const winner = pick(weights, credits);
      assert.equal(winner, order.winner, trace.id);
      if (winner !== null) credits = step(weights, credits, winner);
      assert.deepEqual(credits, order.credits.map(BigInt), trace.id);
      compared++;
    }
  }
  assert.ok(compared > 100);
});

test("weights 5, 1, 1 are served a a b a c a a", () => {
  const weights = [5n, 1n, 1n];
  let credits = [0n, 0n, 0n];
  const served: string[] = [];
  for (let i = 0; i < 7; i++) {
    const winner = pick(weights, credits)!;
    served.push("abc"[winner]);
    credits = step(weights, credits, winner);
  }
  assert.equal(served.join(""), "aabacaa");
  assert.deepEqual(credits, [0n, 0n, 0n]);
});

test("weights are scaled to 10,000 with the remainder to the first", () => {
  assert.deepEqual(normalise([1n, 1n, 1n]), [3334n, 3333n, 3333n]);
  assert.deepEqual(normalise([3000n, 1000n]), [7500n, 2500n]);
  assert.deepEqual(normalise([0n, 0n]), [0n, 0n]);
  // a proof is the hash of the signed words, one after another
  const word = (v: bigint) => toHex(BigInt.asUintN(256, v), { size: 32 });
  assert.equal(proof([-4000n, 4000n]), keccak256(concatHex([word(-4000n), word(4000n)])));
});

const intent = keccak256(toHex("swap-eth-usd"));
const A: Address = "0xaAaAaAaaAaAaAaAaAAAAAAAAaaaAaAaAaaAaAaAa";
const B: Address = "0xbBbBBBBbbBBBbbbBbbBbbBBbBBbBbbBBbBbbbbBb";
const id = (n: number) => toHex(n, { size: 32 });
const COST = 11_000n;

/** A history: two members at 6,000 and 4,000, each opted in with `bonds`. */
function history(bonds: [bigint, bigint] = [100_000n, 100_000n]) {
  const events: Event[] = [];
  let block = 0n;
  const add = (name: string, args: Record<string, unknown>) =>
    void events.push({ name, args: args as Event["args"], block: ++block, logIndex: 0 });
  add("RuleSet", { intent, version: 1, rule: { price: 10_000n, fee: 1000n, providerBond: COST } });
  add("PoolCreated", { intent, name: "swap-eth-usd", id: 1 });
  add("OptedIn", { intent, provider: A, version: 1, bond: bonds[0] });
  add("OptedIn", { intent, provider: B, version: 1, bond: bonds[1] });
  const sync = (epoch: bigint, members: Address[], weights: bigint[]) => {
    add("Published", { intent, epoch, providers: members, weights });
    add("Synced", { intent, epoch, version: 1, members, weights: weights.reduce((p, w, i) => p | (w << (16n * BigInt(i))), 0n) });
  };
  let orders = 0;
  /** What the chain says of one order: who won it, from which credits, with which mask. */
  const order = (provider: Address, credits: bigint[], mask = 0) => {
    const orderId = id(++orders);
    add("Opened", { orderId, record: { pool: 1, provider, price: 10_000n, fee: 1000n } });
    add("Routed", { orderId, provider, price: 10_000n, ruleVersion: 1, selectionProof: proof(credits), inactiveMask: mask });
    return orderId;
  };
  sync(5n, [A, B], [6000n, 4000n]);
  return { events, add, sync, order };
}

test("a history that follows the rule has no differences", () => {
  const { events, order } = history();
  order(A, [0n, 0n]);
  order(B, [-4000n, 4000n]);
  order(A, [2000n, -2000n]);
  order(B, [-2000n, 2000n]);
  order(A, [4000n, -4000n]);
  assert.deepEqual(replay(events), { syncs: 1, orders: 5, unchecked: 0, mismatches: [] });
});

test("a wrong winner, proof, mask or price is reported", () => {
  const wrong = (change: (routed: Event) => void) => {
    const { events, order } = history();
    order(A, [0n, 0n]);
    order(B, [-4000n, 4000n]);
    change(events.filter((e) => e.name === "Routed").at(-1)!);
    return replay(events).mismatches.map((m) => m.what);
  };
  assert.match(wrong((e) => (e.args.provider = A)).join(), /routed to/);
  assert.match(wrong((e) => (e.args.selectionProof = id(1))).join(), /selection proof/);
  assert.match(wrong((e) => (e.args.inactiveMask = 1)).join(), /inactive mask/);
  assert.match(wrong((e) => (e.args.price = 1n)).join(), /price or fee/);
});

test("a member without the bond to reserve an order is left out of it, until a delivery frees it", () => {
  // B's bond holds one undelivered order
  const { events, add, order } = history([100_000n, COST]);
  order(A, [0n, 0n]);
  const first = order(B, [-4000n, 4000n]);
  order(A, [2000n, -2000n]);
  // B's turn: left out, so A takes it, and B neither wins nor accrues
  order(A, [-2000n, 2000n], 2);
  add("Delivered", { orderId: first });
  order(B, [-2000n, 2000n]);
  assert.deepEqual(replay(events).mismatches, []);
});

test("a penalty shrinks the bond and a freeze holds until the next sync, which keeps the credits", () => {
  const { events, add, sync, order } = history([100_000n, COST]);
  order(A, [0n, 0n]);
  const second = order(B, [-4000n, 4000n]);
  add("Refunded", { orderId: second });
  add("Penalised", { orderId: second, penalty: COST });
  add("Frozen", { intent, provider: B, index: 1 });
  order(A, [2000n, -2000n], 2);
  // topped up, and listed first at the next sync: the credits move with the providers
  add("OptedIn", { intent, provider: B, version: 1, bond: COST });
  sync(6n, [B, A], [5000n, 5000n]);
  order(A, [-2000n, 2000n]);
  assert.deepEqual(replay(events).mismatches, []);
});

test("a snapshot is held against the published ranking and the bonds", () => {
  const unpublished = history();
  const events = unpublished.events.filter((e) => e.name !== "Published");
  assert.match(replay(events)!.mismatches[0].what, /no ranking was published/);
  assert.deepEqual(replay(events, { published: false }).mismatches, []);

  const reweighted = history();
  reweighted.events.find((e) => e.name === "Published")!.args.weights = [5000n, 5000n];
  assert.match(replay(reweighted.events).mismatches[0].what, /are not the published/);

  const reordered = history();
  reordered.events.find((e) => e.name === "Published")!.args.providers = [B, A];
  assert.match(replay(reordered.events).mismatches[0].what, /order/);

  assert.match(replay(history([100_000n, 1n]).events).mismatches[0].what, /under the rule's bond/);
});

test("a sponsored pool's snapshot is counted, not checked against a ranking", () => {
  const { events } = history();
  events.find((e) => e.name === "PoolCreated")!.args.name = "featured.swap-eth-usd";
  const result = replay(events.filter((e) => e.name !== "Published"));
  assert.deepEqual([result.unchecked, result.mismatches], [1, []]);
});
