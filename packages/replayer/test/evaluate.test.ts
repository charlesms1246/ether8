// The W10 evaluation on hand-worked histories.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, ndcg } from "../src/evaluate.ts";
import type { Event } from "../src/replay.ts";

const A = "0x000000000000000000000000000000000000000A";
const B = "0x000000000000000000000000000000000000000B";
const C = "0x000000000000000000000000000000000000000C";
const ev = (name: string, args: Record<string, any>, block = 1n): Event => ({ name, args, block, logIndex: 0 });

test("ndcg is 1 for the ideal order and below 1 otherwise", () => {
  assert.equal(ndcg([9, 5, 1]), 1);
  assert.ok(ndcg([1, 5, 9]) < 1);
  assert.equal(ndcg([0, 0]), 0);
});

test("a published epoch is judged by that epoch's own scores", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 7n, providers: [B, A], weights: [3000, 7000] })];
  const scores = [
    ev("Scored", { epoch: 6n, provider: B, score: 9000 }), // what the ranking was built from: ignored
    ev("Scored", { epoch: 7n, provider: A.toLowerCase(), score: 8000 }),
    ev("Scored", { epoch: 7n, provider: B, score: 2000 }),
  ];
  const [e] = evaluate(ranker, scores, []).epochs;
  assert.equal(e.epoch, 7n);
  assert.equal(e.ndcg, 1); // A carried the larger weight and scored higher
  assert.equal(e.topHeld, true);
  assert.equal(e.unscored, 0);
});

test("a wrong top pick and a missing score are reported", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 7n, providers: [A, B, C], weights: [6000, 3000, 1000] })];
  const scores = [ev("Scored", { epoch: 7n, provider: A, score: 1000 }), ev("Scored", { epoch: 7n, provider: B, score: 9000 })];
  const [e] = evaluate(ranker, scores, []).epochs;
  assert.equal(e.topHeld, false);
  assert.equal(e.unscored, 1);
  assert.ok(e.ndcg !== null && e.ndcg < 1);
});

test("an epoch with no scores at all is not judged", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 9n, providers: [A, B], weights: [5000, 5000] })];
  const [e] = evaluate(ranker, [], []).epochs;
  assert.equal(e.ndcg, null);
  assert.equal(e.topHeld, null);
  assert.equal(e.unscored, 2);
});

test("empty publications are skipped", () => {
  assert.equal(evaluate([ev("Published", { intent: "0x01", epoch: 1n, providers: [], weights: [] })], [], []).epochs.length, 0);
});

test("order outcomes per provider", () => {
  const hook = [
    ev("Routed", { orderId: "0x1", provider: A }, 10n),
    ev("Delivered", { orderId: "0x1" }, 12n),
    ev("Released", { orderId: "0x1", provider: A }, 20n),
    ev("Routed", { orderId: "0x2", provider: A }, 30n),
    ev("Delivered", { orderId: "0x2" }, 36n),
    ev("Burned", { orderId: "0x2", provider: A }, 40n),
    ev("Routed", { orderId: "0x3", provider: B }, 50n),
    ev("Refunded", { orderId: "0x3", provider: B }, 90n),
    ev("Routed", { orderId: "0x4", provider: C }, 95n),
  ];
  const { providers } = evaluate([], [], hook);
  const a = providers[A.toLowerCase()];
  assert.deepEqual([a.routed, a.released, a.burned, a.refunded], [2, 1, 1, 0]);
  assert.equal(a.successRate, 0.5);
  assert.equal(a.deliveryBlocksP50, 4); // median of 2 and 6
  assert.equal(providers[B.toLowerCase()].successRate, 0);
  assert.equal(providers[B.toLowerCase()].deliveryBlocksP50, null);
  assert.equal(providers[C.toLowerCase()].successRate, null); // still open
});
