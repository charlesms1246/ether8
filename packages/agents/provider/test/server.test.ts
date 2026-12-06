// The server's rules, with the facilitator and the quote faked. No chain.
import assert from "node:assert/strict";
import { type AddressInfo } from "node:net";
import { after, test } from "node:test";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { type Address, type Hex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RECEIPT_HEADER, readReceipt } from "../src/receipt.ts";
import { type Options, type Outcome, providerServer } from "../src/server.ts";

const account = privateKeyToAccount(generatePrivateKey());
const buyer: Address = "0x1111111111111111111111111111111111111111";
const requirements = {
  scheme: "exact",
  network: "eip155:11155111" as const,
  asset: "0x2222222222222222222222222222222222222222",
  amount: "1000",
  payTo: account.address,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
};
const quoted = { tokenIn: "ETH" as const, tokenOut: buyer, amountInWei: "5", amountOut: "7", poolFee: 100, blockNumber: "1" };

const servers: ReturnType<typeof providerServer>[] = [];
after(() => servers.forEach((s) => s.close()));

async function start(overrides: Partial<Options> = {}) {
  const seen = { verified: 0, submitted: 0, quoted: 0 };
  // transfers stay pending until the test says what became of them
  const chain = new Map<Hex, Outcome>();
  const sent: Hex[] = [];
  const looked: Hex[] = [];
  let lost = 0;
  const spent = new Set<string>();
  const options = { automine: true, failSubmit: false, failOutcome: false };
  // what the test wants to happen while a payment is being verified
  const during: { verify?: (nonce: string) => Promise<void> | void } = {};
  const server = providerServer({
    label: "alpha",
    account,
    chainId: 11155111,
    requirements,
    // payments are {authorization: {nonce}, valid, payer}
    settlement: {
      verify: async (p: any) => {
        seen.verified++;
        await during.verify?.(p.payload.authorization.nonce);
        return p.payload.valid && !spent.has(p.payload.authorization.nonce)
          ? { isValid: true, payer: p.payload.payer }
          : { isValid: false, invalidReason: "bad payment" };
      },
      submit: async (p: any) => {
        if (options.failSubmit) throw new Error("estimate failed");
        seen.submitted++;
        const transaction = toHex(seen.submitted, { size: 32 });
        sent.push(transaction);
        if (options.automine) {
          chain.set(transaction, "success");
          spent.add(p.payload.authorization.nonce);
        }
        return transaction;
      },
      outcome: async (transaction) => {
        // an answer takes a while, as a node's does
        await new Promise((done) => setTimeout(done, 5));
        if (options.failOutcome) throw new Error("rpc down");
        looked.push(transaction);
        return chain.get(transaction) ?? "pending";
      },
      lost: () => void lost++,
    },
    quote: async () => {
      seen.quoted++;
      return quoted;
    },
    replayMs: 60_000,
    dropMs: 60_000,
    ...overrides,
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (message: unknown, headers: Record<string, string> = {}, path = "/agents/alpha/mcp") => {
    const body = typeof message === "string" ? message : JSON.stringify(message);
    const response = await fetch(origin + path, { method: "POST", body, headers });
    return { status: response.status, headers: response.headers, text: await response.text(), body };
  };
  const mine = (index: number, outcome: Outcome = "success") => chain.set(sent[index], outcome);
  return { origin, post, seen, sent, looked, mine, options, during, lost: () => lost };
}

const call = (amountInWei: unknown = "5", id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "quote_swap", arguments: { amountInWei } },
});
const pay = (nonce: string, valid = true, payer: Address = buyer) => ({
  "payment-signature": encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: requirements,
    payload: { authorization: { nonce, from: payer }, valid, payer },
  }),
});

test("MCP handshake and tool listing are free", async () => {
  const { post, seen } = await start();
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(JSON.parse(init.text).result.protocolVersion, "2025-03-26");
  assert.equal(JSON.parse(init.text).result.serverInfo.name, "ether8-alpha");
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(JSON.parse(list.text).result.tools.map((t: any) => t.name), ["quote_swap"]);
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal(seen.verified, 0);
});

test("a call that cannot be served is refused before any payment is asked", async () => {
  const { post, origin, seen } = await start();
  for (const amount of [null, 5, "0", "-1", "1e18", "1000000000000000001"]) {
    const reply = await post(call(amount), pay("x"));
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.text).error.code, -32602, String(amount));
  }
  assert.equal(JSON.parse((await post({ ...call(), params: { name: "other" } })).text).error.code, -32602);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("x".repeat(20_000))).status, 413);
  assert.equal((await post(call(), {}, "/agents/beta/mcp")).status, 404);
  assert.equal((await fetch(`${origin}/agents/alpha/mcp`)).status, 405);
  assert.equal((await fetch(`${origin}/health`)).status, 200);
  assert.equal(seen.verified + seen.submitted + seen.quoted, 0);
});

