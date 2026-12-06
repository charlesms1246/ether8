import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError, diffToAccess, mergeAccesses, normalise, rpcBalSource } from "../src/bal.ts";

const A = "0x00000000000000000000000000000000000000aa";
const w = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

test("the node's list is normalised: padded keys, numeric indexes, lower-case addresses", () => {
  const [e] = normalise([
    {
      address: "0x00000000000000000000000000000000000000AA",
      storageChanges: [{ key: "0x2", changes: [{ index: "0x2c", value: "0x1" }] }],
      storageReads: ["0x5"],
      codeChanges: [{ index: "0x3", code: "0x60FF" }],
    },
  ]);
  assert.equal(e.address, A);
  assert.deepEqual(e.storageChanges, [{ slot: w(2), changes: [{ index: 44, value: w(1) }] }]);
  assert.deepEqual(e.storageReads, [w(5)]);
  assert.deepEqual(e.codeChanges, [{ index: 3, code: "0x60ff" }]);
});

test("a prestate diff gives writes, zeroed slots, created code and reads", () => {
  const out = diffToAccess(
    {
      pre: { [A]: { code: "0x", storage: { [w(1)]: w(7), [w(2)]: w(9) } } },
      post: { [A]: { code: "0x6000", storage: { [w(1)]: w(8) } } },
    },
    5,
    { [A]: { storage: { [w(1)]: w(7), [w(2)]: w(9), [w(3)]: w(4) } } },
  );
  const e = out.get(A)!;
  assert.deepEqual(e.storageChanges, [
    { slot: w(1), changes: [{ index: 5, value: w(8) }] },
    // in pre, missing from post: set to zero
    { slot: w(2), changes: [{ index: 5, value: w(0) }] },
  ]);
  assert.deepEqual(e.codeChanges, [{ index: 5, code: "0x6000" }]);
  assert.deepEqual(e.storageReads, [w(3)]);
});

test("an account only in pre was not changed", () => {
  assert.equal(diffToAccess({ pre: { [A]: { storage: { [w(1)]: w(1) } } }, post: {} }, 1).size, 0);
});

test("per-transaction accesses merge in order, and a written slot is no read", () => {
  const t1 = diffToAccess({ pre: {}, post: { [A]: { storage: { [w(1)]: w(1) } } } }, 1, { [A]: { storage: { [w(2)]: w(0) } } });
  const t2 = diffToAccess({ pre: { [A]: { storage: { [w(1)]: w(1) } } }, post: { [A]: { storage: { [w(1)]: w(2) } } } }, 2, {
    [A]: { storage: { [w(1)]: w(1) } },
  });
  const [e] = mergeAccesses([t1, t2]);
  assert.deepEqual(e.storageChanges[0].changes, [
    { index: 1, value: w(1) },
    { index: 2, value: w(2) },
  ]);
  assert.deepEqual(e.storageReads, [w(2)]);
});

test("the rpc source retries backends without the method and lagging ones, not other errors", async () => {
  const replies: unknown[] = [new RpcError(-32601, "no method"), new RpcError(-32601, "no method"), null, [{ address: A }]];
  const source = rpcBalSource(async () => {
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  }, 5, 1);
  const bal = await source.get(1n);
  assert.equal(bal.length, 1);
  assert.equal(replies.length, 0);

  const failing = rpcBalSource(async () => {
    throw new RpcError(-32602, "invalid params");
  });
  await assert.rejects(failing.get(1n), /invalid params/);
});
