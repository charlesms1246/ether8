// Fetching a routed order's answer from a local stand-in for the provider. No chain.
import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { after, test } from "node:test";
import { type Address, type Hex, keccak256, stringToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { type Record, fetchDelivery, orderUrl, signReceipt } from "../src/buy.ts";

const provider = privateKeyToAccount(generatePrivateKey());
const hook: Address = "0x5555555555555555555555555555555555555555";
const orderId = keccak256(stringToHex("an order"));
const record: Record = {
  buyer: "0x1111111111111111111111111111111111111111",
  provider: provider.address,
  price: 10_000n,
  fee: 1000n,
  pool: 1,
  due: 1,
  window: 600,
  requestHash: keccak256(stringToHex("the request")),
};
const response = '{"jsonrpc":"2.0","id":1,"result":{"amountOut":"7 €"}}';

const servers: ReturnType<typeof createServer>[] = [];
after(() => servers.forEach((s) => s.close()));
async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/agents/alpha/mcp`;
}
const reply = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const signed = (over: Partial<{ orderId: Hex; record: Record; response: string; account: typeof provider }> = {}) =>
  signReceipt({
    chain: sepolia,
    account: over.account ?? provider,
    hook,
    orderId: over.orderId ?? orderId,
    record: over.record ?? record,
    responseHash: keccak256(stringToHex(over.response ?? response)),
  });
const fetchFrom = (endpoint: string, waitMs?: number) =>
  fetchDelivery({ endpoint, chain: sepolia, hook, orderId, record, waitMs });

test("the answer is asked for under the order's id and returned once its signature holds", async () => {
  const asked: string[] = [];
  const providerSignature = await signed();
  const endpoint = await serve((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    reply(res, 200, { response, responseHash: "0x00", providerSignature, status: "open" });
  });
  const fetched = await fetchFrom(endpoint);
  // the hash is computed here, not taken from the provider
  assert.deepEqual(fetched, { response, responseHash: keccak256(stringToHex(response)), providerSignature });
  assert.deepEqual(asked, [`POST /agents/alpha/orders/${orderId}`]);
});

test("a signature over another response, order, request or by another key is refused", async () => {
  const other = privateKeyToAccount(generatePrivateKey());
  for (const providerSignature of [
    await signed({ response: `${response} ` }),
    await signed({ orderId: keccak256("0x01") }),
    await signed({ record: { ...record, requestHash: keccak256("0x01") } }),
    await signed({ account: other }),
  ]) {
    const endpoint = await serve((_, res) => reply(res, 200, { response, providerSignature }));
    await assert.rejects(fetchFrom(endpoint), /does not match/);
  }
});

test("too early is asked again, a refusal is not", async () => {
  const providerSignature = await signed();
  let calls = 0;
  const early = await serve((_, res) =>
    ++calls === 1 ? reply(res, 425, { error: "too early" }) : reply(res, 200, { response, providerSignature }),
  );
  assert.equal((await fetchFrom(early)).response, response);
  assert.equal(calls, 2);

  let refusals = 0;
  const closed = await serve((_, res) => {
    refusals++;
    reply(res, 409, { error: "refunded" });
  });
  await assert.rejects(fetchFrom(closed), /409.*refunded/);
  assert.equal(refusals, 1);
  const never = await serve((_, res) => reply(res, 425, { error: "too early" }));
  await assert.rejects(fetchFrom(never, 0), /425/);
});

test("redirects, oversized answers and odd endpoints are refused", async () => {
  const redirect = await serve((_, res) => {
    res.writeHead(307, { location: "http://127.0.0.1:1/" });
    res.end();
  });
  await assert.rejects(fetchFrom(redirect));
  const huge = await serve((_, res) => reply(res, 200, { response: "x".repeat(80_000) }));
  await assert.rejects(fetchFrom(huge), /too large/);
  assert.throws(() => orderUrl("https://example.org/agents/alpha", orderId), /\/mcp/);
  assert.throws(() => orderUrl("http://example.org/a/mcp", orderId), /https/);
  assert.equal(orderUrl("https://example.org/a/mcp", "0xABC" as Hex), "https://example.org/a/orders/0xabc");
});
