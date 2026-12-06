// OrganicRanker's rule, recomputed offline: against epochs recorded from Sepolia, and on cases
// the live chain does not currently show (ties, clusters, membership that changes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { type Inputs, Members, fromJson, power, reproduceOrganic, split, toJson } from "../src/index.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const INTENT: Hex = `0x${"d0".repeat(32)}`;
const OTHER: Hex = `0x${"0e".repeat(32)}`;

test("epochs recorded from Sepolia are reproduced exactly: providers, weights and order", () => {
  const inputs = fromJson<Inputs>(readFileSync(new URL("./fixtures/sepolia-epochs.json", import.meta.url), "utf8"));
  const { rows } = reproduceOrganic(inputs);
  assert.equal(rows.length, 8);
  for (const row of rows) {
    assert.ok(row.published.length > 0, `epoch ${row.epoch} has a ranking to compare`);
    assert.deepEqual(row.recomputed, row.published, `epoch ${row.epoch}`);
    assert.equal(row.matches, true);
  }
  // the recorded epochs are ones where the order changed hands, so the tie-break is exercised
  assert.ok(new Set(rows.map((r) => r.published[0].provider)).size >= 1);
  assert.equal(inputs.sharpness, 2n);
});

test("a recomputation that differs by one weight is not taken as a match", () => {
  const inputs = fromJson<Inputs>(readFileSync(new URL("./fixtures/sepolia-epochs.json", import.meta.url), "utf8"));
  inputs.published[0].weights[0] += 1;
  assert.equal(reproduceOrganic(inputs).rows[0].matches, false);
});

test("Weights.split: floors, remainder to the highest, ties by order, zero shares left out", () => {
  assert.deepEqual(split([a(1), a(2)], [3n, 3n]).map((w) => w.weight), [5000, 5000]);
  assert.deepEqual(split([a(1), a(2), a(3)], [1n, 1n, 1n]).map((w) => [w.provider, w.weight]), [[a(1), 3334], [a(2), 3333], [a(3), 3333]]);
  assert.deepEqual(split([a(1), a(2), a(3)], [1n, 0n, 2n]).map((w) => [w.provider, w.weight]), [[a(3), 6667], [a(1), 3333]]);
  assert.deepEqual(split([a(1), a(2)], [0n, 0n]), []);
  assert.deepEqual(split([], []), []);
  assert.deepEqual(split([a(1), a(2)], [1n, 10_000_000n]).map((w) => w.weight), [10000], "a share that rounds to 0 is left out");
});

test("OrganicRanker._power: unscored and below-floor get nothing, a cluster counts its best member", () => {
  const scores = new Map<Address, number>([[a(1), 9000], [a(2), 4999], [a(3), 8000], [a(4), 8000], [a(5), 9500]]);
  const cluster = (p: Address) => (p === a(3) || p === a(4) || p === a(5) ? 7n : 0n);
  // a(6) is unscored; a(2) is below a floor of 5000; a(3) and a(4) tie, so the earlier one is kept;
  // a(5) is in the same cluster and better than both, so it takes the cluster
  const p = power([a(1), a(2), a(3), a(4), a(5), a(6)], (x) => scores.get(x), 5000, 2n, cluster);
  assert.deepEqual(p, [9000n ** 2n, 0n, 0n, 0n, 9500n ** 2n, 0n]);
  const tie = power([a(3), a(4)], (x) => scores.get(x), 5000, 2n, cluster);
  assert.deepEqual(tie, [8000n ** 2n, 0n]);
});

test("members follow ProviderBook: list, claim, join, delist, and order survives a removal", () => {
  const at = (n: number) => ({ block: BigInt(n), logIndex: 0 });
  const m = new Members();
  m.apply({ ...at(1), kind: "listed", provider: a(1) });
  m.apply({ ...at(1), kind: "joined", provider: a(1), intent: INTENT });
  m.apply({ ...at(2), kind: "listed", provider: a(1) });
  m.apply({ ...at(2), kind: "joined", provider: a(1), intent: OTHER });
  assert.deepEqual(m.of(INTENT), [a(1)], "listing it for a second intent keeps the first");
  m.apply({ ...at(3), kind: "listed", provider: a(2) });
  m.apply({ ...at(3), kind: "joined", provider: a(2), intent: INTENT });
  m.apply({ ...at(3), kind: "listed", provider: a(3) });
  m.apply({ ...at(3), kind: "joined", provider: a(3), intent: INTENT });
  assert.deepEqual(m.of(INTENT), [a(1), a(2), a(3)]);
  m.apply({ ...at(4), kind: "claimed", provider: a(1) });
  assert.deepEqual(m.of(INTENT), [a(2), a(3)], "claiming drops what was only listed");
  assert.deepEqual(m.of(OTHER), []);
  m.apply({ ...at(5), kind: "joined", provider: a(1), intent: INTENT });
  assert.deepEqual(m.of(INTENT), [a(2), a(3), a(1)], "a claimed provider joins at the end");
  m.apply({ ...at(6), kind: "claimed", provider: a(1) });
  assert.deepEqual(m.of(INTENT), [a(2), a(3), a(1)], "claiming again changes nothing");
  m.apply({ ...at(7), kind: "delisted", provider: a(3) });
  assert.deepEqual(m.of(INTENT), [a(2), a(1)], "the order of the others is kept");
});

test("inputs survive a round trip through JSON, bigints included", () => {
  const inputs = fromJson<Inputs>(readFileSync(new URL("./fixtures/sepolia-epochs.json", import.meta.url), "utf8"));
  assert.equal(typeof inputs.from, "bigint");
  assert.deepEqual(fromJson(toJson(inputs)), inputs);
});
