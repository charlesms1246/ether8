// Serving routed orders, with the chain and the quote faked.
import assert from "node:assert/strict";
import { type AddressInfo } from "node:net";
import { test } from "node:test";
import { type Address, type Hex, keccak256, toHex, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Order, type Orders, type Record, type Status, delivery, respond } from "../src/deliver.ts";
import { NoQuote, type Quote } from "../src/quote.ts";
import { providerServer } from "../src/server.ts";
import { watcher } from "../src/watch.ts";

const account = privateKeyToAccount(generatePrivateKey());
const hook: Address = "0x5555555555555555555555555555555555555555";
const id = (n: number) => toHex(n, { size: 32 });
const requestFor = (amountInWei = "5") =>
  toHex(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "quote_swap", arguments: { amountInWei } } }));

/** A quote that says which block it was read at. */
const quote = async (amountIn: bigint, block: bigint): Promise<Quote> => ({
  tokenIn: "ETH",
  tokenOut: hook,
  amountInWei: String(amountIn),
  amountOut: String(amountIn * block),
  poolFee: 500,
  blockNumber: String(block),
});

function world(overrides: Partial<Record> = {}, request: Hex = requestFor()) {
  const record: Record = {
    buyer: "0x1111111111111111111111111111111111111111",
    provider: account.address,
    price: 10_000,
    fee: 1000,
    pool: 1,
    due: 1120,
    window: 600,
    requestHash: keccak256(request),
    ...overrides,
  };
  const state = {
    order: { record, request, block: 100n } as Order,
    head: 102n,
    status: "open" as Status,
    time: 1000,
    deliveredAt: 0,
    delivered: null as Hex | null,
    sends: [] as { responseHash: Hex; signature: Hex }[],
    failSend: false,
  };
  const orders: Orders = {
    find: async (orderId) => (orderId === id(1) ? state.order : null),
    head: async () => state.head,
    state: async () => ({ status: state.status, time: state.deliveredAt }),
    delivered: async () => state.delivered,
    now: async () => state.time,
    deliver: async (_, __, responseHash, signature) => {
      if (state.failSend) throw new Error("not sent");
      state.sends.push({ responseHash, signature });
    },
  };
  const make = (q = quote) => delivery({ label: "alpha", account, chainId: 11155111, hook, orders, quote: q, reuse: 0 });
  return { state, orders, make, deliver: make() };
}

const served = (result: Awaited<ReturnType<ReturnType<typeof delivery>>>) => {
  assert.equal(result.kind, "served", JSON.stringify(result));
  return result as Extract<typeof result, { kind: "served" }>;
};

test("an open order is answered as of its opening block, signed and delivered", async () => {
  const { state, deliver } = world();
  const result = served(await deliver(id(1)));
  const body = JSON.parse(result.response);
  assert.equal(body.id, 7);
  assert.deepEqual(body.result.structuredContent, await quote(5n, 100n));
  assert.equal(result.responseHash, keccak256(toHex(result.response)));
  assert.deepEqual(state.sends, [{ responseHash: result.responseHash, signature: result.providerSignature }]);
  assert.ok(
    await verifyTypedData({
      address: account.address,
      domain: { name: "Ether8 RouteHook", version: "1", chainId: 11155111, verifyingContract: hook },
      types: {
        Receipt: [
          { name: "orderId", type: "bytes32" },
          { name: "requestHash", type: "bytes32" },
          { name: "responseHash", type: "bytes32" },
        ],
      },
      primaryType: "Receipt",
      message: { orderId: id(1), requestHash: state.order.record.requestHash, responseHash: result.responseHash },
      signature: result.providerSignature,
    }),
  );
});

test("the same order gives the same bytes and signature after a restart", async () => {
  const { state, make } = world();
  const first = served(await make()(id(1)));
  state.head = 500n;
  const again = served(await make()(id(1)));
  assert.deepEqual([again.response, again.providerSignature], [first.response, first.providerSignature]);
});

test("callers at once share one delivery, and it is not resent while it can still be mined", async () => {
  const { state, deliver } = world();
  const results = await Promise.all([deliver(id(1)), deliver(id(1)), deliver(id(1))]);
  results.forEach(served);
  served(await deliver(id(1)));
  assert.equal(state.sends.length, 1);
});

