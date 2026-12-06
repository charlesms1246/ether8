// CCA price conversions for the auction page: Q96 to a decimal price and back, and tick snapping.
import assert from "node:assert/strict";
import { test } from "node:test";
import { priceToQ96, q96ToPrice, snapToTick } from "../lib/price.ts";

const Q96 = 1n << 96n;

test("a decimal price survives the round trip through Q96", () => {
  // 18-decimal units, 6-decimal USDC: 0.01 USDC per whole unit.
  const q = priceToQ96("0.01", 18, 6)!;
  assert.equal(q96ToPrice(q, 18, 6), "0.01");
  assert.equal(q96ToPrice(Q96, 6, 6), "1");
});

test("anything that is not a decimal price is refused", () => {
  assert.equal(priceToQ96("abc", 18, 6), null);
  assert.equal(priceToQ96("-1", 18, 6), null);
  assert.equal(priceToQ96("1.0000000001", 18, 6), null);
});

test("a max price is snapped down to the tick grid", () => {
  assert.equal(snapToTick(1050n, 100n), 1000n);
  assert.equal(snapToTick(1000n, 100n), 1000n);
  assert.equal(snapToTick(7n, 0n), 7n);
});
