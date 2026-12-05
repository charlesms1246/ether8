// A fake clock and an in-memory ScoreBook that enforces the windows.
// Epochs are 300 seconds; commits close at 216 and reveals at 288 of each.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Address, type Hex } from "viem";
import { type Measurement, commitment } from "../src/measure.ts";
import { type Prober, type Report, runProber, runRound } from "../src/prober.ts";

const me: Address = "0x1111111111111111111111111111111111111111";
const alpha: Address = "0x2222222222222222222222222222222222222222";
const beta: Address = "0x3333333333333333333333333333333333333333";

// epoch 7 runs from 1000 to 1300
const startOf = (epoch: bigint) => 1000 + 300 * Number(epoch - 7n);
const commitBy = (epoch: bigint) => startOf(epoch) + 216;
const revealBy = (epoch: bigint) => startOf(epoch) + 288;

function world(overrides: Partial<Prober> = {}, startTime = 800) {
  let time = startTime;
  let salts = 0;
  const sleepers: { at: number; wake: () => void }[] = [];
  let scheduled = false;
  // Wake the earliest sleeper once everything else has run.
  const advance = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers.shift();
      if (!next) return;
      time = Math.max(time, next.at);
      next.wake();
      if (sleepers.length) advance();
    });
  };
  const commits = new Map<string, Hex>();
  const reveals = new Map<string, Measurement>();
  const calls: { endpoint: string; epoch: bigint; index: number; at: number }[] = [];
  const log: [string, bigint, number][] = [];
  const key = (epoch: bigint, provider: Address) => `${epoch}:${provider}`;
  const prober: Prober = {
    address: me,
    scoreBook: {
      currentEpoch: async () => 7n + BigInt(Math.floor((time - 1000) / 300)),
      assigned: async () => [alpha, beta],
      commitDeadline: async (epoch) => commitBy(epoch),
      revealDeadline: async (epoch) => revealBy(epoch),
      commit: async (epoch, provider, hash) => {
        assert.ok(time < commitBy(epoch), "commit after the deadline");
        commits.set(key(epoch, provider), hash);
        log.push(["commit", epoch, time]);
      },
      reveal: async (epoch, provider, m, salt) => {
        assert.ok(time > commitBy(epoch) && time < revealBy(epoch), "reveal outside its window");
        assert.equal(commitment(me, epoch, provider, m, salt), commits.get(key(epoch, provider)));
        reveals.set(key(epoch, provider), m);
        log.push(["reveal", epoch, time]);
      },
    },
    endpointOf: async (provider) => (provider === alpha ? "https://alpha.example" : null),
    probe: async (endpoint, epoch, index) => {
      calls.push({ endpoint, epoch, index, at: time });
      log.push(["probe", epoch, time]);
      return { ok: true, latencyMs: 50, body: { price: 1 } };
    },
    shape: { price: "number" },
    callsPerProvider: 5,
    timeoutMs: 10_000,
    marginSeconds: 30,
    // blocks every 12 seconds
    chainTime: async () => 1000 + Math.floor((time - 1000) / 12) * 12,
    now: () => time,
    sleepUntil: (at) =>
      new Promise<void>((wake) => {
        sleepers.push({ at, wake });
        advance();
      }),
    random: Math.random,
    salt: () => `0x${(++salts).toString(16).padStart(64, "0")}`,
    ...overrides,
  };
  const revealed = (provider: Address, epoch = 7n) => reveals.get(key(epoch, provider));
  return { prober, commits, reveals, calls, log, revealed };
}

test("probes its interval, commits, then reveals what it committed", async () => {
  const { prober, calls, revealed } = world();
  const reports = await runRound(prober, 7n);
  assert.ok(reports.every((r) => r.committed && r.revealed && !r.error));
  assert.equal(calls.length, 5);
  // from epoch 6's deadline less 40 s to this one less 40 s
  assert.ok(calls.every((c) => c.at >= 876 && c.at <= 1176));
  assert.equal(new Set(calls.map((c) => c.index)).size, 5);
  assert.deepEqual(revealed(alpha), { latencyP50: 50, availabilityBps: 10_000, schemaOk: true });
  // publishes no endpoint: unavailable, and still reported
  assert.deepEqual(revealed(beta), { latencyP50: 10_000, availabilityBps: 0, schemaOk: false });
});