test("a send that failed is tried again", async () => {
  const { state, deliver } = world();
  state.failSend = true;
  await assert.rejects(deliver(id(1)), /not sent/);
  state.failSend = false;
  served(await deliver(id(1)));
  assert.equal(state.sends.length, 1);
});

test("nothing is signed before the opening block is confirmed", async () => {
  const { state, deliver } = world();
  state.head = 101n;
  assert.deepEqual(await deliver(id(1)), { kind: "early" });
  state.head = 102n;
  state.status = "none"; // a node behind the one that answered for the logs
  assert.deepEqual(await deliver(id(1)), { kind: "early" });
  assert.equal(state.sends.length, 0);
});

test("orders of others, unknown ids, refunded and overdue orders get nothing signed", async () => {
  assert.deepEqual(await world().deliver(id(2)), { kind: "unknown" });
  assert.deepEqual(await world({ provider: hook }).deliver(id(1)), { kind: "unknown" });
  assert.equal((await world({ requestHash: id(9) }).deliver(id(1))).kind, "closed");
  const late = world();
  late.state.time = 1120;
  assert.deepEqual(await late.deliver(id(1)), { kind: "closed", reason: "past due" });
  const refunded = world();
  refunded.state.status = "refunded";
  assert.deepEqual(await refunded.deliver(id(1)), { kind: "closed", reason: "refunded" });
  assert.equal(late.state.sends.length + refunded.state.sends.length, 0);
});

test("after a delivery only the delivered response is signed", async () => {
  const { state, make, deliver } = world();
  const first = served(await deliver(id(1)));
  state.status = "delivered";
  state.delivered = first.responseHash;
  state.time = 5000;
  assert.equal(served(await make()(id(1))).providerSignature, first.providerSignature);
  // a node that answers differently for that block, as a pruned or reorganised one might
  const other = make(async (amountIn, block) => quote(amountIn + 1n, block));
  assert.deepEqual(await other(id(1)), { kind: "closed", reason: "delivered with another response" });
  state.delivered = null;
  assert.deepEqual(await make()(id(1)), { kind: "closed", reason: "delivery not found" });
  assert.equal(state.sends.length, 1);
});

test("a running provider never signs a second response, wherever the order moves", async () => {
  const { state, deliver } = world();
  served(await deliver(id(1)));
  state.order = { ...state.order, block: 101n };
  state.head = 103n;
  assert.deepEqual(await deliver(id(1)), { kind: "closed", reason: "another response was already signed" });
  assert.equal(state.sends.length, 1);
});

test("every request gets an answer, and only the node's silence does not", async () => {
  const failing = (error: Error) => async () => {
    throw error;
  };
  const answer = async (request: string | Hex, q: typeof quote = quote) =>
    JSON.parse(await respond("alpha", request as Hex, 100n, q));
  assert.equal((await answer(toHex("not json"))).error.code, -32700);
  assert.equal((await answer(toHex('{"jsonrpc":"2.0","method":"notifications/initialized"}'))).error.code, -32600);
  assert.equal((await answer(toHex('{"jsonrpc":"2.0","id":1,"method":"initialize"}'))).result.serverInfo.name, "ether8-alpha");
  assert.equal((await answer(requestFor("0"))).error.code, -32602);
  assert.equal((await answer(requestFor(), failing(new NoQuote()))).error.code, -32000);
  await assert.rejects(answer(requestFor(), failing(new Error("rpc down"))), /rpc down/);
});

test("the order endpoint answers for each outcome, and is absent without a hook", async () => {
  const { state, deliver } = world();
  const options = {
    label: "alpha",
    account,
    chainId: 11155111,
    requirements: {} as never,
    settlement: {} as never,
    quote: async () => quote(1n, 1n),
    replayMs: 1000,
    dropMs: 1000,
  };
  const start = async (server: ReturnType<typeof providerServer>) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      ask: async (path: string, method = "POST") => {
        const response = await fetch(origin + path, { method });
        return { status: response.status, body: await response.json() };
      },
      close: () => server.close(),
    };
  };
  const server = await start(providerServer({ ...options, deliver }));
  const path = `/agents/alpha/orders/${id(1)}`;
  state.head = 100n;
  assert.equal((await server.ask(path)).status, 425);
  state.head = 102n;
  const reply = await server.ask(path);
  assert.equal(reply.status, 200);
  assert.deepEqual(Object.keys(reply.body).sort(), ["providerSignature", "response", "responseHash", "status"]);
  state.status = "refunded";
  assert.deepEqual(await server.ask(path), { status: 409, body: { error: "refunded" } });
  assert.equal((await server.ask(`/agents/alpha/orders/${id(2)}`)).status, 404);
  assert.equal((await server.ask("/agents/alpha/orders/0x12")).status, 404);
  assert.equal((await server.ask(path, "GET")).status, 405);
  server.close();

  const bare = await start(providerServer(options));
  assert.equal((await bare.ask(path)).status, 404);
  bare.close();
});

