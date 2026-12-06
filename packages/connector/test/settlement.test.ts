// prepare_settlement: each action in each state of an order, the windows read from the record, and
// the signatures a release needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, decodeFunctionData, getAddress, keccak256, stringToHex } from "viem";
import { hookExtra } from "../src/abi.ts";
import { HOOK, a, connector, discovery, world } from "./fake.ts";

const ORDER: Hex = keccak256(stringToHex("order"));
const BUYER = a(0xb0b);
const PROVIDER = a(0xa11ce);
const RESPONSE: Hex = keccak256(stringToHex("the answer"));
const SIG: Hex = `0x${"ab".repeat(65)}`;
const T0 = 1_800_000_000;
const record = { buyer: BUYER, provider: PROVIDER, price: 10_000, fee: 1_000, pool: 1, due: T0 + 120, window: 600, requestHash: keccak256(stringToHex("req")) };

/** An order in `status` (0 none … 6 burned), with its one stored time, at chain time `now`. */
function order(status: number, time: number, now: number) {
  const w = world();
  discovery(w);
  w.timestamp = BigInt(now);
  w.logs = ({ args }) => ((args as { orderId: Hex })?.orderId === ORDER ? [{ args: { record } }] : []);
  w.at(HOOK, "orderState", [status, time]);
  return w;
}
const run = async (w: ReturnType<typeof world>, input: Record<string, unknown>) =>
  (await connector(w).call("prepare_settlement", { orderId: ORDER, ...input })).structuredContent as Record<string, any>;

test("an order that was never opened is unknown", async () => {
  const w = order(1, 0, T0);
  w.logs = () => [];
  assert.equal((await run(w, { action: "status" })).code, "unknown_order");
  assert.equal((await run(w, { action: "status", orderId: "0x12" })).code, "bad_input");
});

test("status says where the order stands and what comes next, with the windows", async () => {
  const open = await run(order(1, 0, T0 + 10), { action: "status" });
  assert.equal(open.orderStatus, "open");
  assert.equal(open.deliverBefore, new Date((T0 + 120) * 1000).toISOString());
  assert.match(open.next[0], /can deliver until/);
  assert.match((await run(order(1, 0, T0 + 500), { action: "status" })).next[0], /refund is open/);
  const delivered = await run(order(2, T0 + 50, T0 + 100), { action: "status" });
  assert.equal(delivered.disputableUntil, new Date((T0 + 650) * 1000).toISOString());
  assert.match(delivered.next[0], /release.*dispute/);
  assert.match((await run(order(2, T0 + 50, T0 + 900), { action: "status" })).next[0], /claim pays/);
  assert.match((await run(order(4, 0, T0), { action: "status" })).next[0], /released/);
});

test("deliver: only an open order, before the window ends, with the provider's signature over this response", async () => {
  assert.equal((await run(order(1, 0, T0 + 120), { action: "deliver", responseHash: RESPONSE, providerSignature: SIG })).code, "window_closed");
  assert.equal((await run(order(2, 0, T0), { action: "deliver", responseHash: RESPONSE, providerSignature: SIG })).code, "window_closed");
  const w = order(1, 0, T0 + 10);
  assert.equal((await run(w, { action: "deliver" })).code, "needs_response");
  const needs = await run(w, { action: "deliver", responseHash: RESPONSE });
  assert.equal(needs.ready, false);
  assert.equal(needs.needs, "providerSignature");
  assert.equal(needs.signer, getAddress(PROVIDER), "the provider is the one to sign");
  assert.deepEqual(needs.typedData.message, { orderId: ORDER, requestHash: record.requestHash, responseHash: RESPONSE });
  assert.equal(needs.typedData.domain.verifyingContract, HOOK);
  assert.ok(needs.typedData.types.EIP712Domain);

  w.verified = false;
  assert.equal((await run(w, { action: "deliver", responseHash: RESPONSE, providerSignature: SIG })).code, "bad_signature");
  w.verified = true;
  const ready = await run(w, { action: "deliver", responseHash: RESPONSE, providerSignature: SIG });
  assert.equal(ready.ready, true);
  const call = decodeFunctionData({ abi: hookExtra, data: ready.transaction.data });
  assert.equal(call.functionName, "deliver");
  assert.equal(call.args![0], ORDER);
  assert.equal(call.args![2], RESPONSE);
  assert.equal(ready.transaction.to, HOOK);
  assert.equal(ready.transaction.value, "0");
});

