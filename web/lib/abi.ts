// The parts of the deployed contracts this site reads. Sources: contracts/src in this repository,
// ENSv2 (`v2-mainnet-deployment-1`), the CCA fork's EligibilityHook and the ERC-8004 registry.
import { parseAbi, parseAbiItem } from "viem";

export const universalResolverAbi = parseAbi([
  "function ROOT_REGISTRY() view returns (address)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "error ResolverNotFound(bytes name)",
  "error ResolverError(bytes errorData)",
  "error HttpError(uint16 status, string message)",
]);

export const resolverAbi = parseAbi([
  "function multicall(bytes[] calls) returns (bytes[])",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);

export const searchResolverAbi = parseAbi([
  "function RESOLVER() view returns (address)",
  "function dictionary() view returns (bytes32)",
  "function gateways() view returns (string[])",
  "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
]);

export const registryAbi = parseAbi([
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function getTokenId(uint256 anyId) view returns (uint256)",
  "function latestOwnerOf(uint256 tokenId) view returns (address)",
]);

export const labelRegistered = parseAbiItem(
  "event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)",
);

export const awarderAbi = parseAbi([
  "function owner() view returns (address)",
  "function RESOLVER() view returns (address)",
  "function ROOT_REGISTRY() view returns (address)",
  "function ALIASES() view returns (address)",
  "function sponsor() view returns (address)",
]);

export const rankerAbi = parseAbi([
  "function AWARDER() view returns (address)",
  "function SCORES() view returns (address)",
  "function PROVIDERS() view returns (address)",
]);

export const aliasesAbi = parseAbi(["function isCanonical(bytes32 node) view returns (bool)"]);

export const providerBookAbi = parseAbi([
  "function PROVIDER_REGISTRY() view returns (address)",
  "function MIN_BOND() view returns (uint256)",
  "function providers() view returns (address[])",
  "function membersOf(string intent) view returns (address[])",
  "function providerOf(address provider) view returns (uint8 status, uint64 joinedEpoch, uint128 bond)",
  "function clusterOf(address account) view returns (uint256)",
]);

export const claimed = parseAbiItem(
  "event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster)",
);

export const scoreBookAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function lastClosed() view returns (uint64)",
  "function FLOOR() view returns (uint16)",
  "function EPOCH_SECONDS() view returns (uint32)",
  "function COMMIT_WINDOW() view returns (uint32)",
  "function REVEAL_END() view returns (uint32)",
  "function PROBERS_PER_PROVIDER() view returns (uint8)",
  "function MIN_REVEALS() view returns (uint8)",
  "function scoreOf(address provider, uint64 epoch) view returns (uint16 score, bool known)",
]);

export const scored = parseAbiItem("event Scored(uint64 indexed epoch, address indexed provider, uint16 score, uint256 reveals)");

export const routeHookAbi = parseAbi([
  "function RANKER() view returns (address)",
  "function poolManager() view returns (address)",
  "function USDC() view returns (address)",
  "function poolCount() view returns (uint16)",
  "function fees() view returns (uint128)",
  "function burned() view returns (uint128)",
  "function orderState(bytes32 id) view returns (uint8 status, uint32 time)",
  "function routing(string intent) view returns (uint64 epoch, uint32 version, uint256 price, uint256 fee, address[] members, uint256[] weights, int256[] credits, uint16 inactive)",
]);

const record =
  "(address buyer, address provider, uint40 price, uint40 fee, uint16 pool, uint32 due, uint24 window, bytes32 requestHash)";

export const routeEvents = [
  parseAbiItem(`event Opened(bytes32 indexed orderId, ${record} record)`),
  parseAbiItem(
    "event Routed(bytes32 indexed orderId, address indexed provider, uint256 price, uint32 ruleVersion, bytes32 selectionProof, uint16 inactiveMask)",
  ),
  parseAbiItem("event Delivered(bytes32 indexed orderId, bytes32 responseHash)"),
  parseAbiItem("event Released(bytes32 indexed orderId, address indexed provider, uint256 price)"),
  parseAbiItem("event Disputed(bytes32 indexed orderId, address indexed provider, address indexed buyer)"),
  parseAbiItem("event Refunded(bytes32 indexed orderId, address indexed provider, uint256 amount)"),
  parseAbiItem("event Burned(bytes32 indexed orderId, address indexed provider, uint256 price)"),
  parseAbiItem("event PoolCreated(bytes32 indexed intent, string name, bytes32 node, address ticket, uint16 id)"),
] as const;

/** M6: the sponsored market behind `TitleAwarder.sponsor()`, and its auctions. */
export const marketAbi = parseAbi([
  "function sales(bytes32 intent, uint64 epoch) view returns (address auction, address units)",
  "function awardedEpoch(bytes32 intent) view returns (uint64)",
  "function CURRENCY() view returns (address)",
]);

