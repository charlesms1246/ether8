// The sponsored auction through the connector: status, the eligibility dry run, bids, exits, claims
// and opening. Each refusal has a case; each success is decoded back into what the auction receives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { consentHash } from "@ether8/ensip28";
import {
  type Address,
  type Hex,
  BaseError,
  RawContractError,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  getAddress,
  keccak256,
  toBytes,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as abi from "../src/abi.ts";
import { priceToQ96, q96ToPrice } from "../src/sale.ts";
import { ELIGIBILITY, HOOK, MARKET, PROVIDERS, SCORES, USDC, a, connector, discovery, world } from "./fake.ts";

const Q96 = 1n << 96n;
const AUCTION = a(0xb1);
const UNITS = a(0xb2);
const NAMES = a(0xc1);
const RESOLVER = a(0xc2);
const OWNER = a(0xa1); // the provider
const bidder = privateKeyToAccount(generatePrivateKey());
const NODE: Hex = `0x${"11".repeat(32)}`;
const KEY = keccak256(toBytes("swap-eth-usd"));
const SPACING = Q96 / 1_000_000n; // a tick is one millionth of a USDC per unit
const FLOOR = SPACING * 100n; // 0.0001
const rules = { intent: "swap-eth-usd", scoreEpoch: 9n, probationEpochs: 2n, cap: 1_000_000n, minBid: 10_000n };

type Opts = { block?: bigint; v4?: boolean; graduated?: boolean; clearing?: bigint; listed?: boolean; consent?: boolean; owner?: boolean };

async function consentRecord(good: boolean): Promise<Hex> {
  const expiresAt = 1_800_000_000n + 86_400n;
  const hash = consentHash({ recordsChainId: 11155111n, node: NODE, accountChainId: 11155111n, now: 0n }, bidder.address, expiresAt);
  const signature = good ? await bidder.sign({ hash }) : (`0x${"00".repeat(64)}1b` as Hex);
  return encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [expiresAt, signature]);
}

/** A sale in its bidding window, a provider that meets every rule, and a bidder it lists. */
async function saleWorld(o: Opts = {}) {
  const w = world();
  w.block = o.block ?? 1_000n;
  discovery(w);
  w.at(SCORES, "currentEpoch", 10n);
  w.at(MARKET, "sales", ([key, epoch]: any) => (key === KEY && epoch === 11n ? [AUCTION, UNITS] : [a(0), a(0)]));
  w.at(MARKET, "awardedEpoch", 0n);
  w.at(MARKET, "saleStatus", o.v4 ? 1 : () => { throw new Error("no such function"); });
  w.at(AUCTION, "startBlock", 900n);
  w.at(AUCTION, "endBlock", 1_100n);
  w.at(AUCTION, "claimBlock", 1_200n);
  w.at(AUCTION, "clearingPrice", o.clearing ?? FLOOR * 2n);
  w.at(AUCTION, "floorPrice", FLOOR);
  w.at(AUCTION, "tickSpacing", SPACING);
  w.at(AUCTION, "currencyRaised", 50_000_000n);
  w.at(AUCTION, "totalSupply", 1_000_000_000n);
  w.at(AUCTION, "isGraduated", o.graduated ?? true);
  w.at(AUCTION, "nextBidId", 2n);
  w.at(AUCTION, "sweepCurrencyBlock", 0n);
  w.at(AUCTION, "bids", ([id]: any) => ({ startBlock: 910n, startCumulativeMps: 0, exitedBlock: 0n, maxPrice: FLOOR * (id + 3n), owner: OWNER, amountQ96: 20_000_000n << 96n, tokensFilled: 0n }));
  w.at(AUCTION, "ticks", ([p]: any) => ({ next: p === FLOOR ? (2n ** 256n - 1n) : 0n, currencyDemandQ96: 0n }));
  w.at(UNITS, "decimals", 6);
  w.at(USDC, "decimals", 6);
  w.at(USDC, "balanceOf", 100_000_000n);
  w.at(USDC, "allowance", 0n);
  w.code[abi.PERMIT2.toLowerCase()] = "0x60";
  w.at(abi.PERMIT2, "allowance", [0n, 0, 0]);
  w.at(ELIGIBILITY, "rulesOf", rules);
  w.at(ELIGIBILITY, "NAMES", NAMES);
  w.at(NAMES, "liveProvider", o.owner === false ? [a(0), "0x", "0x"] : [RESOLVER, NODE, "0x0123"]);
  w.at(ELIGIBILITY, "committedBy", [0n, 0n]);
  w.at(ELIGIBILITY, "committedByCluster", 0n);
  w.at(PROVIDERS, "providerOf", [2, 5n, 0n]);
  w.at(PROVIDERS, "clusterOf", 0n);
  w.at(SCORES, "eligible", true);
  const list = o.listed === false ? "0x" : (`0x${"0".repeat(24)}${a(0xa1).slice(2)}${"0".repeat(24)}${bidder.address.slice(2)}` as Hex);
  const record = await consentRecord(o.consent !== false);
  w.at(RESOLVER, "resolve", ([, data]: any) => {
    const { args } = decodeFunctionData({ abi: abi.hookExtra.length ? [{ type: "function", name: "data", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "string" }], outputs: [{ type: "bytes" }] }] : [], data });
    const key = args![1] as string;
    const value = key === "accounts[11155111]" ? list : key.startsWith("accounts[11155111][") ? record : "0x";
    return encodeAbiParameters([{ type: "bytes" }], [value]);
  });
  const c = connector(w, { directory: () => ({ labelOf: async () => "alpha", agentIdOf: async () => 1n }) });
  return { w, c };
}