test("release: a delivered or disputed order, and both receipt signatures, each checked", async () => {
  assert.equal((await run(order(1, 0, T0), { action: "release", responseHash: RESPONSE })).code, "window_closed");
  assert.equal((await run(order(4, 0, T0), { action: "release", responseHash: RESPONSE })).code, "window_closed");
  const w = order(2, T0 + 50, T0 + 100);
  assert.equal((await run(w, { action: "release" })).code, "needs_response");
  const forBuyer = await run(w, { action: "release", responseHash: RESPONSE });
  assert.equal(forBuyer.needs, "buyerSignature");
  assert.equal(forBuyer.signer, getAddress(BUYER), "the buyer is the one to sign");
  assert.equal((await run(w, { action: "release", responseHash: RESPONSE, buyerSignature: SIG })).needs, "providerSignature");
  w.verified = false;
  const bad = await run(w, { action: "release", responseHash: RESPONSE, buyerSignature: SIG, providerSignature: SIG });
  assert.equal(bad.code, "bad_signature");
  w.verified = true;
  const ready = await run(w, { action: "release", responseHash: RESPONSE, buyerSignature: SIG, providerSignature: SIG });
  assert.equal(decodeFunctionData({ abi: hookExtra, data: ready.transaction.data }).functionName, "release");
  // a disputed order can still be released, by a receipt both signed
  assert.equal((await run(order(3, T0 + 60, T0 + 100), { action: "release", responseHash: RESPONSE, buyerSignature: SIG, providerSignature: SIG })).ready, true);
});

test("claim: only after the challenge window of a delivered order", async () => {
  assert.equal((await run(order(1, 0, T0), { action: "claim" })).code, "window_closed");
  const early = await run(order(2, T0 + 50, T0 + 650), { action: "claim" });
  assert.equal(early.code, "window_closed");
  assert.equal(early.opensAt, new Date((T0 + 651) * 1000).toISOString());
  const ready = await run(order(2, T0 + 50, T0 + 651), { action: "claim" });
  assert.equal(decodeFunctionData({ abi: hookExtra, data: ready.transaction.data }).functionName, "claimAfterWindow");
});

test("dispute: a delivered order, inside the window, from the buyer, with the burn said plainly", async () => {
  assert.equal((await run(order(1, 0, T0), { action: "dispute" })).code, "window_closed");
  assert.equal((await run(order(2, T0 + 50, T0 + 651), { action: "dispute" })).code, "window_closed");
  const w = order(2, T0 + 50, T0 + 650);
  assert.equal((await run(w, { action: "dispute", sender: a(0x999) })).code, "not_the_buyer");
  const ready = await run(w, { action: "dispute", sender: BUYER });
  assert.equal(ready.ready, true);
  assert.match(ready.warning, /burns the price/);
  assert.equal(decodeFunctionData({ abi: hookExtra, data: ready.transaction.data }).functionName, "dispute");
});

test("resolve: only a disputed order, after its window", async () => {
  assert.equal((await run(order(2, T0, T0 + 9_999), { action: "resolve" })).code, "window_closed");
  assert.equal((await run(order(3, T0 + 60, T0 + 660), { action: "resolve" })).code, "window_closed");
  const ready = await run(order(3, T0 + 60, T0 + 661), { action: "resolve" });
  assert.equal(decodeFunctionData({ abi: hookExtra, data: ready.transaction.data }).functionName, "resolveDispute");
  assert.match(ready.warning, /burns/);
});

test("refund: only an open order, after its due time", async () => {
  assert.equal((await run(order(2, T0, T0 + 9_999), { action: "refund" })).code, "window_closed");
  const early = await run(order(1, 0, T0 + 120), { action: "refund" });
  assert.equal(early.code, "window_closed");
  assert.equal(early.opensAt, new Date((T0 + 121) * 1000).toISOString());
  const ready = await run(order(1, 0, T0 + 121), { action: "refund" });
  assert.equal(decodeFunctionData({ abi: hookExtra, data: ready.transaction.data }).functionName, "refund");
  assert.equal(ready.transaction.to, HOOK);
});
