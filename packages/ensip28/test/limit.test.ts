// A list of accounts longer than the cap is refused whole, before any chain call.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { type AccountChain, MAX_ACCOUNTS, verifyAll } from "../src/verify.ts";

const CTX = { recordsChainId: 1n, node: `0x${"11".repeat(32)}` as Hex, accountChainId: 1n, now: 1_800_000_000n };
const listing = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ account: `0x${(i + 1).toString(16).padStart(40, "0")}` as Address, record: "0x" as Hex }));

function counting() {
  const calls = { code: 0, signature: 0 };
  const chain: AccountChain = {
    chainId: 1n,
    hasCode: async () => (calls.code++, false),
    isValidSignature: async () => (calls.signature++, "other"),
  };
  return { chain, calls };
}

test("a list over the cap is refused before any account is checked", async () => {
  const { chain, calls } = counting();
  await assert.rejects(verifyAll(chain, CTX, listing(MAX_ACCOUNTS + 1)), RangeError);
  assert.deepEqual(calls, { code: 0, signature: 0 });
});

test("a list at the cap is still judged account by account", async () => {
  const { chain } = counting();
  const verdicts = await verifyAll(chain, CTX, listing(MAX_ACCOUNTS));
  assert.equal(verdicts.length, MAX_ACCOUNTS);
  assert.ok(verdicts.every((v) => !v.verified && v.reason === "no_record"));
});
