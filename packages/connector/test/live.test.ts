// Against live Sepolia, through the MCP protocol. Opt-in: it runs only with SEPOLIA_RPC_URL,
// ENS_UNIVERSAL_RESOLVER, ROUTE_HOOK, UNIVERSAL_ROUTER and ERC8004_IDENTITY_REGISTRY set (load .env;
// no secret is needed or read). Only the integrity watcher is a stand-in, since none runs for tests:
// it covers every provider and reports no alarm, so the SDK's checks of the providers' records,
// registrations and ENSIP-28 consents are the real ones, read live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buyerContext } from "@ether8/sdk/verify";
import { decodeFunctionData } from "viem";
import { configFromEnv } from "../src/config.ts";
import { ROOT } from "../src/ctx.ts";
import { hookExtra } from "../src/abi.ts";
import { routerAbi } from "@ether8/sdk/buy";
import { createConnector } from "../src/server.ts";

const live = ["SEPOLIA_RPC_URL", "ENS_UNIVERSAL_RESOLVER", "ROUTE_HOOK", "UNIVERSAL_ROUTER", "ERC8004_IDENTITY_REGISTRY"].every((k) => process.env[k]);
const BUYER = "0x00000000000000000000000000000000000b0b0b";

async function open() {
  const connector = createConnector({ ...configFromEnv(), alarmsUrl: undefined, perMinute: 1_000 });
  const { ctx } = connector;
  const watcher = { refresh: async () => {}, open: () => [], covers: () => true, coversIntent: () => true, onInvalidate: () => {}, onRaised: () => {} };
  ctx.deps.verifyContext = (d) =>
    buyerContext({
      client: ctx.client,
      universalResolver: ctx.config.universalResolver,
      rootName: ROOT,
      identityRegistry: ctx.config.identityRegistry,
      alarms: watcher,
      directory: ctx.deps.directory(d),
      now: async () => (await ctx.client.getBlock()).timestamp,
    });
  const transport = new StreamableHTTPClientTransport(new URL("https://connector.test/mcp"), {
    fetch: ((url: string | URL, init?: RequestInit) => connector.handler(new Request(url, init))) as typeof fetch,
  });
  const mcp = new Client({ name: "live", version: "1" });
  await mcp.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => (await mcp.callTool({ name, arguments: args })).structuredContent as Record<string, any>;
  return { connector, mcp, call };
}

test("the reads, live: search, a misspelling through the gateway, resolve, explain, intents, quote", { skip: !live, timeout: 120_000 }, async () => {
  const { mcp, call } = await open();
  assert.equal((await mcp.listTools()).tools.length, 13);

  const found = await call("search", { query: "best.swap-eth-usd.ether8.eth" });
  assert.equal(found.state, "live");
  assert.equal(found.answer.family, "organic");
  assert.equal(found.answer.weights.reduce((s: number, w: any) => s + w.weight, 0), 10_000);
  assert.ok(BigInt(found.answer.validUntil) > 0n);

  const typo = await call("search", { query: "best.swpethusd.ether8.eth" });
  assert.equal(typo.canonical, "best.swap-eth-usd.ether8.eth", "the gateway's correction, resolved on chain");
  assert.equal(typo.match.kind, "gateway-corrected");

  const records = await call("resolve", { name: "best.swap-eth-usd.ether8.eth" });
  assert.equal(records.status, "ok");
  assert.equal(records.text.status, "live");
  assert.equal(records.text.canonical, "best.swap-eth-usd.ether8.eth");
  // a name with no record on chain is answered by the gateway the chain lists (CCIP-Read, allowlisted)
  const offchain = await call("resolve", { name: "best.swpethusd.ether8.eth" });
  assert.equal(offchain.status, "ok", JSON.stringify(offchain).slice(0, 300));
  assert.equal(offchain.text.canonical, "best.swap-eth-usd.ether8.eth");
  assert.equal((await call("resolve", { name: "vitalik.eth" })).code, "outside_root");

  const why = await call("explain", { name: "best.swap-eth-usd.ether8.eth" });
  assert.equal(why.family, "organic");
  assert.ok(why.providers.length > 0 && why.providers.every((p: any) => p.score !== null), "each provider's probe score of the epoch");

  const intents = await call("list_intents", {});
  assert.ok(intents.live.some((p: any) => p.intent === "swap-eth-usd"));

  const q = await call("quote", { intent: "swap-eth-usd" });
  assert.equal(q.status, "ok");
  assert.ok(Number(q.totalUsdc) > 0 && q.routedTo.length > 0);
  assert.ok(q.rule.deliveryWindowSeconds > 0);
});

