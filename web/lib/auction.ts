// The sponsored auction (M6), read from chain: TitleAwarder.sponsor() names the market, the market
// names each intent's auction per epoch. Rejected bids are failed transactions to an auction; their
// reasons are recovered by replaying each one at its parent block and decoding the revert.
import "server-only";
import {
  type Address,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  RawContractError,
  decodeErrorResult,
  getAddress,
  keccak256,
  namehash,
  toBytes,
  zeroAddress,
} from "viem";
import { aliasesAbi, auctionAbi, awarderAbi, bidErrorAbi, bidSubmitted, erc20Abi, marketAbi, saleOpened, scoreBookAbi } from "./abi";
import { Unavailable, client, describe, etherscan, scanLogs } from "./chain";
import { config } from "./config";
import type { Tree } from "./tree";

const CONSENT_REASONS = [
  "none",
  "no_record",
  "malformed_record",
  "zero_expiry",
  "empty_signature",
  "expired",
  "expiry_too_far",
  "erc1271_reverted",
  "erc1271_rejected",
  "signature_mismatch",
];
const REJECTED_SHOWN = 20;
/** The most recent sales shown, newest epoch first. */
const SALES_SHOWN = 4;

export type Auction = {
  intent: string;
  epoch: bigint;
  /** This is the epoch `featured.<intent>` was last written for (market.awardedEpoch). */
  lastAwarded: boolean;
  address: Address;
  units: Address;
  graduated: boolean | null;
  startBlock: bigint | null;
  endBlock: bigint | null;
  claimBlock: bigint | null;
  clearingPrice: bigint | null;
  floorPrice: bigint | null;
  currencyRaised: bigint | null;
  totalSupply: bigint | null;
  /** Decimals of the routing-unit token, for the price per whole unit. */
  unitDecimals: number | null;
  bids: { id: bigint; owner: Address; amount: bigint; block: bigint; tx: Hex }[] | null;
  bidsError: string | null;
};

export type RejectedBid = { auction: Address; tx: Hex; from: Address; block: bigint; reason: string };

export type AuctionState = {
  /** Why there is no market, read from chain; null once one exists. */
  notLive: string | null;
  market: Address | null;
  /** The currency bids are paid in (market.CURRENCY()). */
  currency: { address: Address; symbol: string; decimals: number } | null;
  currentEpoch: bigint;
  featured: { intent: string; name: string; reserved: boolean | null; reservedError: string | null }[];
  auctions: Auction[];
  /** Where the sale history came from, or why it is unavailable. */
  salesSource: string | null;
  rejected: RejectedBid[] | null;
  /** A true "nothing to show": no sale exists. */
  rejectedNote: string | null;
  /** The rejected bids could not be read. */
  rejectedError: string | null;
};

/** The revert reason of a failed bid, decoded down through the auction's wrapper. */
export function decodeBidRevert(data: Hex): string {
  try {
    const outer = decodeErrorResult({ abi: bidErrorAbi, data });
    if (outer.errorName === "ValidationHookCallFailed") return `EligibilityHook: ${decodeBidRevert(outer.args[0] as Hex)}`;
    const args = (outer.args ?? []).map((a, i) =>
      outer.errorName === "NoConsent" && i === 1 ? (CONSENT_REASONS[Number(a)] ?? String(a)) : String(a),
    );
    return `${outer.errorName}(${args.join(", ")})`;
  } catch {
    return data === "0x" ? "reverted without a reason" : `undecoded revert ${data.slice(0, 10)}`;
  }
}

function revertData(error: unknown): Hex | null {
  if (!(error instanceof BaseError)) return null;
  const raw = error.walk((e) => e instanceof RawContractError) as RawContractError | null;
  const data = raw?.data;
  return typeof data === "string" ? data : (data?.data ?? null);
}

type EtherscanTx = { hash: Hex; from: Address; to: Address; input: Hex; value: string; blockNumber: string; isError: string };

