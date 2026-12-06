// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {Escrow} from "../../src/route/Escrow.sol";
import {RouteHook} from "../../src/route/RouteHook.sol";
import {RouteBase} from "./base/RouteBase.sol";
import {LeanEscrow} from "./Escrow.t.sol";

/// @dev Random purchases and settlement calls, with random signatures and times. Every call is
///      also applied to the Lean transcription of `Escrow.apply`: the hook must succeed exactly
///      when Lean does and move the same amounts. There are no outside donations of claims.
contract EscrowHandler is RouteBase {
    address[] internal buyers;
    address[] internal provs;
    address internal reporter;
    bytes32[] public ids;
    mapping(bytes32 id => LeanEscrow.Order) internal ref;

    uint256 public mismatches;
    uint256 public releases;
    uint256 public burns;
    uint256 public refunds;

    constructor() {
        _deploy();
        buyers.push(_actor("inv-buyer-0"));
        buyers.push(_actor("inv-buyer-1"));
        provs = _providers(3, "inv-provider-");
        reporter = makeAddr("inv-reporter");
        _nextEpoch();
        _nextEpoch();
        _publishAndSync(provs, _equalWeights(3));
    }

    // Actions

    function buy(uint256 seed) external {
        address buyer = buyers[seed % 2];
        bytes memory request = abi.encodePacked("req", vm.toString(seed));
        RouteHook.Order memory order = _order(buyer, request);
        bytes memory data = _hookData(order, request);
        SwapParams memory p = _swapParams();
        vm.recordLogs();
        vm.prank(buyer);
        try router.swap(key, p, PoolSwapTest.TestSettings(false, false), data) {
            _captureRecords();
            bytes32 id = hook.orderId(order);
            ids.push(id);
            Escrow.Record memory o = rec[id];
            ref[id] = LeanEscrow.Order(o.price, o.fee, o.due, o.window, LeanEscrow.Status.opened, 0, 0);
        } catch {}
    }

    function deliver(uint256 i, bool good) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Open);
        Escrow.Record memory o = rec[id];
        bytes32 r = keccak256("ok");
        bytes memory sig = _receipt(good ? o.provider : o.buyer, id, r);
        try hook.deliver(id, rec[id], r, sig) {
            _agree(id, Escrow.Act.Deliver, good, true);
        } catch {
            _agree(id, Escrow.Act.Deliver, good, false);
        }
    }

    function release(uint256 i, bool good) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Delivered);
        Escrow.Record memory o = rec[id];
        bytes32 r = keccak256("ok");
        bytes memory buyerSig = _receipt(good ? o.buyer : o.provider, id, r);
        bytes memory provSig = _receipt(o.provider, id, r);
        try hook.release(id, rec[id], r, buyerSig, provSig) {
            _agree(id, Escrow.Act.Release, good, true);
        } catch {
            _agree(id, Escrow.Act.Release, good, false);
        }
    }

    function claimAfterWindow(uint256 i) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Delivered);
        try hook.claimAfterWindow(id, rec[id]) {
            _agree(id, Escrow.Act.ClaimAfterWindow, true, true);
        } catch {
            _agree(id, Escrow.Act.ClaimAfterWindow, true, false);
        }
    }

    function dispute(uint256 i, bool byBuyer) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Delivered);
        vm.prank(byBuyer ? rec[id].buyer : reporter);
        try hook.dispute(id, rec[id]) {
            _agree(id, Escrow.Act.Dispute, byBuyer, true);
        } catch {
            _agree(id, Escrow.Act.Dispute, byBuyer, false);
        }
    }

    function resolveDispute(uint256 i) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Disputed);
        try hook.resolveDispute(id, rec[id]) {
            _agree(id, Escrow.Act.ResolveDispute, true, true);
        } catch {
            _agree(id, Escrow.Act.ResolveDispute, true, false);
        }
    }

    function refund(uint256 i) external {
        if (ids.length == 0) return;
        bytes32 id = _choose(i, Escrow.Status.Open);
        try hook.refund(id, rec[id]) {
            _agree(id, Escrow.Act.Refund, true, true);
        } catch {
            _agree(id, Escrow.Act.Refund, true, false);
        }
    }

    /// @dev Rare: a slash freezes its provider, and with all three frozen nothing can be bought.
    function slash(uint256 i) external {
        if (ids.length == 0 || i % 16 != 0) return;
        bytes32 id = ids[i % ids.length];
        address provider = rec[id].provider;
        bytes memory a = _receipt(provider, id, keccak256("a"));
        bytes memory b = _receipt(provider, id, keccak256("b"));
        vm.prank(reporter);
        try hook.slash(id, rec[id], keccak256("a"), a, keccak256("b"), b) {} catch {}
    }

    function withdraw(uint256 seed) external {
        address[6] memory accounts = [buyers[0], buyers[1], provs[0], provs[1], provs[2], reporter];
        address account = accounts[seed % 6];
        if (hook.balanceOf(account) == 0) return;
        vm.prank(account);
        hook.withdraw();
    }

    function sweep() external {
        hook.sweep();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 40 minutes));
    }

    /// @dev Three times in four an order in the state the action needs, if there is one;
    ///      otherwise any order, so refusals are compared too.
    function _choose(uint256 i, Escrow.Status wanted) internal view returns (bytes32) {
        uint256 n = ids.length;
        if (i % 4 != 0) {
            for (uint256 j; j < n; ++j) {
                bytes32 id = ids[(i + j) % n];
                if (_status(id) == wanted) return id;
            }
        }
        return ids[i % n];
    }

    // Lean comparison

    function _agree(bytes32 id, Escrow.Act act, bool flag, bool succeeded) internal {
        LeanEscrow.Effect memory e = LeanEscrow.apply_(block.timestamp, ref[id], act, flag);
        if (e.ok != succeeded) {
            ++mismatches;
            return;
        }
        if (!e.ok) return;
        ref[id] = e.order;
        if (uint256(_status(id)) != uint256(e.order.status) + 1) ++mismatches;
        if (e.order.status == LeanEscrow.Status.released) ++releases;
        if (e.order.status == LeanEscrow.Status.burned) ++burns;
        if (e.order.status == LeanEscrow.Status.refunded) ++refunds;
    }

    // What the hook owes

    function obligations() external view returns (uint256 total) {
        for (uint256 i; i < ids.length; ++i) {
            Escrow.Record memory o = rec[ids[i]];
            Escrow.Status status = _status(ids[i]);
            if (status == Escrow.Status.Open || status == Escrow.Status.Delivered || status == Escrow.Status.Disputed) {
                total += uint256(o.price) + o.fee;
            }
        }
        total += hook.fees() + hook.burned();
        address[6] memory accounts = [buyers[0], buyers[1], provs[0], provs[1], provs[2], reporter];
        for (uint256 i; i < 6; ++i) {
            total += hook.balanceOf(accounts[i]);
        }
        for (uint256 i; i < 3; ++i) {
            (uint64 amount,,,,,,) = hook.bondOf(intentKey, provs[i]);
            total += amount;
        }
    }

    function claims() external view returns (uint256) {
        return _claims();
    }

    function orderCount() external view returns (uint256) {
        return ids.length;
    }
}

contract EscrowInvariantTest is StdInvariant, Test {
    EscrowHandler internal handler;

    function setUp() public {
        handler = new EscrowHandler();
        targetContract(address(handler));
    }

    /// @dev DC11/DC13/DC27-m in the donation-free harness: claims = Σ (price + fee) of unsettled
    ///      orders + unswept fees + unswept burned prices + owed balances + opt-in bonds.
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 150
    function invariant_conservation() public view {
        assertEq(handler.claims(), handler.obligations());
    }

    /// @dev Every settlement call succeeded exactly when Lean `Escrow.apply` allows it, so no
    ///      order is released, burned or refunded without its conditions.
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 150
    function invariant_matchesLeanApply() public view {
        assertEq(handler.mismatches(), 0);
    }

    /// @dev Shows that runs reach every end state, not only reverts.
    function afterInvariant() public view {
        console.log("orders, released, burned, refunded:", handler.orderCount(), handler.releases(), handler.burns());
        console.log("  refunded:", handler.refunds());
    }
}