const run = async (c: ReturnType<typeof connector>, name: string, input: unknown) => (await c.call(name, input)).structuredContent as Record<string, any>;
const elig = { intent: "swap-eth-usd", provider: OWNER, bidder: bidder.address };
const revert = (data: Hex) => new BaseError("reverted", { cause: new RawContractError({ data }) });

test("prices: Q96 and USDC per unit round-trip, rounded down", () => {
  assert.equal(q96ToPrice(Q96, 6, 6), "1");
  assert.equal(q96ToPrice(FLOOR, 6, 6), "0.0001");
  assert.equal(priceToQ96("1", 6, 6), Q96);
  assert.equal(priceToQ96("0.0125", 6, 6), (125n * Q96) / 10_000n);
  assert.equal(q96ToPrice(priceToQ96("0.123456789", 6, 6)!, 6, 6), "0.123456789");
  assert.equal(priceToQ96("-1", 6, 6), null);
  assert.equal(priceToQ96("1.1234567891", 6, 6), null);
  assert.equal(q96ToPrice(Q96, 18, 6), "1000000000000", "units with more decimals are worth less each");
});

test("auction_status: no market, then the sale with its blocks, prices, raised amount, bids and rules", async () => {
  const none = world();
  discovery(none, false);
  assert.equal((await run(connector(none), "auction_status", { intent: "swap-eth-usd" })).code, "no_market");

  const { c } = await saleWorld();
  const s = await run(c, "auction_status", { intent: "swap-eth-usd" });
  assert.equal(s.marketVersion, "v3");
  assert.equal(s.sales.length, 1);
  const sale = s.sales[0];
  assert.equal(sale.auction, AUCTION);
  assert.equal(sale.saleEpoch, "11");
  assert.equal(sale.role, "being sold for the next epoch");
  assert.equal(sale.status, "bidding");
  assert.equal(sale.statusSource, "derived from blocks, as the site does");
  assert.deepEqual([sale.startBlock, sale.endBlock, sale.claimBlock], ["900", "1100", "1200"]);
  assert.equal(sale.floorPrice, "0.0001");
  assert.equal(sale.clearingPrice, "0.0002");
  assert.equal(sale.raised, "50");
  assert.equal(sale.graduated, true);
  assert.equal(sale.bidCount, 2);
  assert.deepEqual(sale.bids.map((b: any) => [b.id, b.maxPrice, b.amount]), [["1", "0.0004", "20"], ["0", "0.0003", "20"]]);
  assert.equal(sale.rules.capUsdc, "1");
  assert.equal(sale.rules.minBidUsdc, "0.01");
});

