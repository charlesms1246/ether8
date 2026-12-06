// The sponsored auction, for an agent that trades in it: where a sale stands, whether a bid would be
// admitted, and the calldata to bid, to exit and to claim. The agent's own wallet sends every one;
// the connector reads the chain and encodes. Built against the live market, with the one place the
// next version differs (`saleStatus` and a permissionless `open`) behind `capabilities`.
import { verifyAccount } from "@ether8/ensip28";
import { rpcAccountChain } from "@ether8/ensip28/chain";
import {
  type Address,
  type Hex,
  BaseError,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  getAddress,
  parseAbi,
  zeroAddress,
} from "viem";
import { z } from "zod";
import * as abi from "./abi.ts";
import { CHAIN_ID, type Ctx, type Discovered, type Done, type Refused, ROOT, intentKey, refuse } from "./ctx.ts";
import { type CheckpointReader, lastFullyFilled, outbidBlock } from "./hints.ts";
import { addressField, intentField, uintField } from "./read.ts";

const Q96 = 1n << 96n;
const PRICE_DIGITS = 9n;
const MAX_BIDS_SHOWN = 20;
const resolverAbi = parseAbi(["function resolve(bytes name, bytes data) view returns (bytes)", "function data(bytes32 node, string key) view returns (bytes)"]);

/** USDC per whole unit, from the auction's Q96 price (base units of currency per base unit of units). */
export function q96ToPrice(q96: bigint, unitDecimals: number, currencyDecimals: number): string {
  const divisor = Q96 * 10n ** BigInt(currencyDecimals);
  // rounded to the nearest of 9 places: a price the auction holds as Q96 is rarely exact in decimals
  const scaled = (q96 * 10n ** (BigInt(unitDecimals) + PRICE_DIGITS) + divisor / 2n) / divisor;
  return formatUnits(scaled, Number(PRICE_DIGITS));
}

/** The Q96 price of a decimal USDC-per-unit price, rounded down; null if it is not one. */
export function priceToQ96(price: string, unitDecimals: number, currencyDecimals: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(price);
  if (!m) return null;
  const scaled = BigInt(m[1]) * 10n ** PRICE_DIGITS + BigInt((m[2] ?? "").padEnd(Number(PRICE_DIGITS), "0"));
  return (scaled * Q96 * 10n ** BigInt(currencyDecimals)) / 10n ** (BigInt(unitDecimals) + PRICE_DIGITS);
}

type Sale = { epoch: bigint; auction: Address; units: Address };
export type Market = { address: Address; eligibility: Address; currency: Address; v4: boolean };

/** What the market can do: the permissionless open and the status view arrive together (v4). */
export async function capabilities(ctx: Ctx, d: Discovered): Promise<Market | null> {
  if (!d.market || !d.eligibility || !d.currency) return null;
  const v4 = await ctx.client
    .readContract({ address: d.market, abi: abi.market, functionName: "saleStatus", args: ["probe", 0n] })
    .then(() => true, () => false);
  return { address: d.market, eligibility: d.eligibility, currency: d.currency, v4 };
}

const noMarket = () => refuse("no_market", "the hook names no sponsored market, so there is no auction");

async function salesOf(ctx: Ctx, m: Market, intent: string): Promise<{ current: bigint; block: bigint; sales: Sale[] }> {
  const d = await ctx.discover();
  const [current, block] = await Promise.all([
    ctx.client.readContract({ address: d.scores, abi: abi.scoreBook, functionName: "currentEpoch" }),
    ctx.client.getBlockNumber({ cacheTime: 0 }),
  ]);
  const key = intentKey(intent);
  // the sale being bid in is the next epoch's; the current epoch's units are the ones being routed
  const sales: Sale[] = [];
  for (const epoch of [current + 1n, current, current - 1n]) {
    const [auction, units] = await ctx.client.readContract({ address: m.address, abi: abi.market, functionName: "sales", args: [key, epoch] });
    if (auction !== zeroAddress) sales.push({ epoch, auction, units });
  }
  return { current, block, sales };
}

const decimalsOf = (ctx: Ctx, token: Address) => ctx.client.readContract({ address: token, abi: abi.erc20, functionName: "decimals" }).catch(() => 6);

function derive(block: bigint, current: bigint, epoch: bigint, awarded: bigint, start: bigint, end: bigint, claim: bigint) {
  if (awarded === epoch) return "awarded";
  if (current > epoch) return "lost";
  if (block >= claim) return "claims_open";
  if (block >= end) return "ended";
  if (block >= start) return "bidding";
  return "not_started";
}

// auction_status

export const statusSchema = z.object({ intent: intentField }).strict();

