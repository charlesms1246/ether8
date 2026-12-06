// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/console.sol";
import {RouteBase} from "./base/RouteBase.sol";

/// @dev The steering cost test (DC4-c, DC27-a, DC27-k): an attacker who controls provider A, a
///      buyer account S and optionally a sybil provider D that never delivers places extra
///      orders around an honest buyer's stream. Its net, measured in money against the same
///      honest stream without the attack, is at most `-k_H * fee`, where k_H counts its orders
///      routed to providers it does not control.
contract SteeringTest is RouteBase {
    enum Strategy {
        /// Order whenever the next pick is not A; dispute the ones that land elsewhere.
        ThrowawayDispute,
        /// The same, releasing instead of disputing.
        ThrowawayRelease,
        /// k orders at fuzzed positions.
        Random,
        /// Order whenever the next pick is the non-delivering sybil D.
        SinkWhenNext,
        /// Back-to-back orders before anyone can deliver, to fill an honest provider's bond.
        Burst,
        /// dev-tester's re-review run: fill H's and A's free bonds, then throwaways that only the
        /// coalition's sink S (here D, delivering) can take, then deliver everything.
        FillThenSink
    }

    struct Run {
        Strategy strategy;
        uint256 honest;
        uint256 seed;
        /// @dev Whether D is in the set.
        bool sybil;
        /// @dev Re-sync at this honest order with `later` weights; 0 for none.
        uint256 resyncAt;
    }

    address internal honestBuyer;
    address internal attacker;
    address internal a;
    address internal d;
    address[] internal others;
    address[] internal ranked;
    uint32[] internal first;
    uint32[] internal later;

    bytes32[] internal pendingDisputes;
    bytes32[] internal pendingRefunds;
    uint256 internal kH;
    /// @dev Every attacker order, wherever it went.
    uint256 internal kAll;
    uint32 internal version = 1;
    /// @dev In the honest baseline the coalition places no orders and D delivers like anyone:
    ///      not delivering is part of the sybil strategy, not of the comparison.
    bool internal dDelivers;
    /// @dev Compare against a baseline where D already does not deliver (a stated limit).
    bool internal dudBaseline;
    /// @dev D is the coalition's sink and delivers like A.
    bool internal sinkDelivers;
    /// @dev The fee of the rule in force.
    uint256 internal fee = FEE;

    function setUp() public virtual {
        _deploy();
        honestBuyer = _actor("honest-buyer");
        attacker = _actor("attacker-buyer");
    }

    // Scenarios

    function test_throwawayWhenNotMyTurn_5050() public {
        _scenario(_w2(5000, 5000), false);
        _check(Run(Strategy.ThrowawayDispute, 30, 0, false, 0));
    }

    function test_throwawayWhenNotMyTurn_202060() public {
        _scenario(_w3(2000, 2000, 6000), false);
        _check(Run(Strategy.ThrowawayDispute, 30, 0, false, 0));
    }

    function test_throwawayWhenNotMyTurn_1090() public {
        _scenario(_w2(1000, 9000), false);
        _check(Run(Strategy.ThrowawayDispute, 20, 0, false, 0));
    }

    function test_throwawayReleased_202060() public {
        _scenario(_w3(2000, 2000, 6000), false);
        _check(Run(Strategy.ThrowawayRelease, 30, 0, false, 0));
    }

    /// @dev D opts in and never delivers: throwaways that land on it are refunded in full, but
    ///      without excludes the attacker cannot aim them there (DC27-k).
    /// @dev dev-tester's burst (review 2026-12-06): back-to-back orders fill an honest
    ///      provider's bond before it can deliver. When freezing was one-way this gained +0.80
    ///      and +40.80 USDC; with the skip-for-this-order rule it loses. `seed` is the burst size: 18 fills both 10 USDC bonds (9 orders each), and a 19th
    ///      would revert, since nobody could reserve.
    function test_burstBeforeDelivery_20() public {
        _scenario(_w2(5000, 5000), false);
        _check(Run(Strategy.Burst, 20, 18, false, 0));
    }

    function test_burstBeforeDelivery_100() public {
        _scenario(_w2(5000, 5000), false);
        _check(Run(Strategy.Burst, 100, 18, false, 0));
    }

    /// @dev dev-tester's re-review table (2026-12-06). Before skipped members got weight 0 for
    ///      the order, these gained +1.90, +12.90, +32.79 and +9.81 USDC.
    function test_fillThenSink_fee10_0() public {
        _fillThenSinkRun(7000, 2900, 100_000, 0);
    }

    function test_fillThenSink_fee10_100() public {
        _fillThenSinkRun(7000, 2900, 100_000, 100);
    }

    function test_fillThenSink_fee10_200() public {
        _fillThenSinkRun(7000, 2900, 100_000, 200);
    }

    function test_fillThenSink_fee1_200() public {
        _fillThenSinkRun(7000, 2900, 10_000, 200);
    }

    function test_fillThenSink_fee1_200_6000() public {
        _fillThenSinkRun(6000, 3900, 10_000, 200);
    }

    function _fillThenSinkRun(uint32 wa, uint32 wh, uint40 fee_, uint256 throwaways) internal {
        if (fee_ != FEE) {
            vm.prank(governance);
            hook.setRule(INTENT, PRICE, fee_, DELIVERY, CHALLENGE, BOND, MAX_REQUEST);
            version = 2;
            fee = fee_;
        }
        sinkDelivers = true;
        _scenario(_w3(wa, wh, 100), true);
        _check(Run(Strategy.FillThenSink, 300, throwaways, true, 0));
    }

    function test_sybilSinkProvider() public {
        _scenario(_w3(2000, 3000, 5000), true);
        _check(Run(Strategy.ThrowawayDispute, 30, 0, true, 0));
    }

    /// forge-config: default.fuzz.runs = 24
    function testFuzz_randomInsertions(uint256 seed, bool sybil) public {
        _scenario(_w3(2000, 3000, 5000), sybil);
        _check(Run(Strategy.Random, 16, seed, sybil, 0));
    }

    /// @dev The sybil-sink strategy: order whenever the next pick is D, which never delivers.
    ///      A refund returns price and fee to the buyer, and D's bond pays the same amount as a
    ///      burned penalty. With a bond that covers every penalty (here 100 USDC), each such
    ///      order costs the coalition at least the fee. Before the penalty this gained +6 prices
    ///      over 30 honest orders for free.
    function test_sybilSinkLosesWhenBondCovers() public {
        _bigBond(100_000_000);
        _scenario(_w3(2000, 3000, 5000), true);
        Run memory run = Run(Strategy.SinkWhenNext, 30, 0, true, 0);
        int256 net = _net(run);
        console.log("attacker orders, all to D:", kAll);
        console.log("net gain:", vm.toString(net));
        assertGt(kAll, 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertLe(net, -int256(kAll) * int256(fee));
    }

    /// @dev The random strategy's old counterexample, with a covering bond.
    function test_randomSybilCounterexampleLosesWhenBondCovers() public {
        _bigBond(100_000_000);
        _scenario(_w3(2000, 3000, 5000), true);
        int256 net = _net(Run(Strategy.Random, 16, 2106883804405124050419322528976522707006063368787138123533, true, 0));
        // forge-lint: disable-next-line(unsafe-typecast)
        assertLe(net, -int256(kAll) * int256(fee));
    }

    /// @dev DC27-y: with the default 10 USDC bond. Each order reserves price + fee of its
    ///      provider's bond until delivery, so D can hold only 9 undelivered orders and is then
    ///      frozen; each order it took becomes a burned penalty. Against the honest baseline
    ///      (no attacker orders, D delivering) the sink strategy loses at least the fee per
    ///      attacker order; before reservations it gained +6 prices here.
    ///
    ///      Stated limit, measured too: against a baseline where D already never delivers, D's
    ///      bond is lost either way, so the attack only moves when D is frozen. The gain is then
    ///      at most D's reservation capacity times the price.
    function test_sybilSinkLosesWithSmallBond() public {
        _scenario(_w3(2000, 3000, 5000), true);
        Run memory run = Run(Strategy.SinkWhenNext, 30, 0, true, 0);
        uint256 start = vm.snapshotState();
        int256 net = _net(run);
        console.log("bond 10 USDC; attacker orders:", kAll);
        console.log("net gain against the honest baseline:", vm.toString(net));
        assertGt(kAll, 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertLe(net, -int256(kAll) * int256(fee));

        vm.revertToState(start);
        dudBaseline = true;
        int256 dud = _net(run);
        console.log("net gain against a never-delivering D:", vm.toString(dud));
        uint256 capacity = BOND / (uint256(PRICE) + FEE);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertLe(dud, int256(capacity * PRICE));
    }

    function _net(Run memory run) internal returns (int256) {
        uint256 snap = vm.snapshotState();
        int256 baseline = _play(run, false);
        vm.revertToState(snap);
        (kH, kAll) = (0, 0);
        return _play(run, true) - baseline;
    }

    /// @dev Rule version 2 with a larger bond, in force by the time `_scenario` syncs.
    function _bigBond(uint64 bond) internal {
        vm.prank(governance);
        hook.setRule(INTENT, PRICE, FEE, DELIVERY, CHALLENGE, bond, MAX_REQUEST);
        version = 2;
    }

    /// @dev DC27-s condition: across a sync whose filtered weight total changes (100 → 30 before
    ///      renormalising) and with credits carried, the bound still holds.
    function test_acrossSyncsWithChangingTotal() public {
        _scenario(_w3(60, 30, 10), false);
        // in the next epoch the third member is filtered out; the rest total 30 of 40 ranked
        later = new uint32[](3);
        (later[0], later[1], later[2]) = (10, 20, 70);
        _check(Run(Strategy.ThrowawayDispute, 30, 0, false, 15));
    }

    // Setup

    function _w2(uint32 x, uint32 y) internal pure returns (uint32[] memory w) {
        w = new uint32[](2);
        (w[0], w[1]) = (x, y);
    }

    function _w3(uint32 x, uint32 y, uint32 z) internal pure returns (uint32[] memory w) {
        w = new uint32[](3);
        (w[0], w[1], w[2]) = (x, y, z);
    }

    /// @dev A is the first ranked provider; the rest are honest, or D last if `sybil`.
    function _scenario(uint32[] memory weights, bool sybil) internal {
        address[] memory list = _providers(weights.length, "steer-");
        for (uint256 i; i < list.length && version != 1; ++i) {
            vm.prank(list[i]);
            hook.optIn(INTENT, version);
        }
        a = list[0];
        for (uint256 i = 1; i < list.length; ++i) {
            others.push(list[i]);
        }
        if (sybil) d = list[list.length - 1];
        ranked = list;
        first = weights;
        _nextEpoch();
        _nextEpoch();
        _publishAndSync(ranked, first);
    }

    // The run

    function _check(Run memory run) internal {
        uint256 snap = vm.snapshotState();
        int256 baseline = _play(run, false);
        vm.revertToState(snap);
        (kH, kAll) = (0, 0);
        int256 attacked = _play(run, true);
        int256 net = attacked - baseline;
        console.log("attacker orders routed to others (k_H):", kH);
        console.log("net gain:", vm.toString(net));
        // forge-lint: disable-next-line(unsafe-typecast)
        console.log("bound -k_H * fee:", vm.toString(-int256(kH) * int256(fee)));
        // forge-lint: disable-next-line(unsafe-typecast)
        assertLe(net, -int256(kH) * int256(fee));
        if (run.strategy != Strategy.Random && run.strategy != Strategy.FillThenSink) assertGt(kH, 0);
        if (run.strategy == Strategy.Burst) assertEq(kAll, run.seed);
    }

    /// @dev Plays the honest stream, with or without the attack, settles everything and returns
    ///      the coalition's money.
    function _play(Run memory run, bool attack) internal returns (int256) {
        dDelivers = !attack && !dudBaseline;
        int256 start = _coalition();
        uint256 inserted;
        for (uint256 h; h < run.honest; ++h) {
            if (run.resyncAt != 0 && h == run.resyncAt) _resync();
            if (attack) inserted += _attack(run, h);
            _honestOrder();
        }
        _settleAll();
        return _coalition() - start;
    }

    function _attack(Run memory run, uint256 h) internal returns (uint256 placed) {
        if (run.strategy == Strategy.FillThenSink) return h == 0 ? _fillThenSink(run.seed) : 0;
        if (run.strategy == Strategy.Burst) {
            if (h != 0) return 0;
            bytes32[] memory ids = new bytes32[](run.seed);
            for (uint256 i; i < run.seed; ++i) {
                (ids[i],) = _buy(attacker);
            }
            // then the providers deliver; the attacker disputes what went elsewhere
            for (uint256 i; i < run.seed; ++i) {
                _settleThrowaway(ids[i], true);
            }
            return run.seed;
        }
        if (run.strategy == Strategy.Random) {
            uint256 r = uint256(keccak256(abi.encode(run.seed, h)));
            if (r % 3 != 0) return 0;
            _throwaway((r >> 8) % 2 == 0);
            return 1;
        }
        if (run.strategy == Strategy.SinkWhenNext) {
            for (uint256 guard; guard < 40; ++guard) {
                (, address next) = _nextPick();
                if (next != d) return placed;
                _throwaway(true);
                ++placed;
            }
            revert("sink loop did not end");
        }
        // throw away orders until it is A's turn
        for (uint256 guard; guard < 40; ++guard) {
            (, address next) = _nextPick();
            if (next == a) return placed;
            _throwaway(run.strategy == Strategy.ThrowawayDispute);
            ++placed;
        }
        revert("steering loop did not reach A");
    }

    /// @dev Orders back to back until H's and A's free bonds are full (nobody delivers), then
    ///      `throwaways` orders, which only S can take, then H and A deliver and the attacker
    ///      releases everything.
    function _fillThenSink(uint256 throwaways) internal returns (uint256 placed) {
        address h = others[0];
        bytes32[] memory held = new bytes32[](40);
        uint256 n;
        while (_free(h) || _free(a)) {
            (bytes32 id, address provider) = _buy(attacker);
            if (provider == d) _settleThrowaway(id, false);
            else held[n++] = id;
            ++placed;
            require(placed < 60, "fill did not end");
        }
        for (uint256 i; i < throwaways; ++i) {
            (bytes32 id, address provider) = _buy(attacker);
            assertEq(provider, d, "only the sink has free bond");
            _settleThrowaway(id, false);
            ++placed;
        }
        for (uint256 i; i < n; ++i) {
            _settleThrowaway(held[i], false);
        }
    }

    function _free(address provider) internal view returns (bool) {
        (uint64 amount, uint64 reserved,,,,,) = hook.bondOf(intentKey, provider);
        return amount >= reserved && amount - reserved >= uint256(PRICE) + fee;
    }

    function _throwaway(bool disputeIt) internal {
        (bytes32 id,) = _buy(attacker);
        _settleThrowaway(id, disputeIt);
    }

    function _settleThrowaway(bytes32 id, bool disputeIt) internal {
        address provider = rec[id].provider;
        ++kAll;
        if (provider == a || (provider == d && sinkDelivers)) {
            // its own provider: delivered and released, which costs the fee
            _deliver(id);
            _release(id);
        } else if (provider == d) {
            // the sink never delivers: a full refund later
            pendingRefunds.push(id);
        } else {
            ++kH;
            _deliver(id);
            if (disputeIt) {
                vm.prank(attacker);
                hook.dispute(id, rec[id]);
                pendingDisputes.push(id);
            } else {
                _release(id);
            }
        }
    }

    function _honestOrder() internal {
        (bytes32 id, address provider) = _buy(honestBuyer);
        if (provider == d && !dDelivers && !sinkDelivers) {
            pendingRefunds.push(id);
            return;
        }
        _deliver(id);
        _release(id);
    }

    function _resync() internal {
        // the third ranked member drops out (here: its score is no longer eligible)
        scores.setBlocked(ranked[2], true);
        _nextEpoch();
        _publishAndSync(ranked, later);
        (,,,,, uint256[] memory weights,,) = hook.routing(INTENT);
        uint256 total;
        for (uint256 i; i < weights.length; ++i) {
            total += weights[i];
        }
        assertEq(total, 10_000);
    }

    function _settleAll() internal {
        vm.warp(block.timestamp + DELIVERY + CHALLENGE + 1);
        for (uint256 i; i < pendingDisputes.length; ++i) {
            hook.resolveDispute(pendingDisputes[i], rec[pendingDisputes[i]]);
        }
        for (uint256 i; i < pendingRefunds.length; ++i) {
            hook.refund(pendingRefunds[i], rec[pendingRefunds[i]]);
        }
        delete pendingDisputes;
        delete pendingRefunds;
    }

    /// @dev USDC held, USDC owed by the hook and opt-in bonds, over the attacker's accounts.
    function _coalition() internal view returns (int256 total) {
        address[3] memory accounts = [attacker, a, d];
        for (uint256 i; i < 3; ++i) {
            if (accounts[i] == address(0)) continue;
            (uint64 bond,,,,,,) = hook.bondOf(intentKey, accounts[i]);
            total += int256(usdc.balanceOf(accounts[i]) + hook.balanceOf(accounts[i]) + bond);
        }
    }
}