test("successive rounds cover all of time, overlapping the commit and reveal of the one before", async () => {
  // evenly spaced draws, so that coverage can be checked
  let draw = 0;
  const { prober, calls, log } = world({ callsPerProvider: 60, random: () => ((draw++ % 60) + 0.5) / 60 }, 877);
  prober.endpointOf = async () => "https://provider.example";
  prober.scoreBook.assigned = async () => [alpha];
  const done: [bigint, Report[]][] = [];
  await runProber(prober, (epoch, reports, error) => {
    assert.equal(error, undefined);
    done.push([epoch, reports]);
  }, 3);
  assert.deepEqual(done.map(([e]) => e), [7n, 8n, 9n]);
  assert.ok(done.every(([, reports]) => reports.every((r) => r.revealed)));
  // no gap longer than the spacing, across both epoch boundaries
  const times = calls.map((c) => c.at).sort((a, b) => a - b);
  assert.ok(times[0] < 882 && times.at(-1)! > 1770);
  assert.ok(times.slice(1).every((t, i) => t - times[i] <= 6));
  for (const c of calls) assert.ok(c.at >= commitBy(c.epoch - 1n) - 40 && c.at < commitBy(c.epoch) - 40 + 1);
  // round 8 was already probing when round 7 revealed
  const firstProbe8 = log.find(([kind, e]) => kind === "probe" && e === 8n)![2];
  const reveal7 = log.find(([kind, e]) => kind === "reveal" && e === 7n)![2];
  assert.ok(firstProbe8 < reveal7);
});

test("starting mid-interval takes the first round that can still probe", async () => {
  const { prober, calls } = world({}, 1100);
  const seen: bigint[] = [];
  await runProber(prober, (epoch) => seen.push(epoch), 1);
  assert.deepEqual(seen, [7n]);
  assert.ok(calls.every((c) => c.at >= 1100 && c.at <= 1176));

  const late = world({}, 1180);
  const next: bigint[] = [];
  await runProber(late.prober, (epoch) => next.push(epoch), 1);
  assert.deepEqual(next, [8n]);
});

test("the dishonest mode commits and reveals the lie consistently", async () => {
  const { prober, revealed } = world({ dishonest: true });
  await runRound(prober, 7n);
  assert.deepEqual(revealed(alpha), { latencyP50: 1500, availabilityBps: 0, schemaOk: false });
});

test("a commit that always fails does not stop the other provider", async () => {
  const { prober, reveals } = world();
  const { commit, reveal } = prober.scoreBook;
  prober.scoreBook.commit = async (epoch, provider, hash) => {
    if (provider === alpha) throw new Error("not assigned");
    await commit(epoch, provider, hash);
  };
  // the contract refuses a reveal without a commitment
  prober.scoreBook.reveal = async (epoch, provider, m, salt) => {
    if (provider === alpha) throw new Error("nothing committed");
    await reveal(epoch, provider, m, salt);
  };
  const reports = await runRound(prober, 7n);
  assert.deepEqual(
    reports.map((r) => [r.committed, r.revealed, r.error]),
    [[false, false, "nothing committed"], [true, true, undefined]],
  );
  assert.equal(reveals.size, 1);
});

test("a commit that was mined although the send failed is still revealed", async () => {
  const { prober, reveals } = world();
  const { commit } = prober.scoreBook;
  let first = true;
  prober.scoreBook.commit = async (epoch, provider, hash) => {
    if (provider === alpha && !first) throw new Error("already committed");
    await commit(epoch, provider, hash);
    if (provider === alpha) {
      first = false;
      throw new Error("receipt timed out");
    }
  };
  const reports = await runRound(prober, 7n);
  assert.ok(reports.every((r) => r.committed && r.revealed));
  assert.equal(reveals.size, 2);
});

test("failed reveals and RPC errors while waiting are retried", async () => {
  const { prober, reveals } = world();
  const { chainTime } = prober;
  const { reveal } = prober.scoreBook;
  let timeFailures = 0;
  let revealFailures = 0;
  prober.chainTime = async () => {
    const time = await chainTime();
    if (time > 1204 && timeFailures++ < 3) throw new Error("rpc down");
    return time;
  };
  prober.scoreBook.reveal = async (...args) => {
    if (revealFailures++ < 2) throw new Error("rpc down");
    await reveal(...args);
  };
  const reports = await runRound(prober, 7n);
  assert.ok(timeFailures >= 3);
  assert.ok(reports.every((r) => r.revealed));
  assert.equal(reveals.size, 2);
});

