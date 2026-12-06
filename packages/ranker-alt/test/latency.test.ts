// The latency-first ranking, and where it disagrees with OrganicRanker.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { type Inputs, type Revealed, compare, latencyFirst, median } from "../src/index.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const INTENT: Hex = `0x${"d0".repeat(32)}`;
const reveal = (provider: Address, latencyP50: number, availabilityBps = 10_000, schemaOk = true, epoch = 9n): Revealed => ({
  epoch, provider, prober: a(900 + latencyP50), latencyP50, availabilityBps, schemaOk,
});
const none = () => 0n;

test("the median is the lower one, as ScoreBook takes it", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2);
  assert.equal(median([7]), 7);
});

test("the lowest median latency comes first, among providers above the availability floor", () => {
  const reveals = [
    ...[100, 110, 5000].map((l) => reveal(a(1), l)), // one slow outlier does not move a median
    ...[90, 95, 99].map((l) => reveal(a(2), l, 8_000)), // fastest, but only 80% available
    ...[300, 310, 320].map((l) => reveal(a(3), l)),
    ...[10, 10, 10].map((l) => reveal(a(4), l, 10_000, false)), // fast, but a malformed answer
  ];
  const r = latencyFirst([a(1), a(2), a(3), a(4), a(5)], reveals, none);
  assert.deepEqual(r.ranking.map((x) => [x.provider, x.latencyP50]), [[a(1), 110], [a(3), 310]]);
  assert.deepEqual(r.skipped.map((s) => [s.provider, s.reason]), [
    [a(2), "below availability floor"],
    [a(4), "malformed answers"],
    [a(5), "no reveals"],
  ]);
});

test("equal latency goes to the more available provider, then to the earlier member; a cluster counts once", () => {
  const reveals = [
    ...[100, 100, 100].map((l) => reveal(a(1), l, 9_500)),
    ...[100, 100, 100].map((l) => reveal(a(2), l, 10_000)),
    ...[100, 100, 100].map((l) => reveal(a(3), l, 10_000)),
  ];
  const r = latencyFirst([a(1), a(2), a(3)], reveals, () => 0n);
  assert.deepEqual(r.ranking.map((x) => x.provider), [a(2), a(3), a(1)]);
  const clustered = latencyFirst([a(1), a(2), a(3)], reveals, (p) => (p === a(2) || p === a(3) ? 4n : 0n));
  assert.deepEqual(clustered.ranking.map((x) => x.provider), [a(2), a(1)]);
  assert.deepEqual(clustered.skipped, [{ provider: a(3), reason: "same cluster as a better provider" }]);
});

function world(): Inputs {
  return {
    ranker: a(100), scoreBook: a(101), providerBook: a(102), floor: 5_000, sharpness: 2n, from: 0n, to: 0n,
    published: [{ intent: INTENT, epoch: 10n, block: 50n, logIndex: 0, providers: [a(2), a(1)], weights: [6_100, 3_900] }],
    membership: [
      { kind: "listed", provider: a(1), block: 1n, logIndex: 0 }, { kind: "joined", provider: a(1), intent: INTENT, block: 1n, logIndex: 1 },
      { kind: "listed", provider: a(2), block: 2n, logIndex: 0 }, { kind: "joined", provider: a(2), intent: INTENT, block: 2n, logIndex: 1 },
    ],
    // the score folds availability into latency: provider 1 is faster, provider 2 is far more available
    scored: [{ epoch: 9n, provider: a(1), score: 6_000, reveals: 3 }, { epoch: 9n, provider: a(2), score: 7_500, reveals: 3 }],
    revealed: [...[100, 100, 100].map((l) => reveal(a(1), l, 9_000)), ...[400, 400, 400].map((l) => reveal(a(2), l, 10_000))],
    clusters: {}, intents: { [INTENT]: "swap-eth-usd" }, roots: [],
  };
}

test("two rankings of the same probes can disagree, and the comparison says so", () => {
  const [c] = compare(world());
  assert.equal(c.intent, "swap-eth-usd");
  assert.deepEqual(c.organic.published.map((w) => w.provider), [a(2), a(1)]);
  assert.deepEqual(c.latencyFirst.ranking.map((r) => r.provider), [a(1), a(2)]);
  assert.equal(c.sameTop, false);
  // the published weights here were made up for the test, so they do not follow the rule
  assert.equal(c.organic.reproduced, false);
  assert.deepEqual(c.organic.recomputed.map((w) => [w.provider, w.weight]), [[a(2), 6098], [a(1), 3902]]);
});

test("a stricter availability floor changes who is ranked; epochs can be picked", () => {
  assert.equal(compare(world(), { availabilityFloorBps: 9_500 })[0].latencyFirst.ranking.length, 1);
  assert.equal(compare(world(), { epochs: { from: 11n } }).length, 0);
});
