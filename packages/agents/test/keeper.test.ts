// An in-memory ScoreBook and ranker that revert with the contracts' own error encodings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, parseAbi } from "viem";
import { type KeeperChain, liveness, revertName, tick } from "../src/keeper.ts";
import { MAX_TX_GAS, gasLimit } from "../src/wallet.ts";

const abi = parseAbi([
  "function close(uint64 epoch)",
  "error NotNext(uint64 expected)",
  "error TooEarly()",
  "error AlreadyPublished()",
  "error ScoresNotReady()",
  "error NotReserved(bytes name)",
]);

/** The error viem raises when a call reverts with a custom error. */
function revert(errorName: "NotNext" | "TooEarly" | "AlreadyPublished" | "ScoresNotReady" | "NotReserved") {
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

test("gas is the estimate plus half, never above the transaction limit", () => {
  assert.equal(MAX_TX_GAS, 16_777_216n);
  assert.equal(gasLimit(100_000n), 150_000n);
  assert.equal(gasLimit(11_184_810n), 16_777_215n);
  assert.equal(gasLimit(12_000_000n), MAX_TX_GAS);
});

test("liveness lapses when nothing succeeds, and returns when something does", () => {
  let time = 0;
  const health = liveness(() => time, 120);
  time = 119;
  assert.ok(health.alive());
  time = 120;
  assert.equal(health.alive(), false);
  health.beat();
  assert.ok(health.alive());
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
  assert.deepEqual(await tick(chain, ["a", "b"]), { closed: [], published: [], failed: [] });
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
  assert.deepEqual(await tick(late.chain, ["a"]), { closed: [], published: [], failed: [] });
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