test("a call is asked to pay, served once paid, and receipted", async () => {
  const { post, seen } = await start();
  const asked = await post(call());
  assert.equal(asked.status, 402);
  assert.deepEqual(decodePaymentRequiredHeader(asked.headers.get("payment-required")!).accepts, [requirements]);
  assert.equal((await post(call(), pay("bad", false))).status, 402);
  assert.equal((await post(call(), { "payment-signature": "!!" })).status, 402);
  assert.equal(seen.submitted, 0);

  const served = await post(call(), pay("n1"));
  assert.equal(served.status, 200);
  assert.deepEqual(JSON.parse(served.text).result.structuredContent, quoted);
  assert.ok(served.headers.get("payment-response"));
  const header = served.headers.get(RECEIPT_HEADER)!;
  const receipt = await readReceipt(header, account.address, 11155111, served.body, served.text);
  assert.deepEqual([receipt?.price, receipt?.status], ["1000", 200]);
  // the receipt is bound to the signer, the chain and both bodies
  assert.equal(await readReceipt(header, buyer, 11155111, served.body, served.text), null);
  assert.equal(await readReceipt(header, account.address, 1, served.body, served.text), null);
  assert.equal(await readReceipt(header, account.address, 11155111, served.body, `${served.text} `), null);
  assert.equal(await readReceipt(header, account.address, 11155111, `${served.body} `, served.text), null);
});

test("a failed quote is receipted and not charged, and the payment can be used again", async () => {
  let fail = true;
  const { post, seen } = await start({
    quote: async () => {
      if (fail) throw new Error("rpc down");
      return quoted;
    },
  });
  const failed = await post(call(), pay("n1"));
  assert.equal(failed.status, 502);
  const receipt = await readReceipt(failed.headers.get(RECEIPT_HEADER)!, account.address, 11155111, failed.body, failed.text);
  assert.deepEqual([receipt?.price, receipt?.status], ["0", 502]);
  assert.equal(seen.submitted, 0);
  fail = false;
  assert.equal((await post(call(), pay("n1"))).status, 200);
  assert.equal(seen.submitted, 1);
});

test("a repeated request gets the same answer and is charged once", async () => {
  const { post, seen } = await start();
  const key = { "idempotency-key": "k1" };
  // identical bytes, twice at once and once later
  const [a, b] = await Promise.all([post(call(), pay("n1")), post(call(), pay("n1"))]);
  const c = await post(call(), pay("n1"));
  assert.equal(a.text, b.text);
  assert.equal(a.text, c.text);
  assert.equal(c.status, 200);
  assert.equal(seen.submitted, 1);

  // signed anew under one Idempotency-Key
  const first = await post(call(), { ...pay("n2"), ...key });
  const again = await post(call(), { ...pay("n3"), ...key });
  assert.equal(again.text, first.text);
  assert.equal(again.headers.get(RECEIPT_HEADER), first.headers.get(RECEIPT_HEADER));
  assert.equal(seen.submitted, 2);

  // another payer cannot read that answer by reusing the key, and a changed request is new
  const other = "0x3333333333333333333333333333333333333333";
  await post(call(), { ...pay("n4", true, other), ...key });
  await post(call("6"), { ...pay("n5"), ...key });
  assert.equal(seen.submitted, 4);
  // a spent payment on a different request buys nothing
  assert.equal((await post(call("9"), pay("n1"))).status, 402);
});

test("a call is answered before its transfer is confirmed, and nothing looks for it until asked", async () => {
  const { post, options, looked, seen } = await start();
  options.automine = false;
  assert.equal((await post(call(), pay("n1"))).status, 200);
  assert.equal(seen.submitted, 1);
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(looked, []);
  // nor does a free or unpaid request
  await post(call());
  await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(looked, []);
});

test("one signed payment buys one broadcast, whatever bodies it comes with", async () => {
  const { post, options, seen } = await start();
  options.automine = false;
  const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => post(call(String(i + 1)), pay("n1"))));
  assert.equal(replies.filter((r) => r.status === 200).length, 1);
  assert.equal(seen.submitted, 1);
  });

const payerNumber = (i: number): Address => `0x${String(i).padStart(40, "0")}`;

test("a payer has one unconfirmed payment at a time", async () => {
  const { post, options, mine, seen } = await start();
  options.automine = false;
  const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => post(call(String(i + 1)), pay(`n${i}`))));
  assert.equal(replies.filter((r) => r.status === 200).length, 1);
  assert.equal(seen.submitted, 1);
  // another payer is not held up
  assert.equal((await post(call(), pay("m1", true, payerNumber(3)))).status, 200);
  assert.equal((await post(call("6"), pay("next"))).status, 402);
  // once mined, the first may pay again
  mine(0);
  assert.equal((await post(call("6"), pay("next"))).status, 200);
});

test("a payer with a transfer outstanding is verified only after its fate is known", async () => {
  const { post, options, looked, mine, during } = await start();
  options.automine = false;
  assert.equal((await post(call(), pay("n1"))).status, 200);
  mine(0);
  const order: number[] = [];
  during.verify = () => void order.push(looked.length);
  assert.equal((await post(call("6"), pay("n2"))).status, 200);
  assert.deepEqual(order, [1]);
});