test("auction_status: the status follows the blocks, and the market's own view where it has one", async () => {
  for (const [block, status] of [[800n, "not_started"], [1_000n, "bidding"], [1_100n, "ended"], [1_200n, "claims_open"]] as const) {
    const { c } = await saleWorld({ block });
    assert.equal((await run(c, "auction_status", { intent: "swap-eth-usd" })).sales[0].status, status, `block ${block}`);
  }
  const { c, w } = await saleWorld({ v4: true });
  const v4 = await run(c, "auction_status", { intent: "swap-eth-usd" });
  assert.equal(v4.marketVersion, "v4");
  assert.equal(v4.sales[0].status, "running", "SaleStatus 1 from the market");
  assert.equal(v4.sales[0].derivedStatus, "bidding");
  assert.equal(v4.sales[0].statusSource, "market.saleStatus");
  w.at(MARKET, "awardedEpoch", 11n);
  assert.equal((await run(connector(w, { directory: () => ({}) as never }), "auction_status", { intent: "swap-eth-usd" })).sales[0].derivedStatus, "awarded");
  assert.equal((await run(c, "auction_status", { intent: "nope nope" })).code, "bad_input");
});

test("check_eligibility: a provider that meets every rule is admitted, and the hook is asked too", async () => {
  const { c, w } = await saleWorld();
  w.call = () => "0x";
  const r = await run(c, "check_eligibility", elig);
  assert.equal(r.eligible, true);
  assert.deepEqual(r.checks.map((x: any) => x.check), ["auction_registered", "min_bid", "live_provider", "probation", "score_floor", "account_listed", "consent", "provider_cap", "hook_dry_run"]);
  assert.ok(r.checks.every((x: any) => x.ok));
  assert.equal(r.amount, "10000", "the auction's minimum by default");
});