test("the watcher delivers what is routed and claims after the window, once", async () => {
  const { state, orders, deliver } = world();
  const claims: Hex[] = [];
  const asked: [bigint, bigint][] = [];
  const tick = watcher({
    orders,
    deliveries: new Map([[account.address, deliver]]),
    routed: async (from, to) => {
      asked.push([from, to]);
      return [{ orderId: id(1), provider: account.address }];
    },
    claim: async (orderId) => void claims.push(orderId),
    report: () => {},
    start: 90n,
  });
  await tick();
  assert.equal(state.sends.length, 1);
  state.status = "delivered";
  state.deliveredAt = 1010;
  state.delivered = state.sends[0].responseHash;
  state.time = 1610; // the window's last second
  await tick();
  assert.deepEqual(claims, []);
  state.time = 1611;
  await tick();
  await tick();
  assert.deepEqual(claims, [id(1)]);
  assert.equal(state.sends.length, 1);
  // a few blocks are read again each time
  assert.deepEqual(asked[0], [90n, 102n]);
  assert.deepEqual(asked[1], [97n, 102n]);
});

test("what was found about an order is reused for a while, an unknown id too", async () => {
  let searches = 0;
  const { orders, state } = world();
  const counting: Orders = { ...orders, find: async (orderId) => (searches++, orders.find(orderId)) };
  const deliver = delivery({ label: "alpha", account, chainId: 11155111, hook, orders: counting, quote });
  // reuse is on here: it is the default
  for (let i = 0; i < 5; i++) assert.deepEqual(await deliver(id(2)), { kind: "unknown" });
  assert.equal(searches, 1);
  // an order that was not seen yet is looked for again within seconds, not a minute
  const later = delivery({ label: "alpha", account, chainId: 11155111, hook, orders: { ...orders, find: async () => null }, quote });
  assert.deepEqual(await later(id(1)), { kind: "unknown" });
  for (let i = 0; i < 5; i++) served(await deliver(id(1)));
  assert.equal(searches, 2);
  assert.equal(state.sends.length, 1);
});

test("order requests past the cap are told to come back", async () => {
  const { state, deliver } = world();
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  const slow = async (orderId: Hex) => (await held, deliver(orderId));
  const server = providerServer({
    label: "alpha",
    account,
    chainId: 11155111,
    requirements: {} as never,
    settlement: {} as never,
    quote: async () => quote(1n, 1n),
    replayMs: 1000,
    dropMs: 1000,
    deliver: slow,
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const asks = Array.from({ length: 20 }, (_, i) => fetch(`${origin}/agents/alpha/orders/${id(100 + i)}`, { method: "POST" }));
  await new Promise((done) => setTimeout(done, 100));
  release();
  const statuses = (await Promise.all(asks)).map((r) => r.status).sort();
  assert.equal(statuses.filter((s) => s === 429).length, 4);
  server.close();
  void state;
});

test("with reuse off every call asks the chain, and an unknown order is asked again once its short wait is over", async () => {
  const { orders } = world();
  let searches = 0;
  const counting: Orders = { ...orders, find: async () => (searches++, null) };
  const off = delivery({ label: "alpha", account, chainId: 11155111, hook, orders: counting, quote, reuse: 0 });
  await off(id(1));
  await off(id(1));
  assert.equal(searches, 2);

  searches = 0;
  // 5 s of the default, scaled to 20 ms
  const brief = delivery({ label: "alpha", account, chainId: 11155111, hook, orders: counting, quote, reuse: 0.004 });
  await brief(id(1));
  await brief(id(1));
  assert.equal(searches, 1);
  await new Promise((done) => setTimeout(done, 40));
  await brief(id(1));
  assert.equal(searches, 2);
});