test("a purchase, live: refused without a watcher; with one, the providers are checked on chain and the order is built", { skip: !live, timeout: 180_000 }, async () => {
  const bare = createConnector({ ...configFromEnv(), alarmsUrl: undefined });
  const refused = (await bare.call("prepare_purchase", { intent: "swap-eth-usd", request: "{}", buyer: BUYER, maxEthWei: "1000000000000000" })).structuredContent as any;
  assert.equal(refused.code, "watcher_not_configured");

  const { call } = await open();
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "quote_swap", arguments: { amountInWei: "1000000000000000" } } });
  const r = await call("prepare_purchase", { intent: "swap-eth-usd", request, buyer: BUYER, maxEthWei: "1000000000000000" });
  console.log("prepare_purchase:", r.status, r.code ?? "", JSON.stringify(r.providers ?? r.reason ?? "").slice(0, 400));
  if (r.status === "ok") {
    assert.equal(r.typedData.primaryType, "Order");
    assert.equal(r.order.buyer.toLowerCase(), BUYER);
    assert.equal(r.verified.watcher, true);
    // a signature the buyer never made is refused when the transaction is assembled
    const bad = await call("assemble_purchase", { intent: "swap-eth-usd", request, maxEthWei: "1000000000000000", order: r.order, signature: `0x${"11".repeat(65)}` });
    assert.equal(bad.code, "bad_signature");
  } else {
    // a refusal says which provider failed which check: the SDK's real verdict on the live tree
    assert.ok(["provider_failed_check", "no_candidate", "no_answer"].includes(r.code), r.code);
  }
});

test("the order and auction tools, live: an order of the hook, and the sale of an intent", { skip: !live, timeout: 180_000 }, async () => {
  const { connector, call } = await open();
  const { client, config } = connector.ctx;
  const head = await client.getBlockNumber();
  const event = hookExtra.find((x) => x.type === "event" && x.name === "Opened")!;
  let orderId: string | undefined;
  for (let from = config.fromBlock ?? head - 20_000n; from <= head && !orderId; from += 10_000n) {
    const logs = await client.getLogs({ address: config.routeHook, event: event as never, fromBlock: from, toBlock: from + 9_999n < head ? from + 9_999n : head });
    orderId = (logs[0] as unknown as { args: { orderId: string } } | undefined)?.args.orderId;
  }
  assert.ok(orderId, "the hook has opened an order");
  const status = await call("prepare_settlement", { orderId, action: "status" });
  assert.equal(status.status, "ok");
  assert.ok(["open", "delivered", "disputed", "released", "refunded", "burned"].includes(status.orderStatus));
  const refund = await call("prepare_settlement", { orderId, action: "refund" });
  if (refund.status === "ok") assert.equal(decodeFunctionData({ abi: hookExtra, data: refund.transaction.data }).functionName, "refund");
  else assert.equal(refund.code, "window_closed", "a settled order cannot be refunded");

  const sale = await call("auction_status", { intent: "swap-eth-usd" });
  assert.equal(sale.status, "ok");
  assert.ok(sale.marketVersion === "v3" || sale.marketVersion === "v4");
  console.log("auction_status:", sale.marketVersion, JSON.stringify(sale.sales.map((s: any) => [s.saleEpoch, s.status, s.bidCount])));
  if (sale.sales.length === 0) {
    // no sale is open for the intent: the bid tools say so, and prepare nothing
    const who = { provider: "0x00000000000000000000000000000000000a1fa0", bidder: BUYER };
    assert.equal((await call("check_eligibility", { intent: "swap-eth-usd", ...who })).code, "no_open_auction");
    assert.equal((await call("prepare_bid", { intent: "swap-eth-usd", owner: who.provider, bidder: BUYER, amount: "10000", maxPrice: "0.01" })).code, "no_open_auction");
    assert.equal((await call("prepare_exit_and_claim", { intent: "swap-eth-usd", bidId: "0" })).code, "unknown_bid");
  }
  // a sale that ended and was claimed, on Sepolia: auction 0x729B5BEa…, bid 0 claimed 120 units, bid 1 claimed 60
  const settled = await call("prepare_exit_and_claim", { intent: "swap-eth-usd", bidId: "0", saleEpoch: "5988477" });
  assert.equal(settled.code, "already_claimed", JSON.stringify(settled));
  assert.equal(settled.unitsFormatted, "120");
  assert.equal(settled.claimTx, "0xbe5c10fb7bcda0c63fdf0561361f61780866d00232ed14e3f308b5487a1bff6d");
  assert.equal((await call("prepare_exit_and_claim", { intent: "swap-eth-usd", bidId: "1", saleEpoch: "5988477" })).unitsFormatted, "60");

  const open_ = await call("prepare_open", { intent: "swap-eth-usd" });
  assert.ok(open_.status === "ok" || ["owner_only", "AlreadyOpen", "NoTerms", "NoBlockTime", "TooLate", "no_market", "open_reverts"].includes(open_.code), open_.code);
});
