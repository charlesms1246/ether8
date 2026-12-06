// The auction page's view of one intent: the sale being bid in (or the last one), its clearing
// price per checkpoint, every bid with its max price and fate, and the eligibility hook's rules.
// Built on the sales readAuction found; every value is read from chain.
import "server-only";
import { type Address, type Hex, getAddress, zeroAddress } from "viem";
import { auctionTerminalAbi, bidExited, bidSubmitted, checkpointUpdated, eligibilityAbi, marketTerminalAbi, tokensClaimed } from "./abi";
import type { Auction, AuctionState } from "./auction";
import { client, describe, scanLogs } from "./chain";

/** The market's SaleStatus enum (market v4), in order. */
const SALE_STATUS = ["none", "running", "claims_open", "awarded", "at_risk", "lost"] as const;

export type Phase = "not_started" | "running" | "ended" | "claims_open" | "awarded" | "at_risk" | "lost" | "none";

export type TerminalBid = {
  id: bigint;
  owner: Address;
  amount: bigint;
  maxPriceQ96: bigint;
  block: bigint;
  tx: Hex;
  status: "open" | "exited" | "claimed";
};

export type Terminal = {
  intent: string;
  head: bigint;
  headTime: bigint;
  sale: Auction | null;
  /** Whether bids are being taken now (start ≤ head < end). */
  open: boolean;
  phase: Phase;
  phaseSource: string;
  tickSpacing: bigint | null;
  cleared: bigint | null;
  checkpoints: { block: bigint; priceQ96: bigint }[] | null;
  bids: TerminalBid[] | null;
  logsError: string | null;
  rules: { scoreEpoch: bigint; probationEpochs: bigint; cap: bigint; minBid: bigint } | null;
  rulesError: string | null;
  /** Every sale of the intent the site found, newest first. */
  history: Auction[];
};

function derive(head: bigint, current: bigint, sale: Auction): Phase {
  if (sale.lastAwarded) return "awarded";
  if (sale.startBlock === null || sale.endBlock === null || sale.claimBlock === null) return "none";
  if (current > sale.epoch) return "lost";
  if (head >= sale.claimBlock) return "claims_open";
  if (head >= sale.endBlock) return "ended";
  if (head >= sale.startBlock) return "running";
  return "not_started";
}

export async function readTerminal(state: AuctionState, intent: string): Promise<Terminal> {
  const c = client();
  const block = await c.getBlock();
  const head = block.number;
  const history = state.auctions.filter((a) => a.intent === intent).sort((a, b) => (a.epoch === b.epoch ? 0 : a.epoch > b.epoch ? -1 : 1));
  const open = (a: Auction) => a.startBlock !== null && a.endBlock !== null && a.startBlock <= head && head < a.endBlock;
  const sale = history.find(open) ?? history[0] ?? null;
  const base = { intent, head, headTime: block.timestamp, history, sale };
  if (!sale || !state.market) {
    return { ...base, open: false, phase: "none", phaseSource: "no sale found", tickSpacing: null, cleared: null, checkpoints: null, bids: null, logsError: null, rules: null, rulesError: null };
  }

  const [views, hook, status] = await Promise.all([
    c.multicall({
      contracts: (["tickSpacing", "totalCleared"] as const).map((functionName) => ({ address: sale.address, abi: auctionTerminalAbi, functionName })),
      allowFailure: true,
    }),
    c.readContract({ address: state.market, abi: marketTerminalAbi, functionName: "HOOK" }).catch(() => null),
    // Market v4 reports the phase itself; an older market has no such view, so it is derived from blocks.
    c.readContract({ address: state.market, abi: marketTerminalAbi, functionName: "saleStatus", args: [intent, sale.epoch] }).catch(() => null),
  ]);
  const phase: Phase = status !== null ? (SALE_STATUS[status] ?? "none") : derive(head, state.currentEpoch, sale);
  const phaseSource = status !== null ? "market.saleStatus" : "derived from the sale's blocks and the market's awarded epoch";

  let rules: Terminal["rules"] = null;
  let rulesError: string | null = null;
  if (!hook || hook === zeroAddress) rulesError = "the market names no eligibility hook";
  else {
    try {
      const r = await c.readContract({ address: hook, abi: eligibilityAbi, functionName: "rulesOf", args: [sale.address] });
      rules = { scoreEpoch: r.scoreEpoch, probationEpochs: r.probationEpochs, cap: r.cap, minBid: r.minBid };
    } catch (error) {
      rulesError = describe(error);
    }
  }

  let checkpoints: Terminal["checkpoints"] = null;
  let bids: Terminal["bids"] = null;
  let logsError: string | null = null;
  if (sale.startBlock === null) logsError = "the auction's startBlock could not be read, so its history cannot be bounded";
  else {
    try {
      const scan = await scanLogs({ address: sale.address, events: [bidSubmitted, bidExited, tokensClaimed, checkpointUpdated], fromBlock: sale.startBlock, toBlock: head });
      const fate = new Map<bigint, TerminalBid["status"]>();
      checkpoints = [];
      const submitted: Omit<TerminalBid, "status">[] = [];
      for (const log of scan.logs) {
        const a = log.args;
        if (log.eventName === "CheckpointUpdated") checkpoints.push({ block: a.blockNumber as bigint, priceQ96: a.clearingPriceQ96 as bigint });
        else if (log.eventName === "BidSubmitted")
          submitted.push({ id: a.id as bigint, owner: getAddress(a.owner as Address), amount: a.amount as bigint, maxPriceQ96: a.priceQ96 as bigint, block: log.blockNumber, tx: log.transactionHash });
        else if (log.eventName === "BidExited") fate.set(a.bidId as bigint, fate.get(a.bidId as bigint) === "claimed" ? "claimed" : "exited");
        else if (log.eventName === "TokensClaimed") fate.set(a.bidId as bigint, "claimed");
      }
      bids = submitted.map((b) => ({ ...b, status: fate.get(b.id) ?? "open" }));
    } catch (error) {
      logsError = describe(error);
    }
  }
  const v = (i: number) => (views[i].status === "success" ? (views[i].result as bigint) : null);
  return { ...base, open: open(sale), phase, phaseSource, tickSpacing: v(0), cleared: v(1), checkpoints, bids, logsError, rules, rulesError };
}
