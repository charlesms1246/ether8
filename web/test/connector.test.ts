// The auction page's MCP client: a tools/call on /mcp, its structured content, refusals and bad answers.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ConnectorRefused, ConnectorUnavailable, checkEligibility, prepareBid, prepareExitAndClaim } from "../lib/connector.ts";

const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
});

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
let sent: { url: string; body: { method: string; params: { name: string; arguments: Record<string, unknown> } }; accept: string | null } | null = null;

/** Answers every call with the tool result `structured`, as the connector does in JSON mode. */
function answer(structured: Record<string, unknown>, { sse = false, status = 200 } = {}) {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = { url, body: JSON.parse(String(init.body)), accept: new Headers(init.headers).get("accept") };
    const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: structured, isError: structured.status === "refused" } });
    return new Response(sse ? `event: message\ndata: ${msg}\n\n` : msg, { status, headers: { "content-type": sse ? "text/event-stream" : "application/json" } });
  }) as typeof fetch;
}

test("check_eligibility is a tools/call on /mcp with the connector's field names", async () => {
  answer({ status: "ok", intent: "swap-eth-usd", auction: B, saleEpoch: "7", eligible: false, amount: "5000000", checks: [{ check: "probation", ok: false, reason: "in probation until epoch 9; it is epoch 7" }, { check: "score_floor", ok: true, reason: "met" }] });
  const e = await checkEligibility({ intent: "swap-eth-usd", provider: A, bidder: B, amount: "5000000" });
  assert.equal(sent!.url, "/mcp");
  assert.equal(sent!.accept, "application/json, text/event-stream");
  assert.equal(sent!.body.method, "tools/call");
  assert.deepEqual(sent!.body.params, { name: "check_eligibility", arguments: { intent: "swap-eth-usd", provider: A, bidder: B, amount: "5000000" } });
  assert.equal(e.eligible, false);
  assert.deepEqual(e.checks.map((c) => [c.check, c.ok]), [["probation", false], ["score_floor", true]]);
});

test("prepare_bid returns the steps with the value as a bigint, read from an event stream too", async () => {
  answer({ status: "ok", bid: { maxPrice: "0.0125" }, steps: [{ description: "approve", to: A, value: "0", data: "0x095ea7b3", chainId: 11155111 }, { description: "submit", to: B, value: "0", data: "0xabcdef" }] }, { sse: true });
  const r = await prepareBid({ intent: "swap-eth-usd", bidder: B, owner: A, amount: "5000000", maxPrice: " 0.0125 " });
  assert.deepEqual(sent!.body.params.arguments, { intent: "swap-eth-usd", bidder: B, owner: A, amount: "5000000", maxPrice: "0.0125" });
  assert.deepEqual(r.steps.map((s) => [s.to, s.data, s.value]), [[A, "0x095ea7b3", 0n], [B, "0xabcdef", 0n]]);
  assert.equal(r.maxPrice, "0.0125");
});

test("a refusal is thrown as given, with the failing checks", async () => {
  answer({ status: "refused", code: "not_eligible", reason: "the eligibility hook would turn this bid away", checks: [{ check: "probation", ok: false, reason: "in probation" }], passed: ["min_bid"] });
  await assert.rejects(prepareBid({ intent: "x", bidder: B, owner: A, amount: "1", maxPrice: "1" }), (e: unknown) => {
    assert.ok(e instanceof ConnectorRefused);
    assert.equal(e.code, "not_eligible");
    assert.equal(e.reason, "the eligibility hook would turn this bid away");
    assert.deepEqual(e.checks, [{ check: "probation", ok: false, reason: "in probation" }]);
    return true;
  });
});

test("prepare_exit_and_claim sends no owner, and a malformed step or an HTTP error is unavailable", async () => {
  answer({ status: "ok", ready: false, steps: [{ description: "checkpoint", to: B, value: "0", data: "0xc2c4c5c1" }], note: "send this, then call again" });
  const r = await prepareExitAndClaim({ intent: "x", bidId: "3", saleEpoch: "7" });
  assert.deepEqual(sent!.body.params, { name: "prepare_exit_and_claim", arguments: { intent: "x", bidId: "3", saleEpoch: "7" } });
  assert.equal(r.ready, false);

  answer({ status: "ok", steps: [{ to: "0x12", value: "0", data: "0x" }] });
  await assert.rejects(prepareExitAndClaim({ intent: "x", bidId: "3" }), ConnectorUnavailable);

  globalThis.fetch = (async () => new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "too many requests" }, id: null }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(checkEligibility({ intent: "x", provider: A, bidder: B }), /too many requests/);
});
