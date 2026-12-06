// An in-memory ScoreBook and ranker that revert with the contracts' own error encodings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, parseAbi } from "viem";
import { type KeeperChain, type Tick, revertName, run, tick } from "../src/keeper.ts";
import { gasLimit } from "../src/wallet.ts";

const abi = parseAbi([
  "function close(uint64 epoch)",
  "error NotNext(uint64 expected)",
  "error TooEarly()",
  "error AlreadyPublished()",
  "error ScoresNotReady()",
  "error NotReserved(bytes name)",
  "error AlreadySynced()",
  "error NotPublished()",
  "error UnknownIntent()",
]);

/** The error viem raises when a call reverts with a custom error. */
function revert(errorName: "NotNext" | "TooEarly" | "AlreadyPublished" | "ScoresNotReady" | "NotReserved" | "AlreadySynced" | "NotPublished" | "UnknownIntent") {
  const args = errorName === "NotNext" ? [1n] : errorName === "NotReserved" ? ["0x00"] : [];
  const data = encodeErrorResult({ abi, errorName, args } as never);
  const cause = new ContractFunctionRevertedError({ abi, data, functionName: "close" });
  return new ContractFunctionExecutionError(cause, { abi, functionName: "close", args: [1n] });
}

/** Epochs of 300 s, revealed by second 288. `time` is inside epoch 10. */
function world(overrides: Partial<KeeperChain> = {}) {
  const state = { time: 3000, closed: 6n, published: new Map<string, bigint>(), log: [] as string[] };
  const chain: KeeperChain = {
    now: async () => state.time,
    currentEpoch: async () => BigInt(Math.floor(state.time / 300)),
    lastClosed: async () => state.closed,
    revealDeadline: async (epoch) => Number(epoch) * 300 + 288,
    close: async (epoch) => {
      if (epoch !== state.closed + 1n) throw revert("NotNext");
      if (state.time < Number(epoch) * 300 + 288) throw revert("TooEarly");
      state.closed = epoch;
      state.log.push(`close ${epoch}`);
    },
    publishedEpoch: async (intent) => state.published.get(intent) ?? 0n,
    publish: async (intent) => {
      const current = BigInt(Math.floor(state.time / 300));
      if (state.published.get(intent) === current) throw revert("AlreadyPublished");
      if (state.closed < current - 1n) throw revert("ScoresNotReady");
      state.published.set(intent, current);
      state.log.push(`publish ${intent}`);
    },
    ...overrides,
  };
  return { chain, state };
}

test("gas is the estimate plus half, never above what a block holds", () => {
  const block = 200_000_000n;
  assert.equal(gasLimit(100_000n, block), 150_000n);
  // past the old per-transaction figure of 2^24, which Sepolia does not enforce
  assert.equal(gasLimit(29_100_000n, block), 43_650_000n);
  assert.equal(gasLimit(150_000_000n, block), block);
});

test("reads the contract error behind a failed call", () => {
  assert.equal(revertName(revert("TooEarly")), "TooEarly");
  assert.equal(revertName(revert("NotNext")), "NotNext");
  assert.equal(revertName(new Error("rpc down")), undefined);
});

test("catches up oldest first, then publishes every intent once", async () => {
  const { chain, state } = world();
  // epochs 7, 8 and 9 are due; 10 is still open
  const first = await tick(chain, ["a", "b"]);
  assert.deepEqual(first.closed, [7n, 8n, 9n]);
  assert.deepEqual(first.published, ["a", "b"]);
  assert.deepEqual(state.log, ["close 7", "close 8", "close 9", "publish a", "publish b"]);
  // repeating does nothing
  assert.deepEqual(await tick(chain, ["a", "b"]), { closed: [], published: [], synced: [], failed: [], done: 10n });
});

test("an epoch is closed at its reveal deadline, and publishing waits for it", async () => {
  const { chain, state } = world();
  state.closed = 9n;
  state.time = 3287;
  assert.deepEqual((await tick(chain, [])).closed, []);
  state.time = 3288;
  assert.deepEqual((await tick(chain, [])).closed, [10n]);
  // in epoch 11 with 10 unclosed, nothing is published
  const late = world();
  late.state.closed = 8n;
  late.state.time = 3310;
  late.chain.close = async () => {
    throw revert("TooEarly");
  };
  assert.deepEqual(await tick(late.chain, ["a"]), { closed: [], published: [], synced: [], failed: [] });
});

test("someone else closing first is not a failure", async () => {
  const { chain, state } = world();
  const { close } = chain;
  chain.close = async (epoch) => {
    if (epoch === 7n) state.closed = 8n;
    await close(epoch);
  };
  assert.deepEqual((await tick(chain, [])).closed, [9n]);

  // a node that keeps returning the old value cannot trap the keeper in a loop
  const stale = world();
  stale.chain.close = async () => {
    throw revert("NotNext");
  };
  assert.deepEqual((await tick(stale.chain, [])).closed, []);
});

