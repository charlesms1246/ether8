// Bidding, exiting and claiming in the sponsored auction, prepared as calldata for the agent's own
// wallet. A bid is checked against the eligibility hook first and refused with the reasons if the
// hook would turn it away; an exit carries the hints the auction wants, found as the keeper finds them.
import { type Address, type Hex, BaseError, RawContractError, formatUnits, decodeErrorResult, encodeAbiParameters, encodeFunctionData, getAddress, zeroAddress } from "viem";
import { z } from "zod";
import * as abi from "./abi.ts";
import { CHAIN_ID, type Ctx, type Done, type Refused, refuse } from "./ctx.ts";
import { type CheckpointReader, lastFullyFilled, outbidBlock } from "./hints.ts";
import { addressField, intentField, uintField } from "./read.ts";
import { type Market, capabilities, eligibilityOf, priceToQ96, q96ToPrice } from "./sale.ts";

const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_TICK_WALK = 64;
const PERMIT_LIFE_SECONDS = 3600n;

const step = (description: string, to: Address, data: Hex, extra: Record<string, unknown> = {}) => ({ description, to, value: "0", data, chainId: CHAIN_ID, ...extra });

// prepare_bid

export const bidSchema = z
  .object({
    intent: intentField,
    bidder: addressField.describe("the wallet that sends the bid and pays"),
    owner: addressField.describe("the provider the bid is for: it owns the bid, and receives the units"),
    amount: uintField.describe("what to commit, in USDC base units (6 decimals)"),
    maxPrice: z.string().regex(/^\d{1,12}(\.\d{1,9})?$/, "USDC per unit, e.g. 0.0125").describe("the most to pay per routing unit, in USDC; rounded down to a tick"),
  })
  .strict();

export async function prepareBid(ctx: Ctx, input: z.infer<typeof bidSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const m = await capabilities(ctx, d);
  if (!m) return refuse("no_market", "the hook names no sponsored market, so there is no auction");
  const bidder = getAddress(input.bidder);
  const owner = getAddress(input.owner);
  const amount = BigInt(input.amount);
  if (amount === 0n || amount > MAX_UINT128) return refuse("bad_amount", "amount must be above 0 and fit 128 bits");

  // the hook's own rules first: a bid it would turn away is never prepared
  const e = await eligibilityOf(ctx, d, m, { intent: input.intent, provider: owner, bidder, amount: input.amount });
  if ("code" in e) return e;
  if (!e.eligible) return refuse("not_eligible", "the eligibility hook would turn this bid away", { checks: e.checks.filter((c) => !c.ok), passed: e.checks.filter((c) => c.ok).map((c) => c.check) });

  const { auction, units } = e.sale;
  const read = <T,>(functionName: string, args: readonly unknown[] = []) => ctx.client.readContract({ address: auction, abi: abi.auction, functionName, args } as never) as Promise<T>;
  const [floor, spacing, clearing, unitDec, curDec] = await Promise.all([
    read<bigint>("floorPrice"),
    read<bigint>("tickSpacing"),
    read<bigint>("clearingPrice"),
    ctx.client.readContract({ address: units, abi: abi.erc20, functionName: "decimals" }),
    ctx.client.readContract({ address: m.currency, abi: abi.erc20, functionName: "decimals" }),
  ]);
  const wanted = priceToQ96(input.maxPrice, unitDec, curDec);
  if (wanted === null) return refuse("bad_price", "maxPrice is not a decimal price");
  const maxPriceQ96 = wanted - (wanted % spacing);
  if (maxPriceQ96 < floor) return refuse("below_floor", `a bid cannot be below the auction's floor of ${q96ToPrice(floor, unitDec, curDec)} USDC per unit`, { floorPrice: q96ToPrice(floor, unitDec, curDec) });
  if (maxPriceQ96 <= clearing) {
    return refuse("below_clearing", `the clearing price is ${q96ToPrice(clearing, unitDec, curDec)} USDC per unit: a bid must be above it`, { clearingPrice: q96ToPrice(clearing, unitDec, curDec) });
  }

  const funds = await fundingSteps(ctx, m, bidder, auction, amount);
  if ("code" in funds) return funds;

  const prevTick = await previousTick(read, floor, maxPriceQ96);
  const hookData = encodeAbiParameters([{ type: "string" }], [e.label!]);
  return {
    status: "ok",
    intent: input.intent,
    auction,
    saleEpoch: e.sale.epoch.toString(),
    bid: { owner, sender: bidder, amountUsdc: input.amount, maxPriceQ96: maxPriceQ96.toString(), maxPrice: q96ToPrice(maxPriceQ96, unitDec, curDec), prevTickPriceQ96: prevTick.toString() },
    checks: e.checks,
    steps: [...funds, step("submit the bid; the auction pulls the USDC through Permit2 and asks the eligibility hook", auction, encodeFunctionData({ abi: abi.auction, functionName: "submitBid", args: [maxPriceQ96, amount, owner, prevTick, hookData] }))],
    note: "send the steps in order from the bidder's wallet; nothing was sent. The cap counts what a bid commits even if it is outbid",
  };
}