test("a transfer cleared while the next payment is verified does not let it through", async () => {
  const { post, options, mine, during, seen } = await start();
  options.automine = false;
  assert.equal((await post(call(), pay("n1"))).status, 200);
  // the payer's own look finds nothing yet; another's request then finds it mined, while this
  // one's verification may have read the balance from before
  let release!: () => void;
  let verifying!: () => void;
  const held = new Promise<void>((done) => (release = done));
  const reached = new Promise<void>((done) => (verifying = done));
  during.verify = (nonce) => {
    if (nonce !== "n2") return;
    verifying();
    return held;
  };
  const second = post(call("6"), pay("n2"));
  await reached;
  mine(0);
  assert.equal((await post(call(), pay("m", true, payerNumber(3)))).status, 200);
  release();
  assert.equal((await second).status, 402);
  assert.equal(seen.submitted, 2);
  // asked again, it is served
  during.verify = undefined;
  assert.equal((await post(call("6"), pay("n2"))).status, 200);
});

test("an address is one payer however it is spelt", async () => {
  const { post, options, mine, seen } = await start();
  options.automine = false;
  const lower: Address = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
  const upper = `0x${lower.slice(2).toUpperCase()}` as Address;
  assert.equal((await post(call(), pay("n1", true, lower))).status, 200);
  assert.equal((await post(call("6"), pay("n2", true, upper))).status, 402);
  assert.equal(seen.submitted, 1);
  mine(0, "reverted");
  assert.equal((await post(call("6"), pay("n3", true, upper))).status, 402);
  assert.equal((await post(call("6"), pay("n4", true, lower))).status, 402);
  assert.equal(seen.submitted, 1);
});

test("a request looks up its own payer's transfer and a few of the oldest, no more", async () => {
  const { post, options, sent, looked, mine } = await start();
  options.automine = false;
  for (let i = 1; i <= 6; i++) assert.equal((await post(call(), pay(`n${i}`, true, payerNumber(i)))).status, 200);

  // a newcomer pays for the three oldest only
  looked.length = 0;
  await post(call(), pay("m", true, payerNumber(7)));
  assert.deepEqual(looked, sent.slice(0, 3));

  // a payer far back in the line is still looked up, and freed
  looked.length = 0;
  mine(5);
  assert.equal((await post(call("6"), pay("again", true, payerNumber(6)))).status, 200);
  assert.deepEqual(looked, [sent[5], sent[0], sent[1]]);

  // mined ones leave the line, so it drains
  mine(0);
  mine(1);
  mine(2);
  await post(call(), pay("p", true, payerNumber(8)));
  looked.length = 0;
  await post(call(), pay("q", true, payerNumber(9)));
  assert.deepEqual(looked, [sent[3], sent[4], sent[6]]);
});

test("a transfer that reverts shuts its payer out; one that was never sent does not", async () => {
  const { post, options, mine, seen } = await start();
  options.failSubmit = true;
  assert.equal((await post(call(), pay("n1"))).status, 402);
  options.failSubmit = false;
  options.automine = false;
  // not sent, so the same payment can be offered again
  assert.equal((await post(call(), pay("n1"))).status, 200);
  mine(0, "reverted");
  assert.equal((await post(call("6"), pay("n2"))).status, 402);
  assert.equal(seen.submitted, 1);
});

test("a transfer with no receipt for too long frees the payer but not the payment", async () => {
  const kept = await start();
  kept.options.automine = false;
  assert.equal((await kept.post(call(), pay("n1"))).status, 200);
  assert.equal((await kept.post(call("6"), pay("n2"))).status, 402);
  assert.equal(kept.lost(), 0);

  const { post, options, lost } = await start({ dropMs: 30 });
  options.automine = false;
  assert.equal((await post(call(), pay("n1"))).status, 200);
  await new Promise((done) => setTimeout(done, 40));
  // a node that cannot answer is no evidence of a drop
  options.failOutcome = true;
  assert.equal((await post(call("6"), pay("n2"))).status, 402);
  assert.equal(lost(), 0);
  options.failOutcome = false;
  assert.equal((await post(call("6"), pay("n1"))).status, 402);
  assert.equal(lost(), 1);
  assert.equal((await post(call("6"), pay("n2"))).status, 200);
});

test("cloaking keeps unrecognised payers waiting", async () => {
  const prober: Address = "0x4444444444444444444444444444444444444444";
  const { post } = await start({ cloak: { isProbe: async (p) => p === prober, delayMs: 300 } });
  const timed = async (payer: Address, nonce: string) => {
    const start = performance.now();
    assert.equal((await post(call(), pay(nonce, true, payer))).status, 200);
    return performance.now() - start;
  };
  assert.ok((await timed(prober, "p")) < 200);
  assert.ok((await timed(buyer, "b")) >= 300);
});