async function rejectedBids(auctions: Auction[], key: string): Promise<RejectedBid[]> {
  const c = client();
  const out: RejectedBid[] = [];
  for (const auction of auctions) {
    const body = await etherscan<{ message?: string; result: EtherscanTx[] | string }>({
      module: "account",
      action: "txlist",
      address: auction.address,
      startblock: String(auction.startBlock ?? 0n),
      endblock: "latest",
      sort: "desc",
      page: "1",
      offset: "100",
      apikey: key,
    });
    if (!Array.isArray(body.result)) {
      // "No transactions found" is an answer; anything else (rate limit, bad key) is a failure.
      if (/no transactions/i.test(String((body as { message?: string }).message ?? body.result))) continue;
      throw new Unavailable(`transaction index: ${String(body.result).slice(0, 120)}`);
    }
    for (const tx of body.result.filter((t) => t.isError === "1").slice(0, REJECTED_SHOWN)) {
      const block = BigInt(tx.blockNumber);
      let reason = "the replay did not revert";
      try {
        await c.call({ account: tx.from, to: tx.to, data: tx.input, value: BigInt(tx.value), blockNumber: block - 1n });
      } catch (error) {
        const data = revertData(error);
        reason = data ? decodeBidRevert(data) : describe(error);
      }
      out.push({ auction: auction.address, tx: tx.hash, from: tx.from, block, reason });
    }
  }
  return out;
}