export async function auctionStatus(ctx: Ctx, { intent }: z.infer<typeof statusSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const m = await capabilities(ctx, d);
  if (!m) return noMarket();
  const { current, block, sales } = await salesOf(ctx, m, intent);
  const key = intentKey(intent);
  const awarded = await ctx.client.readContract({ address: m.address, abi: abi.market, functionName: "awardedEpoch", args: [key] });
  const curDec = await decimalsOf(ctx, m.currency);

  const out = [];
  for (const sale of sales) {
    const names = ["startBlock", "endBlock", "claimBlock", "clearingPrice", "floorPrice", "tickSpacing", "currencyRaised", "totalSupply", "isGraduated", "nextBidId", "sweepCurrencyBlock"] as const;
    const r = await ctx.client.multicall({ contracts: names.map((functionName) => ({ address: sale.auction, abi: abi.auction, functionName })), allowFailure: true });
    const v = <T,>(i: number) => (r[i].status === "success" ? (r[i].result as T) : null);
    const [start, end, claim, clearing, floor, spacing, raised, supply, graduated, bids, swept] = [v<bigint>(0), v<bigint>(1), v<bigint>(2), v<bigint>(3), v<bigint>(4), v<bigint>(5), v<bigint>(6), v<bigint>(7), v<boolean>(8), v<bigint>(9), v<bigint>(10)];
    const unitDec = await decimalsOf(ctx, sale.units);
    const rules = await ctx.client.readContract({ address: m.eligibility, abi: abi.eligibility, functionName: "rulesOf", args: [sale.auction] }).catch(() => null);
    const derived = start !== null && end !== null && claim !== null ? derive(block, current, sale.epoch, awarded, start, end, claim) : null;
    const fromMarket = m.v4
      ? await ctx.client.readContract({ address: m.address, abi: abi.market, functionName: "saleStatus", args: [intent, sale.epoch] }).then((s) => abi.SALE_STATUS[s] ?? null, () => null)
      : null;
    const count = Number(bids ?? 0n);
    const shown = Array.from({ length: Math.min(count, MAX_BIDS_SHOWN) }, (_, i) => BigInt(count - 1 - i));
    const bidRows = shown.length
      ? await ctx.client.multicall({ contracts: shown.map((id) => ({ address: sale.auction, abi: abi.auction, functionName: "bids", args: [id] }) as const), allowFailure: true })
      : [];
    out.push({
      saleEpoch: sale.epoch.toString(),
      role: sale.epoch === current + 1n ? "being sold for the next epoch" : sale.epoch === current ? "its units route this epoch" : "last epoch's",
      auction: sale.auction,
      units: sale.units,
      status: fromMarket ?? derived,
      derivedStatus: derived,
      statusSource: fromMarket ? "market.saleStatus" : "derived from blocks, as the site does",
      startBlock: start?.toString() ?? null,
      endBlock: end?.toString() ?? null,
      claimBlock: claim?.toString() ?? null,
      floorPrice: floor === null ? null : q96ToPrice(floor, unitDec, curDec),
      clearingPrice: clearing === null ? null : q96ToPrice(clearing, unitDec, curDec),
      clearingPriceQ96: clearing?.toString() ?? null,
      tickSpacingQ96: spacing?.toString() ?? null,
      raised: raised === null ? null : formatUnits(raised, curDec),
      unitsForSale: supply === null ? null : formatUnits(supply, unitDec),
      graduated,
      currencyCollected: swept === null ? null : swept !== 0n,
      bidCount: count,
      bids: bidRows.flatMap((b, i) =>
        b.status === "success"
          ? [{ id: shown[i].toString(), owner: (b.result as { owner: Address }).owner, maxPrice: q96ToPrice((b.result as { maxPrice: bigint }).maxPrice, unitDec, curDec), amount: formatUnits((b.result as { amountQ96: bigint }).amountQ96 >> 96n, curDec), exitedBlock: (b.result as { exitedBlock: bigint }).exitedBlock.toString(), tokensFilled: (b.result as { tokensFilled: bigint }).tokensFilled.toString() }]
          : [],
      ),
      rules: rules && { intent: rules.intent, scoreEpoch: rules.scoreEpoch.toString(), probationEpochs: rules.probationEpochs.toString(), capUsdc: formatUnits(rules.cap, curDec), minBidUsdc: formatUnits(rules.minBid, curDec) },
    });
  }
  return { status: "ok", intent, currentEpoch: current.toString(), block: block.toString(), market: m.address, marketVersion: m.v4 ? "v4" : "v3", sales: out, note: out.length === 0 ? "no sale was opened for this intent in the last, current or next epoch" : undefined };
}

// check_eligibility

export type Check = { check: string; ok: boolean; reason: string };