test("check_eligibility: each rule, failing alone, is named with its reason", async () => {
  const failing = async (check: string, mutate: (w: any) => void, opts: Opts = {}, input: Record<string, unknown> = {}) => {
    const { c, w } = await saleWorld(opts);
    w.call = () => "0x";
    mutate(w);
    const r = await run(c, "check_eligibility", { ...elig, ...input });
    assert.equal(r.eligible, false, check);
    const found = r.checks.find((x: any) => x.check === check);
    assert.equal(found?.ok, false, check);
    assert.ok(found.reason.length > 10, check);
    return r;
  };
  await failing("min_bid", () => {}, {}, { amount: "9999" });
  await failing("live_provider", () => {}, { owner: false });
  await failing("probation", (w) => w.at(PROVIDERS, "providerOf", [2, 9n, 0n]));
  await failing("score_floor", (w) => w.at(SCORES, "eligible", false));
  // these two are judged by the hook itself, which scans every listed account: it must refuse too
  const refuses = (w: any) => { w.call = () => { throw revert(encodeErrorResult({ abi: abi.eligibility, errorName: "NotEligible", args: [OWNER] })); }; };
  await failing("account_listed", refuses, { listed: false });
  await failing("consent", refuses, { consent: false });
  const lenient = await saleWorld({ listed: false });
  lenient.w.call = () => "0x";
  assert.equal((await run(lenient.c, "check_eligibility", elig)).eligible, true, "the hook's own scan outranks the 8-word reading");
  await failing("provider_cap", (w) => w.at(ELIGIBILITY, "committedBy", [995_000n, 1n]), {}, { amount: "10000" });
  await failing("cluster_cap", (w) => { w.at(PROVIDERS, "clusterOf", 7n); w.at(ELIGIBILITY, "committedByCluster", 999_999n); }, {}, { amount: "10000" });
  const dry = await failing("hook_dry_run", (w) => { w.call = () => { throw revert(encodeErrorResult({ abi: abi.eligibility, errorName: "NotEligible", args: [OWNER] })); }; });
  assert.match(dry.checks.at(-1).reason, /NotEligible\(0x/);
  const v4 = await failing("routable", (w) => w.at(HOOK, "routable", false), { v4: true });
  assert.match(v4.checks.find((x: any) => x.check === "routable").reason, /earn it nothing/);
});

test("check_eligibility: with no auction taking bids, it says so", async () => {
  const { c } = await saleWorld({ block: 1_150n });
  const r = await run(c, "check_eligibility", elig);
  assert.equal(r.code, "no_open_auction");
  assert.deepEqual(r.sales, [{ epoch: "11", auction: AUCTION }]);
  assert.equal((await run(c, "check_eligibility", { ...elig, provider: "0x1" })).code, "bad_input");
  assert.equal((await run(c, "check_eligibility", { ...elig, amount: "-5" })).code, "bad_input");
});

const bid = { intent: "swap-eth-usd", bidder: bidder.address, owner: OWNER, amount: "50000", maxPrice: "0.0005" };
const submitBid = (r: any) => decodeFunctionData({ abi: abi.auction, data: r.steps.at(-1).data });

test("prepare_bid: refused when the hook would turn it away, or the price, amount or funds do not fit", async () => {
  const unlisted = await saleWorld({ listed: false });
  unlisted.w.call = () => { throw revert(encodeErrorResult({ abi: abi.eligibility, errorName: "NotEligible", args: [OWNER] })); };
  assert.equal((await run(unlisted.c, "prepare_bid", bid)).code, "not_eligible");
  const noConsent = await saleWorld({ consent: false });
  noConsent.w.call = () => { throw revert(encodeErrorResult({ abi: abi.eligibility, errorName: "NotEligible", args: [OWNER] })); };
  const refused = await run(noConsent.c, "prepare_bid", bid);
  assert.deepEqual(refused.checks.map((x: any) => x.check), ["consent", "hook_dry_run"], "the reasons, only those that failed");
  assert.ok(refused.passed.includes("probation"));

  const { c, w } = await saleWorld();
  w.call = () => "0x";
  assert.equal((await run(c, "prepare_bid", { ...bid, amount: "0" })).code, "bad_amount");
  assert.equal((await run(c, "prepare_bid", { ...bid, amount: String(2n ** 128n) })).code, "bad_amount", "one more than 128 bits holds");
  assert.equal((await run(c, "prepare_bid", { ...bid, amount: "9".repeat(41) })).code, "bad_input");
  assert.equal((await run(c, "prepare_bid", { ...bid, maxPrice: "0.00005" })).code, "below_floor");
  const low = await run(c, "prepare_bid", { ...bid, maxPrice: "0.0002" });
  assert.equal(low.code, "below_clearing");
  assert.equal(low.clearingPrice, "0.0002");
  assert.equal((await run(c, "prepare_bid", { ...bid, maxPrice: "abc" })).code, "bad_input");
  w.at(USDC, "balanceOf", 49_999n);
  assert.equal((await run(c, "prepare_bid", bid)).code, "insufficient_usdc");
  w.at(USDC, "balanceOf", 100_000_000n);
  w.code[abi.PERMIT2.toLowerCase()] = "0x";
  assert.equal((await run(c, "prepare_bid", bid)).code, "no_permit2");
});

test("prepare_bid: the approvals that are missing, then submitBid with the label as hook data", async () => {
  const { c, w } = await saleWorld();
  w.call = () => "0x";
  const r = await run(c, "prepare_bid", bid);
  assert.equal(r.status, "ok");
  assert.equal(r.steps.length, 3, "approve Permit2, approve the auction in Permit2, bid");
  assert.equal(r.steps[0].to, USDC);
  assert.equal(r.steps[1].to, abi.PERMIT2);
  assert.equal(r.steps[2].to, AUCTION);
  assert.ok(r.steps.every((s: any) => s.value === "0" && s.chainId === 11155111));
  const approve = decodeFunctionData({ abi: abi.erc20, data: r.steps[0].data });
  assert.deepEqual(approve.args, [getAddress(abi.PERMIT2), 50_000n]);
  const permit = decodeFunctionData({ abi: abi.permit2, data: r.steps[1].data });
  assert.deepEqual(permit.args!.slice(0, 3), [getAddress(USDC), getAddress(AUCTION), 50_000n]);

  const call = submitBid(r);
  assert.equal(call.functionName, "submitBid");
  const [maxPrice, amount, owner, prev, hookData] = call.args as unknown as [bigint, bigint, string, bigint, Hex];
  assert.equal(maxPrice % SPACING, 0n, "on a tick");
  assert.equal(q96ToPrice(maxPrice, 6, 6), "0.0005");
  assert.equal(amount, 50_000n);
  assert.equal(owner, getAddress(OWNER), "the provider owns the bid; the bidder only sends it");
  assert.equal(prev, FLOOR, "the floor tick precedes the new one");
  assert.deepEqual(decodeAbiParameters([{ type: "string" }], hookData), ["alpha"]);
  assert.equal(r.bid.sender, getAddress(bidder.address));
  assert.ok(r.checks.every((x: any) => x.ok));

  // with the allowances already there, only the bid is left
  w.at(USDC, "allowance", 10n ** 12n);
  w.at(abi.PERMIT2, "allowance", [10n ** 12n, 4_000_000_000, 0]);
  assert.equal((await run(c, "prepare_bid", bid)).steps.length, 1);
});

test("prepare_bid: an initialised tick below is the hint, and a price between ticks is rounded down", async () => {
  const { c, w } = await saleWorld();
  w.call = () => "0x";
  const mid = FLOOR + SPACING * 300n;
  w.at(AUCTION, "ticks", ([p]: any) => (p === FLOOR ? { next: mid, currencyDemandQ96: 1n } : p === mid ? { next: 2n ** 256n - 1n, currencyDemandQ96: 1n } : { next: 0n, currencyDemandQ96: 0n }));
  const r = await run(c, "prepare_bid", { ...bid, maxPrice: "0.0008" });
  const [maxPrice, , , prev] = submitBid(r).args as unknown as [bigint, bigint, string, bigint];
  assert.equal(prev, mid, "the last tick below the price");
  assert.ok(maxPrice > mid);
  const rounded = await run(c, "prepare_bid", { ...bid, maxPrice: "0.000500004" });
  assert.equal((submitBid(rounded).args as unknown as bigint[])[0] % SPACING, 0n);
});

/** The auction after its end: checkpoints, a final clearing price, and bids that were filled to different degrees. */
async function endedWorld(o: { graduated?: boolean; exited?: bigint; filled?: bigint; last?: bigint; maxPrice?: bigint } = {}) {
  const s = await saleWorld({ block: 1_300n, graduated: o.graduated });
  const { w } = s;
  w.at(AUCTION, "lastCheckpointedBlock", o.last ?? 1_100n);
  const cps: Record<string, any> = {
    "1100": { clearingPrice: FLOOR * 4n, prev: 1_050n, next: 0n },
    "1050": { clearingPrice: FLOOR * 3n, prev: 1_000n, next: 1_100n },
    "1000": { clearingPrice: FLOOR * 2n, prev: 0n, next: 1_050n },
  };
  w.at(AUCTION, "checkpoints", ([b]: any) => cps[String(b)] ?? { clearingPrice: 0n, prev: 0n, next: 0n });
  w.at(AUCTION, "bids", ([id]: any) => ({ startBlock: 960n, startCumulativeMps: 0, exitedBlock: o.exited ?? 0n, maxPrice: o.maxPrice ?? FLOOR * (id + 5n), owner: OWNER, amountQ96: 20_000_000n << 96n, tokensFilled: o.filled ?? 0n }));
  return s;
}
const exit = { intent: "swap-eth-usd", bidId: "0" };

test("prepare_exit_and_claim: refused while the auction runs, for a bid that does not exist, and with nothing to claim", async () => {
  const running = await saleWorld({ block: 1_000n });
  running.w.at(AUCTION, "lastCheckpointedBlock", 1_000n);
  const early = await run(running.c, "prepare_exit_and_claim", exit);
  assert.equal(early.code, "auction_not_over");
  assert.equal(early.endBlock, "1100");

  const { c } = await endedWorld();
  assert.equal((await run(c, "prepare_exit_and_claim", { ...exit, bidId: "7" })).code, "unknown_bid");
  assert.equal((await run(c, "prepare_exit_and_claim", { ...exit, bidId: "-1" })).code, "bad_input");
  assert.equal((await run((await endedWorld({ exited: 1_101n, filled: 0n })).c, "prepare_exit_and_claim", exit)).code, "nothing_to_claim");
  assert.equal((await run((await endedWorld({ graduated: false, exited: 1_101n })).c, "prepare_exit_and_claim", exit)).code, "already_settled");
});

// Recorded from Sepolia, auction 0x729B5BEad68782576309858ad5E1E6c469eBD4bF (sale epoch 5988477), bid 0, which
// the provider's operator exited in block 12281009 and claimed in 12281013 (tx 0xbe5c10fb…ff6d). The bid
// struct then reads tokensFilled 0, as claimTokens zeroes it; the claim event keeps the 120 units (0x07270e00).
const recorded = {
  owner: "0x66AB601416C1160B4f2e2798514Fcb62AcC6F04b" as Address,
  claimTx: "0xbe5c10fb7bcda0c63fdf0561361f61780866d00232ed14e3f308b5487a1bff6d" as Hex,
  claimedUnits: 0x07270e00n,
};

test("prepare_exit_and_claim: a bid already claimed says so with the units from the claim event; zero fill is not the same thing", async () => {
  const claimedWorld = async () => {
    const s = await endedWorld({ exited: 1_101n, filled: 0n });
    s.w.at(AUCTION, "bids", () => ({ startBlock: 960n, startCumulativeMps: 0, exitedBlock: 1_101n, maxPrice: FLOOR * 9n, owner: recorded.owner, amountQ96: 1_200_000n << 96n, tokensFilled: 0n }));
    return s;
  };
  const withEvent = await claimedWorld();
  withEvent.w.logs = (p) => p.fromBlock <= 1_250n && 1_250n <= p.toBlock && (p.args as { bidId: bigint }).bidId === 0n
    ? [{ args: { bidId: 0n, owner: recorded.owner, tokensFilled: recorded.claimedUnits }, blockNumber: 1_250n, transactionHash: recorded.claimTx }]
    : [];
  const claimed = await run(withEvent.c, "prepare_exit_and_claim", exit);
  assert.equal(claimed.code, "already_claimed");
  assert.equal(claimed.units, "120000000");
  assert.equal(claimed.unitsFormatted, "120");
  assert.equal(claimed.owner, recorded.owner);
  assert.equal(claimed.claimTx, recorded.claimTx);
  assert.match(claimed.reason, /claimed in block 1250/);

  // the same empty struct and no claim event: it filled nothing
  const empty = await claimedWorld();
  const none = await run(empty.c, "prepare_exit_and_claim", exit);
  assert.equal(none.code, "nothing_to_claim");
  assert.match(none.reason, /filled no units/);

  // an exit so long ago that the search stops: neither answer is claimed
  const old = await claimedWorld();
  old.w.block = 1_000_000_000n;
  const lost = await run(old.c, "prepare_exit_and_claim", exit);
  assert.equal(lost.code, "claim_unknown");

  // not yet exited: still claimable, with its steps
  assert.equal((await run((await endedWorld()).c, "prepare_exit_and_claim", exit)).ready, true);
});

test("prepare_exit_and_claim: the auction is checkpointed first, then the bid exits with the hints and claims", async () => {
  const unchecked = await run((await endedWorld({ last: 1_050n })).c, "prepare_exit_and_claim", exit);
  assert.equal(unchecked.ready, false);
  assert.equal(decodeFunctionData({ abi: abi.auction, data: unchecked.steps[0].data }).functionName, "checkpoint");

  // bid 0 is at 5 ticks, above the final clearing price of 4: filled in full
  const full = await run((await endedWorld()).c, "prepare_exit_and_claim", exit);
  assert.equal(full.ready, true);
  assert.deepEqual(full.steps.map((s: any) => decodeFunctionData({ abi: abi.auction, data: s.data }).functionName), ["exitBid", "claimTokens"]);
  assert.equal(full.steps[1].fromBlock, "1200");

  // a bid at the final price (4 ticks) is only partly filled: last fully filled at 1050 (price 3), never outbid
  const at = await run((await endedWorld({ maxPrice: FLOOR * 4n })).c, "prepare_exit_and_claim", exit);
  const partial = decodeFunctionData({ abi: abi.auction, data: at.steps[0].data });
  assert.equal(partial.functionName, "exitPartiallyFilledBid");
  assert.deepEqual(partial.args, [0n, 1_050n, 0n]);
  assert.deepEqual(at.steps[0].hints, { lastFullyFilledCheckpointBlock: "1050", outbidBlock: "0" });

  // a bid at 3 ticks was passed by the price at 1100: fully filled up to 1050, outbid at 1100
  const passed = await run((await endedWorld({ maxPrice: FLOOR * 3n })).c, "prepare_exit_and_claim", exit);
  assert.deepEqual(decodeFunctionData({ abi: abi.auction, data: passed.steps[0].data }).args, [0n, 1_000n, 1_100n]);

  // without graduation every bid is refunded by exitBid, and there is nothing to claim
  const failed = await run((await endedWorld({ graduated: false })).c, "prepare_exit_and_claim", exit);
  assert.deepEqual(failed.steps.map((s: any) => decodeFunctionData({ abi: abi.auction, data: s.data }).functionName), ["exitBid"]);

  // an exit already made leaves only the claim
  const claimOnly = await run((await endedWorld({ exited: 1_101n, filled: 5_000n })).c, "prepare_exit_and_claim", exit);
  assert.deepEqual(claimOnly.steps.map((s: any) => decodeFunctionData({ abi: abi.auction, data: s.data }).functionName), ["claimTokens"]);
});

test("prepare_open: the owner opens a sale on the current market; on the next, anyone can, and the market's refusals are named", async () => {
  const v3 = await saleWorld();
  assert.equal((await run(v3.c, "prepare_open", { intent: "swap-eth-usd" })).code, "owner_only");

  const { c, w } = await saleWorld({ v4: true });
  w.call = () => "0x";
  const ok = await run(c, "prepare_open", { intent: "swap-eth-usd" });
  assert.equal(ok.status, "ok");
  assert.deepEqual(decodeFunctionData({ abi: abi.market, data: ok.steps[0].data }).args, ["swap-eth-usd"]);
  assert.equal(ok.steps[0].to, MARKET);

  for (const name of ["AlreadyOpen", "NoTerms", "NoBlockTime", "TooLate"] as const) {
    w.call = () => { throw revert(encodeErrorResult({ abi: abi.market, errorName: name })); };
    assert.equal((await run(c, "prepare_open", { intent: "swap-eth-usd" })).code, name);
  }
  const none = world();
  discovery(none, false);
  assert.equal((await run(connector(none), "prepare_open", { intent: "swap-eth-usd" })).code, "no_market");
});