test("other failures surface, and one intent's does not stop the next", async () => {
  const { chain } = world();
  const { publish } = chain;
  chain.publish = async (intent) => {
    if (intent === "a") throw revert("NotReserved");
    if (intent === "b") throw revert("AlreadyPublished");
    await publish(intent);
  };
  const result = await tick(chain, ["a", "b", "c"]);
  assert.deepEqual(result.published, ["c"]);
  assert.deepEqual(result.failed, [{ intent: "a", error: "NotReserved" }]);

  const broken = world();
  broken.chain.close = async () => {
    throw new Error("rpc down");
  };
  await assert.rejects(tick(broken.chain, ["a"]), /rpc down/);
});

/** A run for epoch 10 whose pauses move the chain's clock on a block. */
function scheduled(state: { time: number }, attempts = 5) {
  const seen = { pauses: 0, ticks: [] as (Tick | undefined)[] };
  const schedule = {
    epoch: 10n,
    attempts,
    pause: async () => {
      seen.pauses++;
      state.time += 12;
    },
    report: (result: Tick | undefined) => void seen.ticks.push(result),
  };
  return { seen, schedule };
}

test("a run ends as soon as its epoch is closed and published", async () => {
  const { chain, state } = world();
  const { seen, schedule } = scheduled(state);
  assert.equal(await run(chain, ["a"], schedule), true);
  assert.equal(seen.pauses, 0);
  // and again, when someone else has done it all
  assert.equal(await run(chain, ["a"], schedule), true);
  assert.deepEqual(state.log, ["close 7", "close 8", "close 9", "publish a"]);
});

test("a run on a node still in the old epoch waits for the new one", async () => {
  const { chain, state } = world();
  state.closed = 8n;
  state.time = 2990; // epoch 9, with 8 closed: nothing is due yet
  state.published.set("a", 9n);
  const { seen, schedule } = scheduled(state);
  assert.equal(await run(chain, ["a"], schedule), true);
  assert.equal(seen.pauses, 1);
  assert.deepEqual(state.log, ["close 9", "publish a"]);
});

test("a run retries what failed, and says so if it never succeeds", async () => {
  const flaky = world();
  const { close } = flaky.chain;
  let failures = 2;
  flaky.chain.close = async (epoch) => {
    if (failures-- > 0) throw new Error("rpc down");
    await close(epoch);
  };
  const first = scheduled(flaky.state);
  assert.equal(await run(flaky.chain, ["a"], first.schedule), true);
  assert.equal(first.seen.pauses, 2);

  const { chain, state } = world();
  const { publish } = chain;
  chain.publish = async (intent) => {
    if (intent === "a") throw revert("NotReserved");
    await publish(intent);
  };
  const second = scheduled(state, 3);
  assert.equal(await run(chain, ["a", "b"], second.schedule), false);
  assert.equal(second.seen.pauses, 2);
  // the other intent was still published, once
  assert.deepEqual(state.log.filter((line) => line.startsWith("publish")), ["publish b"]);
});

test("scores that are not ready leave the epoch undone", async () => {
  const { chain } = world();
  chain.publish = async () => {
    throw revert("ScoresNotReady");
  };
  const result = await tick(chain, ["a"]);
  assert.deepEqual([result.failed, result.done], [[], undefined]);
});

/** A hook that takes one snapshot per intent and epoch, of what the ranker published. */
function hooked() {
  const { chain, state } = world();
  const synced = new Map<string, bigint>();
  chain.sync = async (intent) => {
    const current = BigInt(Math.floor(state.time / 300));
    if (state.published.get(intent) !== current) throw revert("NotPublished");
    if (synced.get(intent) === current) throw revert("AlreadySynced");
    synced.set(intent, current);
    state.log.push(`sync ${intent}`);
  };
  return { chain, state, synced };
}

test("each intent is synced into the hook after it is published, once", async () => {
  const { chain, state } = hooked();
  state.closed = 9n;
  const first = await tick(chain, ["a", "b"]);
  assert.deepEqual([first.published, first.synced, first.done], [["a", "b"], ["a", "b"], 10n]);
  assert.deepEqual(state.log, ["publish a", "sync a", "publish b", "sync b"]);
  const again = await tick(chain, ["a", "b"]);
  assert.deepEqual([again.published, again.synced, again.failed, again.done], [[], [], [], 10n]);
});

test("a ranking someone else published is still synced", async () => {
  const { chain, state } = hooked();
  state.closed = 9n;
  state.published.set("a", 10n);
  chain.publishedEpoch = async () => 9n; // a node that has not seen it yet
  const result = await tick(chain, ["a"]);
  assert.deepEqual([result.published, result.synced, result.done], [[], ["a"], 10n]);
});

test("a sync the node cannot make yet is retried, one that cannot work is a failure", async () => {
  const early = hooked();
  early.state.closed = 9n;
  early.chain.sync = async () => {
    throw revert("NotPublished");
  };
  const waiting = await tick(early.chain, ["a"]);
  assert.deepEqual([waiting.failed, waiting.done], [[], undefined]);
  early.chain.sync = async () => {
    throw revert("UnknownIntent");
  };
  assert.deepEqual((await tick(early.chain, ["a"])).failed, [{ intent: "a", error: "UnknownIntent" }]);
});