export async function readAuction(tree: Tree): Promise<AuctionState> {
  const c = client();
  const cfg = config();
  const [currentEpoch, head] = await Promise.all([
    c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: "currentEpoch" }),
    c.getBlockNumber(),
  ]);
  const featuredNames = tree.intents.map(({ intent }) => ({ intent, name: `featured.${intent}.${tree.rootName}` }));
  const [reserved, sponsor] = await Promise.all([
    c.multicall({
      contracts: featuredNames.map((f) => ({
        address: tree.aliases,
        abi: aliasesAbi,
        functionName: "isCanonical" as const,
        args: [namehash(f.name)] as const,
      })),
      allowFailure: true,
    }),
    c
      .readContract({ address: tree.awarder, abi: awarderAbi, functionName: "sponsor" })
      .then((market) => ({ market }))
      .catch((error: unknown) => ({ error })),
  ]);
  const featured = featuredNames.map((f, i) => ({
    ...f,
    reserved: reserved[i].status === "success" ? (reserved[i].result as boolean) : null,
    reservedError: reserved[i].status === "success" ? null : describe(reserved[i].error),
  }));
  const base = { currentEpoch, featured, auctions: [] as Auction[], rejected: null, rejectedError: null, salesSource: null, currency: null };

  if ("error" in sponsor) {
    // Only a revert with no data means the entry point is missing; anything else is a failed read.
    const missing = sponsor.error instanceof BaseError && !!sponsor.error.walk(
        (e) => e instanceof ContractFunctionZeroDataError || (e instanceof ContractFunctionRevertedError && !e.raw),
      );
    if (!missing) throw new Unavailable(`TitleAwarder.sponsor() could not be read: ${describe(sponsor.error)}`);
    return {
      ...base,
      notLive: `not live yet: the deployed TitleAwarder ${tree.awarder} has no sponsor() entry point, so no sponsored market exists`,
      market: null,
      rejectedNote: "no auction exists on chain, so no bid can have been rejected",
    };
  }
  const market = sponsor.market;
  if (market === zeroAddress) {
    return {
      ...base,
      notLive: "not live yet: TitleAwarder.sponsor() is unset",
      market: null,
      rejectedNote: "no auction exists on chain, so no bid can have been rejected",
    };
  }

  // The sales to show: every sale the market opened since the tree's first block (its Opened
  // events), and the current, next and last awarded epoch of each intent, read directly.
  const keys = new Map(tree.intents.map(({ intent }) => [keccak256(toBytes(intent)), intent] as const));
  const sales = new Map<Address, { intent: string; epoch: bigint; address: Address; units: Address }>();
  let salesSource: string;
  if (cfg.fromBlock === null) salesSource = "unavailable: ETHER8_FROM_BLOCK is not configured, so only direct reads are shown";
  else {
    try {
      const scan = await scanLogs({ address: market, events: [saleOpened], fromBlock: cfg.fromBlock, toBlock: head });
      for (const log of scan.logs) {
        const intent = keys.get(log.args.intent as Hex);
        if (!intent) continue;
        const address = getAddress(log.args.auction as Address);
        sales.set(address, { intent, epoch: log.args.epoch as bigint, address, units: getAddress(log.args.units as Address) });
      }
      salesSource = `Opened events from block ${scan.from} (${scan.source})`;
    } catch (error) {
      salesSource = `unavailable: ${describe(error)}; only direct reads are shown`;
    }
  }
  const intents = [...keys.entries()];
  const [awarded, currencyAddress] = await Promise.all([
    c.multicall({
      contracts: intents.map(([key]) => ({ address: market, abi: marketAbi, functionName: "awardedEpoch" as const, args: [key] as const })),
      allowFailure: false,
    }),
    c.readContract({ address: market, abi: marketAbi, functionName: "CURRENCY" }),
  ]);
  const [symbol, decimals] = await Promise.all([
    c.readContract({ address: currencyAddress, abi: erc20Abi, functionName: "symbol" }),
    c.readContract({ address: currencyAddress, abi: erc20Abi, functionName: "decimals" }),
  ]);
  const currency = { address: getAddress(currencyAddress), symbol, decimals };
  const awardedEpoch = new Map(intents.map(([, intent], i) => [intent, awarded[i] as bigint]));
  const direct = intents.flatMap(([key, intent], i) =>
    [...new Set([currentEpoch, currentEpoch + 1n, awarded[i] as bigint])].filter((e) => e > 0n).map((epoch) => ({ key, intent, epoch })),
  );
  const found = await c.multicall({
    contracts: direct.map((d) => ({ address: market, abi: marketAbi, functionName: "sales" as const, args: [d.key, d.epoch] as const })),
    allowFailure: false,
  });
  direct.forEach((d, i) => {
    const [address, units] = found[i] as readonly [Address, Address];
    if (address !== zeroAddress) sales.set(getAddress(address), { intent: d.intent, epoch: d.epoch, address: getAddress(address), units: getAddress(units) });
  });
  const shown = [...sales.values()].sort((a, b) => (a.epoch === b.epoch ? 0 : a.epoch > b.epoch ? -1 : 1)).slice(0, SALES_SHOWN);

  const auctions = await Promise.all(
    shown.map(async (sale): Promise<Auction> => {
      const [views, unitDecimals] = await Promise.all([
        c.multicall({
          contracts: (
            ["isGraduated", "startBlock", "endBlock", "claimBlock", "clearingPrice", "floorPrice", "currencyRaised", "totalSupply"] as const
          ).map((functionName) => ({ address: sale.address, abi: auctionAbi, functionName })),
          allowFailure: true,
        }),
        c.readContract({ address: sale.units, abi: erc20Abi, functionName: "decimals" }).catch(() => null),
      ]);
      const v = <T>(i: number) => (views[i].status === "success" ? (views[i].result as T) : null);
      const startBlock = v<bigint>(1);
      const endBlock = v<bigint>(2);
      let bids: Auction["bids"] = null;
      let bidsError: string | null = null;
      if (startBlock === null) bidsError = "the auction's startBlock could not be read, so its bids cannot be bounded";
      else {
        try {
          const scan = await scanLogs({ address: sale.address, events: [bidSubmitted], fromBlock: startBlock, toBlock: endBlock !== null && endBlock < head ? endBlock : head });
          bids = scan.logs.map((l) => ({
            id: l.args.id as bigint,
            owner: l.args.owner as Address,
            amount: l.args.amount as bigint,
            block: l.blockNumber,
            tx: l.transactionHash,
          }));
        } catch (error) {
          bidsError = describe(error);
        }
      }
      return {
        ...sale,
        lastAwarded: awardedEpoch.get(sale.intent) === sale.epoch,
        graduated: v<boolean>(0),
        startBlock,
        endBlock,
        claimBlock: v<bigint>(3),
        clearingPrice: v<bigint>(4),
        floorPrice: v<bigint>(5),
        currencyRaised: v<bigint>(6),
        totalSupply: v<bigint>(7),
        unitDecimals,
        bids,
        bidsError,
      };
    }),
  );

  const key = cfg.etherscanKey;
  let rejected: RejectedBid[] | null = null;
  let rejectedNote: string | null = null;
  let rejectedError: string | null = null;
  if (auctions.length === 0) rejectedNote = "no sale was found, so no bid can have been rejected";
  else if (!key) rejectedError = "failed transactions need a transaction index (ETHERSCAN_API_KEY), which is not configured";
  else {
    try {
      rejected = await rejectedBids(auctions, key);
    } catch (error) {
      rejectedError = describe(error);
    }
  }
  return { ...base, notLive: null, market, currency, auctions, rejected, rejectedNote, rejectedError, salesSource };
}