/** The approvals the auction's USDC transfer needs, only those that are missing. */
async function fundingSteps(ctx: Ctx, m: Market, bidder: Address, auction: Address, amount: bigint) {
  const code = await ctx.client.getCode({ address: abi.PERMIT2 });
  if (!code || code === "0x") return refuse("no_permit2", "Permit2 is not deployed on this chain, so the auction cannot take the USDC");
  const [balance, approved, permit, block] = await Promise.all([
    ctx.client.readContract({ address: m.currency, abi: abi.erc20, functionName: "balanceOf", args: [bidder] }),
    ctx.client.readContract({ address: m.currency, abi: abi.erc20, functionName: "allowance", args: [bidder, abi.PERMIT2] }),
    ctx.client.readContract({ address: abi.PERMIT2, abi: abi.permit2, functionName: "allowance", args: [bidder, m.currency, auction] }),
    ctx.client.getBlock(),
  ]);
  if (balance < amount) return refuse("insufficient_usdc", `the bidder holds ${balance} USDC base units and the bid commits ${amount}`);
  const steps = [];
  if (approved < amount) {
    steps.push(step("let Permit2 move the USDC", m.currency, encodeFunctionData({ abi: abi.erc20, functionName: "approve", args: [abi.PERMIT2, amount] })));
  }
  if (permit[0] < amount || BigInt(permit[1]) <= block.timestamp + 60n) {
    steps.push(step("let the auction pull the bid through Permit2", abi.PERMIT2, encodeFunctionData({ abi: abi.permit2, functionName: "approve", args: [m.currency, auction, amount, Number(block.timestamp + PERMIT_LIFE_SECONDS)] })));
  }
  return steps;
}

/** The tick the auction should start from to place `price`: the last initialised one below it. */
async function previousTick(read: <T>(fn: string, args?: readonly unknown[]) => Promise<T>, floor: bigint, price: bigint): Promise<bigint> {
  if ((await read<{ next: bigint }>("ticks", [price])).next !== 0n) return floor;
  let prev = floor;
  for (let i = 0; i < MAX_TICK_WALK; i++) {
    const { next } = await read<{ next: bigint }>("ticks", [prev]);
    if (next === 0n || next >= price) return prev;
    prev = next;
  }
  // too many ticks to walk here: the auction walks them itself from the floor, at more gas
  return floor;
}

// prepare_exit_and_claim

const LOG_RANGE = 10_000n;
/** At most 50 ranges (500,000 blocks, about 70 days) are read for one answer. */
const MAX_RANGES = 50;

/** The `TokensClaimed` event of a bid, searched from the first block a claim can be in: the units it received.
 *  Null if there is none up to `to`; "capped" if the search stopped before reaching `to`. */
async function claimEvent(ctx: Ctx, auction: Address, bidId: bigint, from: bigint, to: bigint): Promise<{ units: bigint; block: bigint; tx: Hex } | null | "capped"> {
  const event = abi.auction.find((e) => e.type === "event" && e.name === "TokensClaimed")!;
  let ranges = 0;
  for (let start = from; start <= to; start += LOG_RANGE) {
    if (++ranges > MAX_RANGES) return "capped";
    const end = start + LOG_RANGE - 1n < to ? start + LOG_RANGE - 1n : to;
    const found = await ctx.client.getLogs({ address: auction, event, args: { bidId }, fromBlock: start, toBlock: end });
    const last = found.at(-1);
    if (last) return { units: (last.args as { tokensFilled: bigint }).tokensFilled, block: last.blockNumber, tx: last.transactionHash };
  }
  return null;
}