const revertName = (error: unknown): { name: string; args: readonly unknown[] } | null => {
  if (!(error instanceof BaseError)) return null;
  const hex = (v: unknown): Hex | undefined => (typeof v === "string" && /^0x[0-9a-fA-F]{8,}$/.test(v) ? (v as Hex) : undefined);
  const holder = error.walk((e) => hex((e as { data?: unknown }).data) !== undefined || hex((e as { data?: { data?: unknown } }).data?.data) !== undefined) as { data?: unknown } | null;
  const data = hex(holder?.data) ?? hex((holder?.data as { data?: unknown } | undefined)?.data);
  if (!data) return null;
  try {
    const decoded = decodeErrorResult({ abi: abi.eligibility, data });
    return { name: decoded.errorName, args: decoded.args ?? [] };
  } catch {
    return { name: `undecoded revert ${data.slice(0, 10)}`, args: [] };
  }
};

export const eligibilitySchema = z
  .object({
    intent: intentField,
    provider: addressField.describe("the provider the bid is for: it owns the bid, and the units"),
    bidder: addressField.describe("the wallet that sends the bid; a provider may bid from another of its listed accounts"),
    amount: uintField.optional().describe("the bid's size in USDC base units (6 decimals); the auction's minimum by default"),
  })
  .strict();

type Eligibility = { eligible: boolean; checks: Check[]; sale: Sale; rules: { cap: bigint; minBid: bigint; probationEpochs: bigint; scoreEpoch: bigint }; label: string | null; amount: bigint };

