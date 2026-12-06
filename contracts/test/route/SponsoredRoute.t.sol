// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {RouteHook} from "../../src/route/RouteHook.sol";
import {RouteSync} from "../../src/route/RouteSync.sol";
import {RouteBase} from "./base/RouteBase.sol";
import {SteeringTest} from "./Steering.t.sol";

/// @dev The whole steering suite again, on a sponsored pool.
contract SponsoredSteeringTest is SteeringTest {
    function setUp() public override {
        INTENT = "featured.swap-eth-usd";
        super.setUp();
    }
}

/// @dev What a sponsored pool weighs.
contract SponsoredRouteTest is RouteBase {
    address[] internal sellers;
    uint32[] internal units;

    function setUp() public {
        INTENT = "featured.swap-eth-usd";
        _deploy();
        sellers = _providers(2, "seller-");
        units = new uint32[](2);
        (units[0], units[1]) = (6000, 4000);
        _nextEpoch();
        _nextEpoch();
    }

    function test_weightsAreUnitsTimesScore() public {
        scores.setScore(sellers[0], 5000);
        scores.setScore(sellers[1], 9000);
        _publishAndSync(sellers, units);

        // 6000 x 5000 against 4000 x 9000: the second seller leads
        (address[] memory members, uint256[] memory weights) = _snapshot();
        assertEq(members[0], sellers[1]);
        assertEq(members[1], sellers[0]);
        assertEq(weights[0], 5455);
        assertEq(weights[1], 4545);
    }

    /// @dev Units that did not sell leave the score ranking, which is not weighed by scores again.
    function test_unsoldUnitsLeaveTheRankingAsItIs() public {
        scores.setScore(sellers[0], 5000);
        market.award(keccak256(bytes(BASE_INTENT)), _epoch(), false, sellers, units);
        hook.sync(INTENT);

        (address[] memory members, uint256[] memory weights) = _snapshot();
        assertEq(members[0], sellers[0]);
        assertEq(weights[0], 6000);
        assertEq(weights[1], 4000);
    }

    /// @dev A published ranking does not make a sponsored pool ready: only the award does.
    function test_syncWaitsForTheFeaturedAward() public {
        ranker.publish(keccak256(bytes(BASE_INTENT)), _epoch(), sellers, units);
        vm.expectRevert(RouteSync.NotPublished.selector);
        hook.sync(INTENT);
    }

    /// @dev Without a new award, the units of one epoch route to the end of the next only.
    function test_soldWeightsExpire() public {
        _publishAndSync(sellers, units);
        address buyer = _actor("late-buyer");
        _nextEpoch();
        _buy(buyer);

        _nextEpoch();
        bytes memory request = "late";
        bytes memory data = _hookData(_order(buyer, request), request);
        SwapParams memory params = _swapParams();
        vm.expectRevert(_hookRevert(abi.encodeWithSelector(RouteHook.SnapshotExpired.selector)));
        vm.prank(buyer);
        router.swap(key, params, PoolSwapTest.TestSettings(false, false), data);
    }

    function test_ordersFollowTheUnitWeights() public {
        _publishAndSync(sellers, units);
        address buyer = _actor("sponsored-buyer");
        uint256 first;
        for (uint256 i; i < 10; ++i) {
            (bytes32 id, address provider) = _buy(buyer);
            _deliver(id);
            if (provider == sellers[0]) ++first;
        }
        assertEq(first, 6);
    }

    function _snapshot() internal view returns (address[] memory members, uint256[] memory weights) {
        (,,,, members, weights,,) = hook.routing(INTENT);
    }
}
