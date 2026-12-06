// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RoutingUnits} from "../src/RoutingUnits.sol";
import {SponsoredMarket} from "../src/SponsoredMarket.sol";
import {TitleAwarder} from "../src/TitleAwarder.sol";
import {Ether8Routing} from "../script/Ether8Routing.sol";
import {Ether8Sponsored} from "../script/Ether8Sponsored.sol";
import {Scoring} from "./base/Scoring.sol";

interface IAuctionBids {
    function submitBid(uint256 maxPrice, uint128 amount, address owner, bytes calldata hookData)
        external
        returns (uint256);
    function exitBid(uint256 bidId) external;
    function claimTokens(uint256 bidId) external;
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @dev Sells routing units in the deployed auction factory on a Sepolia fork.
contract SponsoredTest is Scoring, Ether8Sponsored {
    string internal constant FEATURED = "featured.swap-eth-usd";
    /// @dev One USDC per unit; both have six decimals.
    uint256 internal constant ONE = 1 << 96;
    uint256 internal constant TICK = ONE / 10_000;
    uint256 internal constant FLOOR_PRICE = 100 * TICK;

    Sponsored internal s;
    IERC20 internal usdc;
    address internal auction;
    /// @dev The epoch of the auction; its units are for the next one.
    uint64 internal sale;

    function setUp() public override {
        super.setUp();
        vm.startPrank(operator);
        s = _deploySponsored(c, operator);
        vm.stopPrank();
        usdc = IERC20(c.usdc);
    }

    function _sponsor(Config memory c, address operator_)
        internal
        view
        override(Ether8Routing, Ether8Sponsored)
        returns (address)
    {
        return Ether8Sponsored._sponsor(c, operator_);
    }

    function test_unitHoldersAreFeatured() public {
        _openAfterScores();
        _bid(alpha, "m4-alpha", 6e6);
        _bid(beta, "m4-beta", 3e6);
        _claim(2);
        _awardNextEpoch();

        // nine USDC of demand at the floor: alpha holds two thirds of what was sold
        (address[] memory providers, uint32[] memory weights) = _weights(FEATURED);
        assertEq(providers.length, 2);
        assertEq(providers[0], alpha);
        assertEq(providers[1], beta);
        assertApproxEqAbs(weights[0], 6667, 1);
        assertEq(weights[0] + weights[1], 10_000);
        assertEq(_text(FEATURED, "status"), "live");
        assertEq(_text(FEATURED, "ranking"), "sponsored");
        assertEq(_text(FEATURED, "rankingRule"), "sponsored-v1");
        assertEq(_addr(FEATURED), alpha);
        assertEq(_addr("sponsored.swap-eth-usd"), alpha);
        assertEq(_addr("promoted.swap-eth-usd"), alpha);
        // the organic answers are untouched by the sale
        assertEq(_text(BEST, "ranking"), "organic");

        uint256 before = usdc.balanceOf(operator);
        s.market.sweep(INTENT, sale + 1);
        assertApproxEqAbs(usdc.balanceOf(operator) - before, 9e6, 10);
        assertEq(usdc.balanceOf(address(s.market)), 0);
    }

    /// @dev Claiming only a rival's bid, or none, decides nothing: the award waits for all of them.
    function test_theAwardWaitsForEveryClaim() public {
        _openAfterScores();
        _bid(alpha, "m4-alpha", 6e6);
        _bid(beta, "m4-beta", 3e6);
        vm.roll(block.number + 20);
        _round(sale, address(0));
        _publish(sale + 1);

        vm.expectPartialRevert(SponsoredMarket.ClaimsPending.selector);
        s.market.award(INTENT);

        IAuctionBids(auction).exitBid(1);
        IAuctionBids(auction).claimTokens(1);
        vm.expectPartialRevert(SponsoredMarket.ClaimsPending.selector);
        s.market.award(INTENT);

        IAuctionBids(auction).exitBid(0);
        IAuctionBids(auction).claimTokens(0);
        s.market.award(INTENT);
        assertEq(_text(FEATURED, "ranking"), "sponsored");
        assertEq(_addr(FEATURED), alpha);
    }

    function test_theScheduleMustFitTheEpochs() public {
        _round(genesis + 3, address(0));
        _goTo(genesis + 4, 10);
        SponsoredMarket.Terms memory terms = _terms(1e6);
        uint64 now_ = uint64(block.number);

        // 290 seconds to the next epoch are 24 blocks; claims may open 5 blocks later
        vm.startPrank(operator);
        vm.expectRevert(SponsoredMarket.InvalidSchedule.selector);
        s.market.open(INTENT, terms, now_ + 25, now_ + 26);
        vm.expectRevert(SponsoredMarket.InvalidSchedule.selector);
        s.market.open(INTENT, terms, now_ + 24, now_ + 30);
        s.market.open(INTENT, terms, now_ + 24, now_ + 29);
        vm.stopPrank();
    }

    function test_ineligibleBidsRevertWithTheirReason() public {
        truth[beta] = Measure(300, 3000, true); // scores below the floor
        _openAfterScores();

        _expectRejected(abi.encodeWithSignature("NotEligible(address)", beta));
        _bid(beta, "m4-beta", 1e6);

        _expectRejected(abi.encodeWithSignature("NotLiveProvider(address)", beta));
        _bid(beta, "m4-alpha", 1e6);

        _expectRejected(abi.encodeWithSignature("BidTooSmall(uint128,uint128)", 99_999, 100_000));
        _bid(alpha, "m4-alpha", 99_999);

        _expectRejected(abi.encodeWithSignature("CapExceeded(uint256,uint256)", 100e6 + 1, 100e6));
        _bid(alpha, "m4-alpha", 100e6 + 1);

        _bid(alpha, "m4-alpha", 1e6);
    }

    function test_unsoldUnitsLeaveTheScoreRankingFeatured() public {
        _open(1000e6); // more than anyone bids
        _bid(alpha, "m4-alpha", 1e6);
        vm.roll(block.number + 20);
        _awardNextEpoch();

        assertEq(_text(FEATURED, "ranking"), "organic");
        assertEq(_text(FEATURED, "rankingRule"), "organic-v1");
        assertEq(_data(FEATURED, "weights"), _data(BEST, "weights"));
    }

    function test_unitsStayWithEligibleProvidersAndWeighByTimeHeld() public {
        _openAfterScores();
        _bid(alpha, "m4-alpha", 6e6);
        _claim(1);
        (, RoutingUnits units) = s.market.sales(keccak256(bytes(INTENT)), sale + 1);
        uint256 held = units.balanceOf(alpha);
        assertGt(held, 0);

        vm.startPrank(alpha);
        address outsider = makeAddr("ether8-m6-outsider");
        vm.expectRevert(abi.encodeWithSelector(RoutingUnits.NotEligible.selector, outsider));
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        units.transfer(outsider, 1);

        // in and out within a block weighs nothing
        assertTrue(units.transfer(beta, held));
        vm.stopPrank();
        vm.prank(beta);
        assertTrue(units.transfer(alpha, held));
        assertEq(units.weightOf(beta), 0);

        vm.warp(uint256(units.CUTOFF()) + 1000);
        // nothing accrues after the epoch starts
        assertEq(units.weightOf(alpha), held * (units.CUTOFF() - units.ISSUED()));
    }

    function test_theOrderOfClaimsChangesNoWeight() public {
        _openAfterScores();
        _bid(alpha, "m4-alpha", 3e6);
        _bid(beta, "m4-beta", 3e6);
        (, RoutingUnits units) = s.market.sales(keccak256(bytes(INTENT)), sale + 1);

        vm.roll(block.number + 20);
        IAuctionBids(auction).exitBid(0);
        IAuctionBids(auction).exitBid(1);
        IAuctionBids(auction).claimTokens(0);
        // the second claim comes later, even after the epoch has begun
        vm.warp(uint256(units.CUTOFF()) + 1);
        IAuctionBids(auction).claimTokens(1);

        assertEq(units.balanceOf(alpha), units.balanceOf(beta));
        assertEq(units.weightOf(alpha), units.weightOf(beta));
    }

    function test_onlyTheMarketWritesFeatured() public {
        address[] memory one = new address[](1);
        uint32[] memory all = new uint32[](1);
        (one[0], all[0]) = (operator, 10_000);

        vm.startPrank(operator);
        vm.expectRevert(TitleAwarder.NotSponsor.selector);
        t.awarder.feature(INTENT, one, all, "sponsored", "x", true);
        vm.expectRevert(TitleAwarder.NotSponsor.selector);
        t.awarder.clearFeatured(INTENT);
        vm.stopPrank();
        assertEq(t.awarder.sponsor(), address(s.market));

        vm.expectRevert(SponsoredMarket.NoSale.selector);
        s.market.award(INTENT);
    }

    /// forge-config: default.isolate = true
    function test_validateGas() public {
        _openAfterScores();
        bytes memory data = abi.encode("m4-alpha");
        vm.prank(auction);
        uint256 before = gasleft();
        (bool ok,) = address(s.hook)
            .call(
                abi.encodeWithSignature(
                    "validate(uint256,uint128,address,address,bytes)", FLOOR_PRICE, 1e6, alpha, alpha, data
                )
            );
        console.log("validate gas, first bid of a provider", before - gasleft());
        assertTrue(ok);
    }

    function _openAfterScores() internal {
        _open(1e6);
    }

    /// @dev Score an epoch, then open the sale in the next one.
    function _open(uint128 requiredRaised) internal {
        uint64 scored = genesis + 3;
        _round(scored, address(0));
        sale = scored + 1;
        _goTo(sale, 10);

        SponsoredMarket.Terms memory terms = _terms(requiredRaised);
        vm.prank(operator);
        auction = s.market.open(INTENT, terms, uint64(block.number + 10), uint64(block.number + 12));
    }

    function _terms(uint128 requiredRaised) internal pure returns (SponsoredMarket.Terms memory) {
        return SponsoredMarket.Terms({
            units: 1000e6,
            floorPrice: FLOOR_PRICE,
            tickSpacing: TICK,
            requiredRaised: requiredRaised,
            cap: 100e6,
            minBid: 100_000,
            probationEpochs: 1
        });
    }

    function _bid(address provider, string memory label, uint128 amount) internal {
        deal(c.usdc, provider, amount);
        address permit2 = vm.envAddress("PERMIT2");
        vm.startPrank(provider);
        usdc.approve(permit2, amount);
        IPermit2(permit2).approve(c.usdc, auction, uint160(amount), uint48(block.timestamp + 1 hours));
        if (rejection.length != 0) {
            vm.expectRevert(rejection);
            delete rejection;
        }
        IAuctionBids(auction).submitBid(200 * TICK, amount, provider, abi.encode(label));
        vm.stopPrank();
    }

    bytes internal rejection;

    function _expectRejected(bytes memory reason) internal {
        rejection = abi.encodeWithSignature("ValidationHookCallFailed(bytes)", reason);
    }

    /// @dev After the auction, exit and claim the first `bids` bids, as anyone may.
    function _claim(uint256 bids) internal {
        vm.roll(block.number + 20);
        for (uint256 i; i < bids; ++i) {
            IAuctionBids(auction).exitBid(i);
        }
        for (uint256 i; i < bids; ++i) {
            IAuctionBids(auction).claimTokens(i);
        }
    }

    /// @dev Score the sale's epoch, then publish both rankings in the next one.
    function _awardNextEpoch() internal {
        _round(sale, address(0));
        _publish(sale + 1);
        s.market.award(INTENT);
    }
}
