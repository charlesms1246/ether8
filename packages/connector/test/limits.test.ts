// The rate limit and the short cache, on a clock the test moves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clientIp } from "../src/server.ts";
import { RateLimiter, TtlCache } from "../src/limits.ts";

test("a client gets its calls in a minute and a new minute starts afresh; others are unaffected", () => {
  let now = 120_000;
  const limit = new RateLimiter(3, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => limit.allow("a")), [true, true, true, false]);
  assert.equal(limit.allow("b"), true);
  assert.equal(limit.retryAfter(), 60);
  now += 45_000;
  assert.equal(limit.retryAfter(), 15);
  now += 15_000;
  assert.equal(limit.allow("a"), true, "the next minute");
});

test("the limiter forgets the oldest clients rather than grow without bound", () => {
  const limit = new RateLimiter(1, () => 0, 3);
  for (const c of ["a", "b", "c", "d"]) limit.allow(c);
  assert.equal(limit.allow("a"), true, "a was forgotten, so it is new again");
  assert.equal(limit.allow("d"), false, "d is still counted");
});

test("a read is kept for its time, shared while in flight, and a failure is not kept", async () => {
  let now = 0;
  let reads = 0;
  const cache = new TtlCache(1_000, () => now);
  const slow = () => new Promise<number>((done) => setTimeout(() => done(++reads), 5));
  const [x, y] = await Promise.all([cache.get("k", slow), cache.get("k", slow)]);
  assert.equal(x, y);
  assert.equal(reads, 1, "two callers, one read");
  now = 999;
  assert.equal(await cache.get("k", slow), 1);
  now = 1_000;
  assert.equal(await cache.get("k", slow), 2, "expired");

  let calls = 0;
  const flaky = async () => {
    if (++calls === 1) throw new Error("down");
    return "up";
  };
  await assert.rejects(cache.get("f", flaky));
  assert.equal(await cache.get("f", flaky), "up", "the failure was not kept");
});

test("the cache holds at most its capacity, the oldest going first", async () => {
  const cache = new TtlCache(10_000, () => 0, 2);
  let reads = 0;
  for (const k of ["a", "b", "c"]) await cache.get(k, async () => ++reads);
  await cache.get("a", async () => ++reads);
  assert.equal(reads, 4, "a had been dropped");
});

test("the client is the address the nearest proxy saw, not what the caller wrote first; with none, one shared bucket", () => {
  const req = (headers: Record<string, string>) => new Request("https://x.test/mcp", { headers });
  assert.equal(clientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" })), "203.0.113.9");
  assert.equal(clientIp(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.2" }), "x-forwarded-for", 2), "203.0.113.9");
  assert.equal(clientIp(req({ "x-real-ip": "198.51.100.4" })), "198.51.100.4");
  assert.equal(clientIp(req({ "x-vercel-ip": "1.2.3.4" }), "x-vercel-ip"), "1.2.3.4");
  assert.equal(clientIp(req({})), "unknown");
});