export const exitSchema = z
  .object({
    intent: intentField,
    bidId: uintField,
    saleEpoch: uintField.optional().describe("the sale's epoch, if more than one of the intent's sales has ended"),
  })
  .strict();

export async function prepareExitAndClaim(ctx: Ctx, input: z.infer<typeof exitSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const m = await capabilities(ctx, d);
  if (!m) return refuse("no_market", "the hook names no sponsored market, so there is no auction");
  const key = (await import("./ctx.ts")).intentKey(input.intent);
  const [current, block] = await Promise.all([
    ctx.client.readContract({ address: d.scores, abi: abi.scoreBook, functionName: "currentEpoch" }),
    ctx.client.getBlockNumber({ cacheTime: 0 }),
  ]);
  const bidId = BigInt(input.bidId);
  const epochs = input.saleEpoch ? [BigInt(input.saleEpoch)] : [current + 1n, current, current - 1n];

  for (const epoch of epochs) {
    const [auction, unitsToken] = await ctx.client.readContract({ address: m.address, abi: abi.market, functionName: "sales", args: [key, epoch] });
    if (auction === zeroAddress) continue;
    const read = <T,>(functionName: string, args: readonly unknown[] = []) => ctx.client.readContract({ address: auction, abi: abi.auction, functionName, args } as never) as Promise<T>;
    const [end, claim, count] = await Promise.all([read<bigint>("endBlock"), read<bigint>("claimBlock"), read<bigint>("nextBidId")]);
    if (bidId >= count) continue;
    if (block < end) return refuse("auction_not_over", `the auction ends at block ${end}; it is block ${block}`, { endBlock: end.toString() });

    const [graduated, last] = await Promise.all([read<boolean>("isGraduated"), read<bigint>("lastCheckpointedBlock")]);
    const bid = await read<{ startBlock: bigint; exitedBlock: bigint; maxPrice: bigint; owner: Address; tokensFilled: bigint }>("bids", [bidId]);
    const steps = [];
    if (last < end) {
      // the auction must be brought to its end before anything is exited: the hints come after it
      steps.push(step("bring the auction to its end block (anyone may send this)", auction, encodeFunctionData({ abi: abi.auction, functionName: "checkpoint" })));
      return { status: "ok", auction, saleEpoch: epoch.toString(), bidId: bidId.toString(), ready: false, steps, note: "send this, then call again: the exit hints are found from the auction's final checkpoint" };
    }
    if (bid.exitedBlock === 0n) {
      const reader: CheckpointReader = { lastCheckpointed: () => Promise.resolve(last), checkpointAt: (_a, b) => read("checkpoints", [b]) };
      const final = await reader.checkpointAt(auction, last);
      if (!graduated || bid.maxPrice > final.clearingPrice) {
        steps.push(step(graduated ? "exit the bid: it was filled in full" : "exit the bid: the auction did not graduate, so it is refunded in full", auction, encodeFunctionData({ abi: abi.auction, functionName: "exitBid", args: [bidId] })));
      } else {
        const hint = await lastFullyFilled(reader, auction, bid.maxPrice, bid.startBlock);
        if (hint === null) return refuse("no_hint", "no checkpoint shows this bid fully filled; it cannot be exited as partly filled");
        const outbid = final.clearingPrice === bid.maxPrice ? 0n : await outbidBlock(reader, auction, hint, bid.maxPrice);
        steps.push(step("exit the bid: it was only partly filled", auction, encodeFunctionData({ abi: abi.auction, functionName: "exitPartiallyFilledBid", args: [bidId, hint, outbid] }), { hints: { lastFullyFilledCheckpointBlock: hint.toString(), outbidBlock: outbid.toString() } }));
      }
    }
    if (graduated) {
      if (bid.exitedBlock !== 0n && bid.tokensFilled === 0n) {
        // claimTokens zeroes the bid's fill, so an empty struct is either a claim already made or no fill at all: the claim event says which
        // a claim is never before the claim block, nor before the exit
        const claimed = await claimEvent(ctx, auction, bidId, bid.exitedBlock > claim ? bid.exitedBlock : claim, block);
        if (claimed === "capped") {
          return refuse("claim_unknown", "the bid was exited and its fill reads zero: that is a claim already made or no fill, and the claim event is too far back to search here", { bidId: bidId.toString(), exitedBlock: bid.exitedBlock.toString() });
        }
        if (claimed) {
          const dec = await ctx.client.readContract({ address: unitsToken, abi: abi.erc20, functionName: "decimals" }).catch(() => 6);
          return refuse("already_claimed", `the units of this bid were claimed in block ${claimed.block}: ${formatUnits(claimed.units, Number(dec))} units went to ${bid.owner}`, {
            bidId: bidId.toString(), owner: bid.owner, units: claimed.units.toString(), unitsFormatted: formatUnits(claimed.units, Number(dec)), claimBlock: claimed.block.toString(), claimTx: claimed.tx, saleEpoch: epoch.toString(),
          });
        }
        return refuse("nothing_to_claim", "the bid was exited and filled no units: its currency was refunded", { bidId: bidId.toString() });
      }
      steps.push(step(block >= claim ? "claim the units: they go to the bid's owner" : `claim the units, from block ${claim} (it is block ${block})`, auction, encodeFunctionData({ abi: abi.auction, functionName: "claimTokens", args: [bidId] }), { fromBlock: claim.toString() }));
    }
    if (steps.length === 0) return refuse("already_settled", "the bid was exited and the auction did not graduate: nothing is left to do", { bidId: bidId.toString() });
    return {
      status: "ok",
      auction,
      saleEpoch: epoch.toString(),
      bidId: bidId.toString(),
      ready: true,
      graduated,
      owner: bid.owner,
      steps,
      note: "anyone may send these; the units and refunds go to the bid's owner. Send in order, each once the one before is mined",
    };
  }
  return refuse("unknown_bid", `no sale of ${input.intent} in the last, current or next epoch has a bid ${input.bidId}`);
}

