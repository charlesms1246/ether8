// The sponsored auction (M6), read from chain: TitleAwarder.sponsor() names the market, the market
// names each intent's auction per epoch. Rejected bids are failed transactions to an auction; their
// reasons are recovered by replaying each one at its parent block and decoding the revert.
import "server-only";
import { type Address, type Hex, BaseError, RawContractError, decodeErrorResult, keccak256, namehash, toBytes, zeroAddress } from "viem";
import { aliasesAbi, auctionAbi, awarderAbi, bidErrorAbi, bidSubmitted, marketAbi, scoreBookAbi } from "./abi";
import { client, describe, etherscan, scanLogs } from "./chain";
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

export type Auction = {
  intent: string;
  epoch: bigint;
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
  bids: { id: bigint; owner: Address; amount: bigint; block: bigint; tx: Hex }[];
};

export type RejectedBid = { auction: Address; tx: Hex; from: Address; block: bigint; reason: string };

export type AuctionState = {
  /** Why there is no market, read from chain; null once one exists. */
  notLive: string | null;
  market: Address | null;
  currentEpoch: bigint;
  featured: { intent: string; name: string; reserved: boolean }[];
  auctions: Auction[];
  rejected: RejectedBid[] | null;
  rejectedNote: string | null;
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
    const body = await etherscan<{ result: EtherscanTx[] | string }>({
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
    if (!Array.isArray(body.result)) continue;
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
  const currentEpoch = await c.readContract({ address: tree.scoreBook, abi: scoreBookAbi, functionName: "currentEpoch" });
  const featuredNames = tree.intents.map(({ intent }) => ({ intent, name: `featured.${intent}.${tree.rootName}` }));
  const reserved = await c.multicall({
    contracts: featuredNames.map((f) => ({
      address: tree.aliases,
      abi: aliasesAbi,
      functionName: "isCanonical" as const,
      args: [namehash(f.name)] as const,
    })),
    allowFailure: true,
  });
  const featured = featuredNames.map((f, i) => ({ ...f, reserved: reserved[i].result === true }));
  const base = { currentEpoch, featured, auctions: [] as Auction[], rejected: null };

  let market: Address;
  try {
    market = await c.readContract({ address: tree.awarder, abi: awarderAbi, functionName: "sponsor" });
  } catch {
    return {
      ...base,
      notLive: `not live yet: the deployed TitleAwarder ${tree.awarder} has no sponsor() entry point, so no sponsored market exists`,
      market: null,
      rejectedNote: "no auction exists on chain, so no bid can have been rejected",
    };
  }
  if (market === zeroAddress) {
    return {
      ...base,
      notLive: "not live yet: TitleAwarder.sponsor() is unset",
      market: null,
      rejectedNote: "no auction exists on chain, so no bid can have been rejected",
    };
  }

  const auctions: Auction[] = [];
  for (const { intent } of tree.intents) {
    for (const epoch of [currentEpoch, currentEpoch + 1n]) {
      const [address, units] = await c.readContract({
        address: market,
        abi: marketAbi,
        functionName: "sales",
        args: [keccak256(toBytes(intent)), epoch],
      });
      if (address === zeroAddress) continue;
      const views = await c.multicall({
        contracts: (
          ["isGraduated", "startBlock", "endBlock", "claimBlock", "clearingPrice", "floorPrice", "currencyRaised", "totalSupply"] as const
        ).map((functionName) => ({ address, abi: auctionAbi, functionName })),
        allowFailure: true,
      });
      const v = <T>(i: number) => (views[i].status === "success" ? (views[i].result as T) : null);
      const startBlock = v<bigint>(1);
      const bids = await scanLogs({
        address,
        events: [bidSubmitted],
        fromBlock: startBlock ?? (await c.getBlockNumber()) - 9_000n,
        toBlock: await c.getBlockNumber(),
      })
        .then((s) =>
          s.logs.map((l) => ({
            id: l.args.id as bigint,
            owner: l.args.owner as Address,
            amount: l.args.amount as bigint,
            block: l.blockNumber,
            tx: l.transactionHash,
          })),
        )
        .catch(() => []);
      auctions.push({
        intent,
        epoch,
        address,
        units,
        graduated: v<boolean>(0),
        startBlock,
        endBlock: v<bigint>(2),
        claimBlock: v<bigint>(3),
        clearingPrice: v<bigint>(4),
        floorPrice: v<bigint>(5),
        currencyRaised: v<bigint>(6),
        totalSupply: v<bigint>(7),
        bids,
      });
    }
  }

  const key = config().etherscanKey;
  let rejected: RejectedBid[] | null = null;
  let rejectedNote: string | null = null;
  if (auctions.length === 0) rejectedNote = "no auction is open for the current or next epoch";
  else if (!key) rejectedNote = "failed transactions need a transaction index (ETHERSCAN_API_KEY), which is not configured";
  else {
    try {
      rejected = await rejectedBids(auctions, key);
    } catch (error) {
      rejectedNote = `unavailable: ${describe(error)}`;
    }
  }
  return { ...base, notLive: null, market, auctions, rejected, rejectedNote };
}