export const saleOpened = parseAbiItem("event Opened(bytes32 indexed intent, uint64 indexed epoch, address auction, address units)");

export const auctionAbi = parseAbi([
  "function isGraduated() view returns (bool)",
  "function startBlock() view returns (uint64)",
  "function endBlock() view returns (uint64)",
  "function claimBlock() view returns (uint64)",
  "function clearingPrice() view returns (uint256)",
  "function floorPrice() view returns (uint256)",
  "function currencyRaised() view returns (uint256)",
  "function totalSupply() view returns (uint128)",
]);

export const bidSubmitted = parseAbiItem("event BidSubmitted(uint256 indexed id, address indexed owner, uint256 priceQ96, uint128 amount)");

/** The errors a rejected bid can carry: the auction's wrapper and the EligibilityHook's reasons. */
export const bidErrorAbi = parseAbi([
  "error ValidationHookCallFailed(bytes reason)",
  "error UnknownAuction(address auction)",
  "error NotLiveProvider(address owner)",
  "error InProbation(uint64 untilEpoch)",
  "error NotEligible(address owner)",
  "error AccountNotListed(address account)",
  "error NoConsent(address account, uint8 reason)",
  "error BidTooSmall(uint128 amount, uint128 minBid)",
  "error CapExceeded(uint256 committed, uint256 cap)",
  "error ClusterCapExceeded(uint256 committed, uint256 cap)",
  "error Error(string)",
]);

export const identityAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);

/** ENSv2 PermissionedResolver: every text record written, with its key in clear. */
export const textUpdated = parseAbiItem(
  "event TextUpdated(uint256 indexed recordId, string indexed keyHash, string key, string value)",
);

export const erc20Abi = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

export const rolesChanged = parseAbiItem(
  "event EACRolesChanged(uint256 indexed resource, address indexed account, uint256 oldRoleBitmap, uint256 newRoleBitmap)",
);

/** The auction page: the CCA's tick spacing and cleared units, and its checkpoint and bid lifecycle events. */
export const auctionTerminalAbi = parseAbi([
  "function tickSpacing() view returns (uint256)",
  "function totalCleared() view returns (uint256)",
]);
export const checkpointUpdated = parseAbiItem("event CheckpointUpdated(uint256 blockNumber, uint256 clearingPriceQ96, uint24 cumulativeMps)");
export const bidExited = parseAbiItem("event BidExited(uint256 indexed bidId, address indexed owner, uint256 tokensFilled, uint256 currencyRefunded)");
export const tokensClaimed = parseAbiItem("event TokensClaimed(uint256 indexed bidId, address indexed owner, uint256 tokensFilled)");

/** The market's eligibility hook and its rules per auction; saleStatus exists from market v4 on. */
export const marketTerminalAbi = parseAbi([
  "function HOOK() view returns (address)",
  "function saleStatus(string intent, uint64 epoch) view returns (uint8)",
]);
export const eligibilityAbi = parseAbi([
  "struct Rules { string intent; uint64 scoreEpoch; uint64 probationEpochs; uint128 cap; uint128 minBid; }",
  "function rulesOf(address auction) view returns (Rules)",
]);

/** The provider console: a provider's bond and opt-ins per pool, and the hook's rule and opt-in events. */
export const routeBondAbi = parseAbi([
  "function bondOf(bytes32 intent, address provider) view returns (uint64 amount, uint64 reserved, uint32 open, uint40 unbondsAt, bool out, uint32 epoch, uint8 index)",
  "function optedIn(bytes32 intent, address provider, uint32 version) view returns (bool)",
]);
export const routeBondEvents = [
  parseAbiItem(
    "event RuleSet(bytes32 indexed intent, uint32 indexed version, (uint40 price, uint40 fee, uint32 deliveryWindow, uint24 challengeWindow, uint64 providerBond, uint32 maxRequestBytes, uint64 activeFrom) rule)",
  ),
  parseAbiItem("event OptedIn(bytes32 indexed intent, address indexed provider, uint32 indexed version, uint256 bond)"),
  parseAbiItem("event OptedOut(bytes32 indexed intent, address indexed provider, uint256 unbondsAt)"),
  parseAbiItem("event Frozen(bytes32 indexed intent, address indexed provider, uint8 index)"),
] as const;

/** The probe reports behind a score, and the latency reference the score divides by. */
export const revealed = parseAbiItem(
  "event Revealed(uint64 indexed epoch, address indexed provider, address indexed prober, uint32 latencyP50, uint16 availabilityBps, bool schemaOk)",
);
export const scoreRefAbi = parseAbi(["function LATENCY_REF() view returns (uint32)"]);