// prepare_open

export const openSchema = z.object({ intent: intentField }).strict();

const marketRevert = (error: unknown): string | null => {
  if (!(error instanceof BaseError)) return null;
  const raw = error.walk((e) => e instanceof RawContractError) as RawContractError | null;
  const data = typeof raw?.data === "string" ? raw.data : (raw?.data as { data?: Hex } | undefined)?.data;
  if (!data) return null;
  try {
    return decodeErrorResult({ abi: abi.market, data }).errorName;
  } catch {
    return null;
  }
};

/** Opening the next sale, where the market lets anyone (the next version); the owner opens it otherwise. */
export async function prepareOpen(ctx: Ctx, input: z.infer<typeof openSchema>): Promise<Done<Record<string, unknown>> | Refused> {
  const d = await ctx.discover();
  const m = await capabilities(ctx, d);
  if (!m) return refuse("no_market", "the hook names no sponsored market, so there is no auction");
  if (!m.v4) return refuse("owner_only", "on this market only the owner opens a sale; an agent cannot", { market: m.address });
  const data = encodeFunctionData({ abi: abi.market, functionName: "open", args: [input.intent] });
  try {
    await ctx.client.call({ to: m.address, data, account: "0x000000000000000000000000000000000000dEaD" });
  } catch (error) {
    const name = marketRevert(error);
    const why: Record<string, string> = {
      AlreadyOpen: "the next sale of this intent is already open",
      NoTerms: "no terms are set for this intent, so nothing is sold",
      NoBlockTime: "the market has no block time measured yet",
      TooLate: "too little of the epoch is left to run a sale",
    };
    return refuse(name ?? "open_reverts", name ? (why[name] ?? name) : "opening would revert", { market: m.address });
  }
  return { status: "ok", intent: input.intent, market: m.address, steps: [step("open the next epoch's sale (anyone may send this)", m.address, data)], note: "whoever opens first chooses the start, so a late opening shortens the auction" };
}
