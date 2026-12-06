// A scripted node: no chain needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, toHex } from "viem";
import { type Receipt, createNonceQueue, createSender } from "../src/sender.ts";

const tick = () => new Promise<void>((done) => setImmediate(done));
const ok = async (hash: Hex): Promise<Receipt> => ({ transactionHash: hash, status: "success" });
// a transaction hash that remembers its nonce
const hashOf = (nonce: number) => toHex(nonce, { size: 32 });

/** `count` is the node's pending count, which only moves when the test says so. */
function node() {
  const state = { count: 5, broadcast: [] as number[], inFlight: 0, overlap: false };
  const send = createSender(async () => state.count);
  const broadcast = async (nonce: number) => {
    if (state.inFlight++) state.overlap = true;
    await tick();
    state.inFlight--;
    state.broadcast.push(nonce);
    return hashOf(nonce);
  };
  return { state, send, broadcast };
}

test("concurrent sends are broadcast one at a time with consecutive nonces", async () => {
  const { state, send, broadcast } = node();
  const hashes = await Promise.all([1, 2, 3].map(() => send(broadcast, ok)));
  assert.deepEqual(state.broadcast, [5, 6, 7]);
  assert.deepEqual(hashes, [5, 6, 7].map(hashOf));
  assert.equal(state.overlap, false);
});

test("a failed broadcast uses no nonce and does not block the queue", async () => {
  const { state, send, broadcast } = node();
  const results = await Promise.allSettled([
    send(broadcast, ok),
    send(async () => {
      throw new Error("estimate failed");
    }, ok),
    send(broadcast, ok),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(state.broadcast, [5, 6]);
});

test("receipts are awaited in parallel, and one failing does not reuse a live nonce", async () => {
  const { state, send, broadcast } = node();
  let release!: () => void;
  const slow = new Promise<void>((done) => (release = done));
  const held = send(broadcast, async (hash) => {
    await slow;
    return ok(hash);
  });
  // sent while the first still waits for its receipt
  await send(broadcast, ok);
  await assert.rejects(send(broadcast, async () => Promise.reject(new Error("timed out"))), /timed out/);
  state.count = 8; // the node counts all three
  await send(broadcast, ok);
  release();
  await held;
  assert.deepEqual(state.broadcast, [5, 6, 7, 8]);
});

test("after a lost transaction the node's count fills the gap", async () => {
  const { state, send, broadcast } = node();
  await assert.rejects(send(broadcast, async () => Promise.reject(new Error("timed out"))));
  await send(broadcast, ok);
  assert.deepEqual(state.broadcast, [5, 5]);
});

test("a replaced or reverted transaction is a failure", async () => {
  const { send, broadcast } = node();
  await assert.rejects(
    send(broadcast, async () => ({ transactionHash: hashOf(99), status: "success" })),
    /was replaced by/,
  );
  await assert.rejects(send(broadcast, async (hash) => ({ transactionHash: hash, status: "reverted" })), /reverted/);
});

test("a remembered nonce is asked for once, and again after a failed broadcast or a reset", async () => {
  let asked = 0;
  let count = 5;
  const queue = createNonceQueue(
    async () => {
      asked++;
      return count;
    },
    { remember: true },
  );
  const used: number[] = [];
  const broadcast = async (nonce: number) => {
    used.push(nonce);
    return hashOf(nonce);
  };
  await queue.send(broadcast);
  await queue.send(broadcast);
  assert.deepEqual([used, asked], [[5, 6], 1]);

  // a failed broadcast is not repeated: the node may have it
  count = 11;
  let attempts = 0;
  await assert.rejects(
    queue.send(async () => {
      attempts++;
      throw new Error("nonce too low");
    }),
  );
  assert.equal(attempts, 1);
  await queue.send(broadcast);
  assert.deepEqual([used.at(-1), asked], [11, 2]);

  queue.reset();
  count = 3;
  await queue.send(broadcast);
  assert.equal(used.at(-1), 3);
});