test("retrying stops when the reveal window closes", async () => {
  const { prober } = world();
  let attempts = 0;
  prober.scoreBook.reveal = async () => {
    attempts++;
    throw new Error("rpc down");
  };
  const reports = await runRound(prober, 7n);
  assert.ok(reports.every((r) => r.committed && !r.revealed));
  assert.ok(attempts > 2 && attempts <= 2 * 30, String(attempts));
  assert.ok(prober.now() >= 1288 && prober.now() < 1305);
});

test("nothing is reported about a provider whose endpoint cannot be established", async () => {
  const { prober, commits, reveals } = world();
  prober.endpointOf = async (provider) => {
    if (provider === alpha) throw new Error("lookup failed");
    return "https://beta.example";
  };
  const reports = await runRound(prober, 7n);
  assert.deepEqual(reports[0], { provider: alpha, committed: false, revealed: false, error: "lookup failed" });
  assert.ok(reports[1].revealed);
  assert.equal(commits.size, 1);
  assert.equal(reveals.size, 1);
});

test("probes the prober could not make say nothing about the provider", async () => {
  const { prober, revealed, commits } = world();
  prober.endpointOf = async () => "https://provider.example";
  // alpha's payers are indices 0-4 and beta's 5-9; only two of alpha's are funded
  prober.probe = async (_endpoint, _epoch, index) =>
    index < 2 ? { ok: true, latencyMs: 40, body: { price: 1 } } : null;
  const reports = await runRound(prober, 7n);
  assert.deepEqual(revealed(alpha), { latencyP50: 40, availabilityBps: 10_000, schemaOk: true });
  assert.equal(revealed(beta), undefined);
  assert.equal(reports[1].error, "no probe could be made");
  assert.equal(commits.size, 1);
});

test("calls are cut to the payers an epoch has, before any is made", async () => {
  const { prober, calls } = world({ callsPerProvider: 100 });
  prober.endpointOf = async () => "https://provider.example";
  await runRound(prober, 7n);
  assert.equal(calls.length, 128);
  assert.equal(new Set(calls.map((c) => c.index)).size, 128);
  assert.ok(calls.every((c) => c.index < 128));

  const crowded = world();
  crowded.prober.scoreBook.assigned = async () => Array.from({ length: 129 }, () => alpha);
  await assert.rejects(runRound(crowded.prober, 7n), /more than one epoch can probe/);
  assert.equal(crowded.calls.length, 0);
});

test("reveals wait for the chain to pass the commit deadline, then go out together", async () => {
  const { prober } = world();
  const revealedAt: number[] = [];
  const { reveal } = prober.scoreBook;
  prober.scoreBook.reveal = async (...args) => {
    revealedAt.push(await prober.chainTime());
    await reveal(...args);
  };
  await runRound(prober, 7n);
  assert.equal(revealedAt.length, 2);
  assert.equal(revealedAt[0], revealedAt[1]);
  assert.ok(revealedAt[0] > 1216 && revealedAt[0] <= 1228);
});

test("a dropped read does not cost the round, a dead one does", async () => {
  const { prober, reveals } = world();
  let failures = 0;
  const { assigned, commitDeadline } = prober.scoreBook;
  prober.scoreBook.assigned = async (epoch) => {
    if (failures++ < 2) throw new Error("rpc down");
    return assigned(epoch);
  };
  let first = true;
  prober.scoreBook.commitDeadline = async (epoch) => {
    if (first) {
      first = false;
      throw new Error("rpc down");
    }
    return commitDeadline(epoch);
  };
  await runRound(prober, 7n);
  assert.equal(reveals.size, 2);

  const dead = world();
  dead.prober.scoreBook.assigned = async () => {
    throw new Error("rpc down");
  };
  await assert.rejects(runRound(dead.prober, 7n), /rpc down/);
  assert.equal(dead.commits.size, 0);
});

test("an assignment that is late is waited for while the interval lasts", async () => {
  const { prober, calls, reveals } = world();
  const { assigned } = prober.scoreBook;
  // the keeper catches up only at second 1100, long after the interval opened at 876
  prober.scoreBook.assigned = async (epoch) => {
    if (prober.now() < 1100) throw new Error("NotReady");
    return assigned(epoch);
  };
  await runRound(prober, 7n);
  assert.equal(reveals.size, 2);
  assert.ok(calls.every((c) => c.at >= 1100 && c.at <= 1176));
});

test("a round whose interval has closed does nothing on chain", async () => {
  const { prober, commits } = world({}, 1180);
  await assert.rejects(runRound(prober, 7n), /too late/);
  assert.equal(commits.size, 0);
});
