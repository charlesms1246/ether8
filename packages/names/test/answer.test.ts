import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAnswer } from "../src/answer.ts";

const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`;
const live = { status: "live", root: "ether8.eth", validUntil: word(1000n) };

test("usable until validUntil, then refused", () => {
  assert.deepEqual(checkAnswer(live, 999n), { usable: true, reResolveAt: 1000n });
  assert.deepEqual(checkAnswer(live, 1000n), { usable: false, reason: "expired" });
  assert.deepEqual(checkAnswer(live, 5000n), { usable: false, reason: "expired" });
});

test("refused without a live status, the pinned root and a well-formed validity", () => {
  const reason = (record: Parameters<typeof checkAnswer>[0]) => {
    const answer = checkAnswer(record, 1n);
    return answer.usable ? "usable" : answer.reason;
  };
  assert.equal(reason({}), "not_live");
  assert.equal(reason({ ...live, status: "pending" }), "not_live");
  assert.equal(reason({ ...live, status: "unresolved" }), "not_live");
  assert.equal(reason({ ...live, root: "ether9.eth" }), "untrusted_root");
  assert.equal(reason({ ...live, root: undefined }), "untrusted_root");
  for (const validUntil of [undefined, "0x", "0x03e8", word(1n << 64n), `${word(1000n)}00`]) {
    assert.equal(reason({ ...live, validUntil }), "no_validity", String(validUntil));
  }
});
