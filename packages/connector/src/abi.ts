// The contract views and calls the connector reads or encodes, against the live (v3) deployment.
import { parseAbi } from "viem";

export const hookExtra = parseAbi([
  "struct Rule { uint40 price; uint40 fee; uint32 deliveryWindow; uint24 challengeWindow; uint64 providerBond; uint32 maxRequestBytes; uint64 activeFrom; }",
  "struct Record { address buyer; address provider; uint40 price; uint40 fee; uint16 pool; uint32 due; uint24 window; bytes32 requestHash; }",
  "function RANKER() view returns (address)",
  "function SCORES() view returns (address)",
  "function PROVIDERS() view returns (address)",
  "function MARKET() view returns (address)",
  "function ruleOf(string intent, uint32 version) view returns (Rule)",
  "function orderState(bytes32 id) view returns (uint8 status, uint32 time)",
  "function routable(string intent, address provider) view returns (bool)",
  "function deliver(bytes32 id, Record r, bytes32 responseHash, bytes providerSig)",
  "function release(bytes32 id, Record r, bytes32 responseHash, bytes buyerSig, bytes providerSig)",
  "function claimAfterWindow(bytes32 id, Record r)",
  "function dispute(bytes32 id, Record r)",
  "function resolveDispute(bytes32 id, Record r)",
  "function refund(bytes32 id, Record r)",
  "event Opened(bytes32 indexed orderId, Record record)",
  "event PoolCreated(bytes32 indexed intent, string name, bytes32 node, address ticket, uint16 id)",
]);

export const scoreBook = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function EPOCH_SECONDS() view returns (uint32)",
  "function FLOOR() view returns (uint16)",
  "function scoreOf(address provider, uint64 epoch) view returns (uint16 score, bool known)",
  "function eligible(address provider, string intent, uint64 epoch) view returns (bool)",
]);

export const ranker = parseAbi([
  "function SHARPNESS() view returns (uint256)",
  "function publishedEpoch(bytes32 intent) view returns (uint64)",
]);

export const providerBook = parseAbi([
  "function providerOf(address provider) view returns (uint8 status, uint64 joinedEpoch, uint128 bond)",
  "function clusterOf(address account) view returns (uint256)",
]);

export const market = parseAbi([
  "function HOOK() view returns (address)",
  "function CURRENCY() view returns (address)",
  "function sales(bytes32 intent, uint64 epoch) view returns (address auction, address units)",
  "function awardedEpoch(bytes32 intent) view returns (uint64)",
  "function featured(string intent) view returns (bool sold, address[] providers, uint32[] weights)",
  // v4 only: the sale's status as the market sees it, and a permissionless open
  "function saleStatus(string intent, uint64 epoch) view returns (uint8)",
  "function open(string intent) returns (address auction)",
  "error AlreadyOpen()",
  "error NoTerms()",
  "error NoBlockTime()",
  "error TooLate()",
]);

/** Where each is declared: `SponsoredMarket.SaleStatus` in the v4 market. */
export const SALE_STATUS = ["none", "running", "claims_open", "awarded", "at_risk", "lost"] as const;

export const eligibility = parseAbi([
  "struct Rules { string intent; uint64 scoreEpoch; uint64 probationEpochs; uint128 cap; uint128 minBid; }",
  "function NAMES() view returns (address)",
  "function rulesOf(address auction) view returns (Rules)",
  "function committedBy(address auction, address provider) view returns (uint128 amount, uint128 firstBid)",
  "function committedByCluster(address auction, uint256 cluster) view returns (uint256)",
  "function validate(uint256 bidId, uint128 amount, address owner, address sender, bytes hookData)",
  "error UnknownAuction(address auction)",
  "error NotLiveProvider(address owner)",
  "error InProbation(uint64 untilEpoch)",
  "error NotEligible(address owner)",
  "error AccountNotListed(address account)",
  "error NoConsent(address account, uint8 reason)",
  "error BidTooSmall(uint128 amount, uint128 minBid)",
  "error CapExceeded(uint256 committed, uint256 cap)",
  "error ClusterCapExceeded(uint256 committed, uint256 cap)",
]);

export const names = parseAbi([
  "function liveProvider(address owner, string label) view returns (address resolver, bytes32 node, bytes name)",
]);

const bid = "(uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled)";
const checkpoint = "(uint256 clearingPrice, uint256 currencyRaisedAtClearingPriceQ96X7, uint256 cumulativeMpsPerPrice, uint24 cumulativeMps, uint64 prev, uint64 next)";
export const auction = parseAbi([
  "function startBlock() view returns (uint64)",
  "function endBlock() view returns (uint64)",
  "function claimBlock() view returns (uint64)",
  "function clearingPrice() view returns (uint256)",
  "function floorPrice() view returns (uint256)",
  "function tickSpacing() view returns (uint256)",
  "function currencyRaised() view returns (uint256)",
  "function totalSupply() view returns (uint128)",
  "function isGraduated() view returns (bool)",
  "function nextBidId() view returns (uint256)",
  `function bids(uint256 bidId) view returns (${bid})`,
  "function lastCheckpointedBlock() view returns (uint64)",
  `function checkpoints(uint64 blockNumber) view returns (${checkpoint})`,
  "function ticks(uint256 priceQ96) view returns ((uint256 next, uint256 currencyDemandQ96))",
  "function sweepCurrencyBlock() view returns (uint256)",
  `function checkpoint() returns (${checkpoint})`,
  "function submitBid(uint256 maxPriceQ96, uint128 amount, address owner, uint256 prevTickPriceQ96, bytes hookData) payable returns (uint256)",
  "function exitBid(uint256 bidId)",
  "function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)",
  "function claimTokens(uint256 bidId)",
  "event BidExited(uint256 indexed bidId, address indexed owner, uint256 tokensFilled, uint256 currencyRefunded)",
  "event TokensClaimed(uint256 indexed bidId, address indexed owner, uint256 tokensFilled)",
]);

export const erc20 = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

/** Permit2, which the auction pulls the bid currency through. */
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const;
export const permit2 = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);

export const aliases = parseAbi(["function ROOT_NODE() view returns (bytes32)"]);
export const searchResolver = parseAbi(["function gateways() view returns (string[])"]);
