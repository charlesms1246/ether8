// The W10 evaluation on hand-worked histories.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, pairwise } from "../src/evaluate.ts";
import type { Event } from "../src/replay.ts";

const A = "0x000000000000000000000000000000000000000A";
const B = "0x000000000000000000000000000000000000000B";
const C = "0x000000000000000000000000000000000000000C";
const ev = (name: string, args: Record<string, any>, block = 1n): Event => ({ name, args, block, logIndex: 0 });

test("pairwise agreement: 1 in order, 0 reversed, a score tie half, equal weights skipped", () => {
  assert.equal(pairwise([{ w: 3, s: 9 }, { w: 2, s: 5 }, { w: 1, s: 1 }]), 1);
  assert.equal(pairwise([{ w: 3, s: 1 }, { w: 2, s: 5 }]), 0);
  assert.equal(pairwise([{ w: 3, s: 5 }, { w: 2, s: 5 }]), 0.5);
  assert.equal(pairwise([{ w: 5, s: 1 }, { w: 5, s: 9 }]), null);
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
  assert.equal(e.pairwise, 1); // A carried the larger weight and scored higher
  assert.equal(e.regret, 0);
  assert.equal(e.top, "held");
  assert.equal(e.unscored, 0);
});

test("a wrong top pick costs regret, and an unscored provider is left out, not read as 0", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 7n, providers: [A, B, C], weights: [6000, 3000, 1000] })];
  const scores = [ev("Scored", { epoch: 7n, provider: A, score: 1000 }), ev("Scored", { epoch: 7n, provider: B, score: 9000 })];
  const [e] = evaluate(ranker, scores, []).epochs;
  assert.equal(e.top, "missed");
  assert.equal(e.regret, 8000);
  assert.equal(e.pairwise, 0); // only A–B is judged; C has no score
  assert.equal(e.unscored, 1);
});

test("a top tie is reported as tied, not held", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 7n, providers: [A, B], weights: [6000, 4000] })];
  const scores = [ev("Scored", { epoch: 7n, provider: A, score: 7000 }), ev("Scored", { epoch: 7n, provider: B, score: 7000 })];
  const [e] = evaluate(ranker, scores, []).epochs;
  assert.equal(e.top, "tied");
  assert.equal(e.regret, 0);
});

test("an epoch with fewer than two scored providers is not judged", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 9n, providers: [A, B], weights: [5000, 5000] })];
  const [e] = evaluate(ranker, [ev("Scored", { epoch: 9n, provider: A, score: 7000 })], []).epochs;
  assert.equal(e.pairwise, null);
  assert.equal(e.top, null);
  assert.equal(e.unscored, 1);
});

test("equal top weights make no top pick", () => {
  const ranker = [ev("Published", { intent: "0x01", epoch: 7n, providers: [A, B], weights: [5000, 5000] })];
  const scores = [ev("Scored", { epoch: 7n, provider: A, score: 1000 }), ev("Scored", { epoch: 7n, provider: B, score: 9000 })];
  const [e] = evaluate(ranker, scores, []).epochs;
  assert.equal(e.top, null);
  assert.equal(e.regret, null);
  assert.equal(e.pairwise, null);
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