/** The hook's validation, check by check, and then the hook itself asked in a dry run. */
export async function eligibilityOf(ctx: Ctx, d: Discovered, m: Market, input: { intent: string; provider: string; bidder: string; amount?: string }): Promise<Eligibility | Refused> {
  const provider = getAddress(input.provider);
  const bidder = getAddress(input.bidder);
  const { current, block, sales } = await salesOf(ctx, m, input.intent);
  const now = await ctx.client.getBlock();
  let sale: Sale | undefined;
  for (const s of sales) {
    const [start, end] = await Promise.all([
      ctx.client.readContract({ address: s.auction, abi: abi.auction, functionName: "startBlock" }),
      ctx.client.readContract({ address: s.auction, abi: abi.auction, functionName: "endBlock" }),
    ]);
    if (block >= start && block < end) {
      sale = s;
      break;
    }
  }
  if (!sale) return refuse("no_open_auction", "no auction for this intent is taking bids now", { sales: sales.map((s) => ({ epoch: s.epoch.toString(), auction: s.auction })) });

  const rules = await ctx.client.readContract({ address: m.eligibility, abi: abi.eligibility, functionName: "rulesOf", args: [sale.auction] });
  const amount = input.amount ? BigInt(input.amount) : rules.minBid;
  const checks: Check[] = [];
  const add = (check: string, ok: boolean, reason: string) => checks.push({ check, ok, reason });

  add("auction_registered", rules.cap !== 0n, rules.cap !== 0n ? `the auction has rules for ${rules.intent}` : "the eligibility hook has no rules for this auction");
  add("min_bid", amount >= rules.minBid, amount >= rules.minBid ? `${amount} is at least the minimum ${rules.minBid}` : `${amount} is below the minimum ${rules.minBid}`);

  // live provider name: the bid's owner must hold the name of the label it gives
  const label = await ctx.deps.directory(d).labelOf(provider).catch(() => null);
  let resolver: Address = zeroAddress;
  let node: Hex = "0x";
  let name: Hex = "0x";
  if (label) {
    const names = await ctx.client.readContract({ address: await ctx.client.readContract({ address: m.eligibility, abi: abi.eligibility, functionName: "NAMES" }), abi: abi.names, functionName: "liveProvider", args: [provider, label] }).catch(() => null);
    if (names) [resolver, node, name] = names;
  }
  add("live_provider", resolver !== zeroAddress, resolver !== zeroAddress ? `${provider} holds ${label}.providers` : label ? `${provider} does not hold the name ${label}.providers.${ROOT} now` : "no provider name is known for this address");

  const [, joined] = await ctx.client.readContract({ address: d.providers, abi: abi.providerBook, functionName: "providerOf", args: [provider] });
  const clears = joined + rules.probationEpochs;
  add("probation", current >= clears, current >= clears ? `a member since epoch ${joined}` : `in probation until epoch ${clears}; it is epoch ${current}`);

  const scored = await ctx.client.readContract({ address: d.scores, abi: abi.scoreBook, functionName: "eligible", args: [provider, rules.intent, rules.scoreEpoch] });
  add("score_floor", scored, scored ? `met the score floor for ${rules.intent} in epoch ${rules.scoreEpoch}` : `did not meet the score floor for ${rules.intent} in epoch ${rules.scoreEpoch}`);

  // ENSIP-28: the sender is an account of the provider's name, with a valid consent, on this chain
  if (resolver !== zeroAddress) {
    const read = async (key: string) => {
      const answer = await ctx.client.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [name, encodeFunctionData({ abi: resolverAbi, functionName: "data", args: [node, key] })] }).catch(() => "0x" as Hex);
      try {
        return decodeAbiParameters([{ type: "bytes" }], answer)[0];
      } catch {
        return "0x" as Hex;
      }
    };
    const key = `accounts[${CHAIN_ID}]`;
    const listed = await read(key);
    const words = (listed.length - 2) / 64;
    const accounts = Array.from({ length: Math.min(words, 8) }, (_, i) => `0x${listed.slice(2 + i * 64 + 24, 2 + i * 64 + 64)}`.toLowerCase());
    const isListed = accounts.includes(bidder.toLowerCase());
    add("account_listed", isListed, isListed ? `${bidder} is listed under ENSIP-28 for ${CHAIN_ID}` : `${bidder} is not in the provider's accounts[${CHAIN_ID}]`);
    if (isListed) {
      const proof = await read(`${key}[${bidder.toLowerCase()}]`);
      const verdict = await verifyAccount(await rpcAccountChain(ctx.client), { recordsChainId: BigInt(CHAIN_ID), node, accountChainId: BigInt(CHAIN_ID), now: now.timestamp }, bidder, proof);
      add("consent", verdict.verified, verdict.verified ? "the account's ENSIP-28 consent verifies" : `the account's consent fails: ${verdict.reason}`);
    }
  } else {
    add("account_listed", false, "not checked: the provider's name could not be read");
  }

  const committed = await ctx.client.readContract({ address: m.eligibility, abi: abi.eligibility, functionName: "committedBy", args: [sale.auction, provider] });
  const total = committed[0] + amount;
  add("provider_cap", total <= rules.cap, total <= rules.cap ? `${total} of ${rules.cap} would be committed` : `${total} would pass the cap of ${rules.cap}`);
  const cluster = await ctx.client.readContract({ address: d.providers, abi: abi.providerBook, functionName: "clusterOf", args: [provider] });
  if (cluster !== 0n) {
    const together = (await ctx.client.readContract({ address: m.eligibility, abi: abi.eligibility, functionName: "committedByCluster", args: [sale.auction, cluster] })) + amount;
    add("cluster_cap", together <= rules.cap, together <= rules.cap ? `its cluster would hold ${together} of ${rules.cap}` : `its cluster would hold ${together}, past the cap of ${rules.cap}`);
  }

  // after v4 the hook also says whether the provider would be routed the units it buys
  if (m.v4) {
    const routable = await ctx.client.readContract({ address: d.hook, abi: abi.hookExtra, functionName: "routable", args: [`featured.${input.intent}`, provider] }).catch(() => null);
    if (routable !== null) add("routable", routable, routable ? "the hook would route featured orders to this provider" : "the hook would not route featured orders to this provider: units bought would earn it nothing");
  }

  // the hook asked itself, as the auction will: its first failure, whatever the checks above say
  if (label) {
    const hookData = encodeAbiParameters([{ type: "string" }], [label]);
    try {
      await ctx.client.call({ account: sale.auction, to: m.eligibility, data: encodeFunctionData({ abi: abi.eligibility, functionName: "validate", args: [0n, amount as never, provider, bidder, hookData] }) });
      add("hook_dry_run", true, "the eligibility hook admits this bid");
    } catch (error) {
      const r = revertName(error);
      add("hook_dry_run", false, r ? `the eligibility hook reverts with ${r.name}(${r.args.map(String).join(", ")})` : "the dry run failed without a reason the hook gives");
    }
  }
  // the hook decides the account list and consent: its scan covers every listed account, the checks above
  // read only the first 8 words; every other rule must pass as well
  const hook = checks.find((c) => c.check === "hook_dry_run");
  const others = checks.filter((c) => !hook || !["account_listed", "consent", "hook_dry_run"].includes(c.check));
  return { eligible: others.every((c) => c.ok) && (hook ? hook.ok : true), checks, sale, rules, label, amount };
}

export async function checkEligibility(ctx: Ctx, input: z.infer<typeof eligibilitySchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const m = await capabilities(ctx, d);
  if (!m) return noMarket();
  const r = await eligibilityOf(ctx, d, m, input);
  if ("code" in r) return r;
  const e = r;
  return { status: "ok", intent: input.intent, auction: e.sale.auction, saleEpoch: e.sale.epoch.toString(), eligible: e.eligible, amount: e.amount.toString(), checks: e.checks };
}
