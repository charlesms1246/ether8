import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, encodeAbiParameters, keccak256, parseAbiParameters } from "viem";
import { arrivals, commitment, lie, matchesShape, summarize } from "../src/measure.ts";

const shape = { price: "number", route: "array", meta: "object" } as const;
const body = { price: 1, route: [], meta: {} };

test("response shape", () => {
  assert.ok(matchesShape({ ...body, extra: 1 }, shape));
  for (const bad of [null, [], "x", {}, { ...body, price: "1" }, { ...body, route: {} }, { ...body, meta: [] }]) {
    assert.equal(matchesShape(bad, shape), false, JSON.stringify(bad));
  }
});

test("median latency, availability and schema over a batch", () => {
  const ok = (latencyMs: number, b: unknown = body) => ({ ok: true, latencyMs, body: b });
  const failed = { ok: false, latencyMs: 9 };
  assert.deepEqual(summarize([ok(30), ok(10), ok(20.4), failed], shape, 5000), {
    latencyP50: 20,
    availabilityBps: 7500,
    schemaOk: true,
  });
  assert.equal(summarize([ok(10), ok(40)], shape, 5000).latencyP50, 10);
  assert.equal(summarize([ok(10), ok(10, {})], shape, 5000).schemaOk, false);
  assert.deepEqual(summarize([failed, failed], shape, 5000), {
    latencyP50: 5000,
    availabilityBps: 0,
    schemaOk: false,
  });
});

test("the dishonest report is far from the honest one on every metric", () => {
  for (const availabilityBps of [0, 4999, 5000, 10_000]) {
    const honest = { latencyP50: 100, availabilityBps, schemaOk: true };
    const reported = lie(honest);
    assert.ok(reported.latencyP50 >= 2000);
    assert.ok(Math.abs(reported.availabilityBps - availabilityBps) >= 5000);
    assert.equal(reported.schemaOk, false);
  }
});

test("commitment is abi.encode of prober, epoch, provider, metrics and salt", () => {
  const [prober, other, provider] = ["1", "2", "3"].map((d) => `0x${d.repeat(40)}` as Address);
  const m = { latencyP50: 12, availabilityBps: 9000, schemaOk: true };
  const salt = `0x${"ab".repeat(32)}` as const;
  const expected = keccak256(
    encodeAbiParameters(parseAbiParameters("address, uint64, address, uint32, uint16, bool, bytes32"), [
      prober, 7n, provider, 12, 9000, true, salt,
    ]),
  );
  assert.equal(commitment(prober, 7n, provider, m, salt), expected);
  assert.notEqual(commitment(other, 7n, provider, m, salt), expected);
  assert.notEqual(commitment(prober, 8n, provider, m, salt), expected);
});

test("arrival times are sorted, inside the window and not a fixed grid", () => {
  const times = arrivals(50, 100, 200, Math.random);
  assert.equal(times.length, 50);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(times.every((t) => t >= 100 && t < 200));
  assert.notDeepEqual(arrivals(50, 100, 200, Math.random), times);
});
