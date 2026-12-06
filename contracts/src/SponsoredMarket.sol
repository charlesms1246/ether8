// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AuctionParameters, IAuction, IAuctionFactory, IEligibilityHook} from "./interfaces/ICca.sol";
import {IFeatured} from "./interfaces/IFeatured.sol";
import {OrganicRanker} from "./OrganicRanker.sol";
import {ProviderBook} from "./ProviderBook.sol";
import {RoutingUnits} from "./RoutingUnits.sol";
import {ScoreBook} from "./ScoreBook.sol";
import {TitleAwarder} from "./TitleAwarder.sol";
import {Weights} from "./Weights.sol";

/// @notice Sells the routing units of an intent for the next epoch in a continuous clearing auction
///         behind the eligibility hook, writes `featured.<intent>` from who holds them, and splits
///         the proceeds.
/// @dev Opening an auction is the owner's: the block schedule depends on block times, which only
///      it estimates. Awarding and sweeping are open to anyone and follow from the chain alone.
contract SponsoredMarket is IFeatured, Ownable {
    using SafeERC20 for IERC20;

    /// @notice The terms of one auction.
    struct Terms {
        uint128 units;
        /// @dev Currency per unit as a Q96 number, as the auction takes it.
        uint256 floorPrice;
        uint256 tickSpacing;
        /// @dev Below this the auction does not graduate, and bids are refunded.
        uint128 requiredRaised;
        /// @dev The most currency a provider, and a cluster, may commit.
        uint128 cap;
        /// @dev The least currency one bid may commit.
        uint128 minBid;
        uint64 probationEpochs;
    }

    struct Sale {
        address auction;
        RoutingUnits units;
    }

    string public constant RULE_VERSION = "sponsored-v1";
    /// @dev The auction counts its issuance schedule in these parts.
    uint256 internal constant MPS = 1e7;
    /// @dev A bid commits at least this part of the cap, so a provider's cap is at most this many
    ///      bids. Each costs about 155k gas to exit and claim before the award, work the keeper
    ///      spreads over its transactions: about 50M gas for 32 providers at their caps.
    uint256 internal constant MAX_BIDS_PER_CAP = 10;
    /// @dev The slot time of the chain, to place blocks against epochs. Missed slots only add time.
    uint256 internal constant SECONDS_PER_BLOCK = 12;

    IAuctionFactory public immutable FACTORY;
    IERC20 public immutable CURRENCY;
    IEligibilityHook public immutable HOOK;
    TitleAwarder public immutable AWARDER;
    OrganicRanker public immutable RANKER;
    ScoreBook public immutable SCORES;
    ProviderBook public immutable PROVIDERS;
    address public immutable PROBER_POOL;
    address public immutable REBATE_POOL;
    /// @notice The probers' part of the proceeds, in basis points; the rest is the buyers' rebate.
    uint256 public immutable PROBER_SHARE;

    /// @notice The sale of an intent's units for the epoch they route.
    mapping(bytes32 intent => mapping(uint64 epoch => Sale)) public sales;
    /// @notice The last epoch `featured.<intent>` was written for.
    mapping(bytes32 intent => uint64) public awardedEpoch;

    event Opened(bytes32 indexed intent, uint64 indexed epoch, address auction, address units);
    event Swept(address indexed auction, uint256 toProbers, uint256 toRebate);

    error AlreadyOpen();
    error NoSale();
    error ScoresNotReady();
    error InvalidSchedule();
    error InvalidTerms();
    error TooEarly();
    error InvalidShare();
    error NotAwarded();
    error ClaimsPending(uint256 unclaimed);

    constructor(
        IAuctionFactory factory,
        IERC20 currency,
        IEligibilityHook hook,
        TitleAwarder awarder,
        OrganicRanker ranker,
        address proberPool,
        address rebatePool,
        uint256 proberShare,
        address owner
    ) Ownable(owner) {
        if (proberShare > Weights.TOTAL) revert InvalidShare();
        FACTORY = factory;
        CURRENCY = currency;
        HOOK = hook;
        AWARDER = awarder;
        RANKER = ranker;
        SCORES = ranker.SCORES();
        PROVIDERS = ranker.PROVIDERS();
        PROBER_POOL = proberPool;
        REBATE_POOL = rebatePool;
        PROBER_SHARE = proberShare;
    }

    /// @notice Open the auction of `intent` for the next epoch. Bids are judged on the scores of the
    ///         last epoch. The units are issued evenly from now to `endBlock`, which must come before
    ///         that epoch; claims must open within its first fifth, to leave time for the award.
    function open(string calldata intent, Terms calldata terms, uint64 endBlock, uint64 claimBlock)
        external
        onlyOwner
        returns (address auction)
    {
        uint64 epoch = _scoredEpoch();
        bytes32 key = keccak256(bytes(intent));
        Sale storage sale = sales[key][epoch + 1];
        if (sale.auction != address(0)) revert AlreadyOpen();
        if (uint256(terms.minBid) * MAX_BIDS_PER_CAP < terms.cap) revert InvalidTerms();
        _checkSchedule((epoch + 1) * SCORES.EPOCH_SECONDS(), endBlock, claimBlock);

        RoutingUnits units = new RoutingUnits(SCORES, intent, (epoch + 1) * SCORES.EPOCH_SECONDS(), terms.units);
        auction = _create(units, terms, endBlock, claimBlock, keccak256(abi.encode(key, epoch + 1)));
        (sale.auction, sale.units) = (auction, units);
        units.fund(auction);
        IAuction(auction).onTokensReceived();
        _register(auction, intent, epoch - 1, terms);
        emit Opened(key, epoch + 1, auction, address(units));
    }

    /// @notice Write `featured.<intent>` for the current epoch. If its auction graduated, each
    ///         provider that still meets the floor weighs what it held, once every bid has been
    ///         exited and claimed (anyone may do that for a bidder); otherwise, or if none holds
    ///         any, the score ranking stands in. If claims are still unfinished when the epoch ends,
    ///         it gets no new `featured.` title.
    function award(string calldata intent) external {
        uint64 epoch = _scoredEpoch();
        bytes32 key = keccak256(bytes(intent));
        Sale memory sale = sales[key][epoch];
        if (sale.auction == address(0)) revert NoSale();
        if (block.number < IAuction(sale.auction).claimBlock()) revert TooEarly();

        IAuction(sale.auction).checkpoint();
        if (IAuction(sale.auction).isGraduated()) _requireClaimed(sale);
        awardedEpoch[key] = epoch;

        (bool sold, address[] memory providers, uint32[] memory weights) = featured(intent);
        if (sold) {
            AWARDER.feature(intent, providers, weights, "sponsored", RULE_VERSION, true);
            return;
        }
        if (providers.length == 0) {
            AWARDER.clearFeatured(intent);
            return;
        }
        bool claimed = true;
        for (uint256 i; i < providers.length; ++i) {
            (ProviderBook.Status status,,) = PROVIDERS.providerOf(providers[i]);
            claimed = claimed && status == ProviderBook.Status.Claimed;
        }
        AWARDER.feature(intent, providers, weights, "organic", RANKER.ruleVersion(), claimed);
    }

    /// @notice What the current epoch's `featured.<intent>` was written from, once awarded: the
    ///         unit holders' weights if `sold`, otherwise the score ranking.
    function featured(string calldata intent)
        public
        view
        returns (bool sold, address[] memory providers, uint32[] memory weights)
    {
        uint64 epoch = SCORES.currentEpoch();
        bytes32 key = keccak256(bytes(intent));
        if (awardedEpoch[key] != epoch) revert NotAwarded();
        if (IAuction(sales[key][epoch].auction).isGraduated()) {
            (providers, weights) = holdings(intent, epoch);
            if (providers.length != 0) return (true, providers, weights);
        }
        (providers, weights) = RANKER.rank(intent, epoch - 1);
    }

    /// @notice The weights, in basis points and largest first, that the units of `epoch` give. Equal
    ///         holdings keep the order of the providers' first bids; one that never bid comes last.
    function holdings(string calldata intent, uint64 epoch)
        public
        view
        returns (address[] memory providers, uint32[] memory weights)
    {
        Sale memory sale = sales[keccak256(bytes(intent))][epoch];
        if (sale.auction == address(0)) revert NoSale();

        address[] memory members = PROVIDERS.membersOf(intent);
        uint256[] memory order = new uint256[](members.length);
        uint256[] memory power = new uint256[](members.length);
        for (uint256 i; i < members.length; ++i) {
            address member = members[i];
            (uint256 rank, uint256 weight) = _holding(sale, intent, epoch, member);

            uint256 j = i;
            for (; j > 0 && order[j - 1] > rank; --j) {
                (members[j], order[j], power[j]) = (members[j - 1], order[j - 1], power[j - 1]);
            }
            (members[j], order[j], power[j]) = (member, rank, weight);
        }
        return Weights.split(members, power);
    }

    /// @dev The place of `member` among equal holdings, and its weight: none below the floor.
    function _holding(Sale memory sale, string calldata intent, uint64 epoch, address member)
        internal
        view
        returns (uint256 rank, uint256 weight)
    {
        (, uint128 firstBid) = HOOK.committedBy(sale.auction, member);
        rank = firstBid == 0 ? type(uint256).max : firstBid;
        if (SCORES.eligible(member, intent, epoch - 1)) weight = sale.units.weightOf(member);
    }

    /// @notice Collect what the sale of `epoch` raised and split it. Nothing was raised if its
    ///         auction did not graduate. The auction allows this once.
    function sweep(string calldata intent, uint64 epoch) external {
        address auction = sales[keccak256(bytes(intent))][epoch].auction;
        if (auction == address(0)) revert NoSale();
        uint256 before = CURRENCY.balanceOf(address(this));
        IAuction(auction).sweepCurrency();
        uint256 raised = CURRENCY.balanceOf(address(this)) - before;

        uint256 toProbers = raised * PROBER_SHARE / Weights.TOTAL;
        CURRENCY.safeTransfer(PROBER_POOL, toProbers);
        CURRENCY.safeTransfer(REBATE_POOL, raised - toProbers);
        emit Swept(auction, toProbers, raised - toProbers);
    }

    function _create(RoutingUnits units, Terms calldata terms, uint64 endBlock, uint64 claimBlock, bytes32 salt)
        internal
        returns (address)
    {
        bytes memory parameters = abi.encode(_parameters(terms, endBlock, claimBlock));
        return FACTORY.create(address(units), terms.units, parameters, salt);
    }

    function _register(address auction, string calldata intent, uint64 scoreEpoch, Terms calldata terms) internal {
        HOOK.register(
            auction, IEligibilityHook.Rules(intent, scoreEpoch, terms.probationEpochs, terms.cap, terms.minBid)
        );
    }

    /// @dev Sends the unsold units back, after which what the auction still holds is what bidders have
    ///      not claimed. Rounding leaves a little behind; less than a basis point of what was sold
    ///      cannot move a weight.
    function _requireClaimed(Sale memory sale) internal {
        IAuction auction = IAuction(sale.auction);
        if (auction.sweepUnsoldTokensBlock() == 0) auction.sweepUnsoldTokens();
        uint256 unclaimed = sale.units.balanceOf(sale.auction);
        if (unclaimed > auction.totalCleared() / Weights.TOTAL) revert ClaimsPending(unclaimed);
    }

    function _checkSchedule(uint256 start, uint64 endBlock, uint64 claimBlock) internal view {
        uint256 claimsBy = start + SCORES.EPOCH_SECONDS() / 5;
        if (
            // forge-lint: disable-next-line(block-timestamp)
            endBlock > block.number + (start - block.timestamp) / SECONDS_PER_BLOCK
                // forge-lint: disable-next-line(block-timestamp)
                || claimBlock > block.number + (claimsBy - block.timestamp) / SECONDS_PER_BLOCK
        ) revert InvalidSchedule();
    }

    /// @dev The current epoch, once the one before it is scored.
    function _scoredEpoch() internal view returns (uint64 epoch) {
        epoch = SCORES.currentEpoch();
        if (SCORES.lastClosed() < epoch - 1) revert ScoresNotReady();
    }

    function _parameters(Terms calldata terms, uint64 endBlock, uint64 claimBlock)
        internal
        view
        returns (AuctionParameters memory p)
    {
        // field by field: one constructor call runs out of stack
        p.currency = address(CURRENCY);
        p.tokensRecipient = address(this);
        p.fundsRecipient = address(this);
        // forge-lint: disable-next-line(unsafe-typecast)
        p.startBlock = uint64(block.number);
        p.endBlock = endBlock;
        p.claimBlock = claimBlock;
        p.tickSpacing = terms.tickSpacing;
        p.validationHook = address(HOOK);
        p.floorPrice = terms.floorPrice;
        p.requiredCurrencyRaised = terms.requiredRaised;
        p.auctionStepsData = _evenSteps(endBlock);
    }

    /// @dev One step at the even rate, and a last block that takes the rounding remainder.
    function _evenSteps(uint64 endBlock) internal view returns (bytes memory) {
        if (endBlock < block.number + 2) revert InvalidSchedule();
        uint256 blocks = endBlock - block.number;
        uint256 rate = MPS / blocks;
        if (rate == 0) revert InvalidSchedule();
        // a rate is at most half of MPS, below 2^24, and a block count far below 2^40
        // forge-lint: disable-next-line(unsafe-typecast)
        return abi.encodePacked(uint24(rate), uint40(blocks - 1), uint24(MPS - rate * (blocks - 1)), uint40(1));
    }
}
