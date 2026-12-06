// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test} from "forge-std/Test.sol";
import {Escrow} from "../../src/route/Escrow.sol";

/// @dev A literal transcription of `Ether8.Escrow.apply` in `lean/Ether8/Escrow.lean`, on Lean's
///      own order record. `ok = false` is `none`.
library LeanEscrow {
    enum Status {
        opened,
        delivered,
        disputed,
        released,
        refunded,
        burned
    }

    struct Order {
        uint256 price;
        uint256 fee;
        uint256 due;
        uint256 window;
        Status status;
        uint256 deliveredAt;
        uint256 disputedAt;
    }

    struct Effect {
        bool ok;
        Order order;
        uint256 paidOut;
        uint256 accrued;
        uint256 burnt;
    }

    function apply_(uint256 time, Order memory o, Escrow.Act act, bool flag) internal pure returns (Effect memory e) {
        e.order = o;
        if (act == Escrow.Act.Deliver) {
            if (o.status == Status.opened && flag && time < o.due) {
                e.ok = true;
                e.order.status = Status.delivered;
                e.order.deliveredAt = time;
            }
        } else if (act == Escrow.Act.Release) {
            if ((o.status == Status.delivered || o.status == Status.disputed) && flag) {
                e.ok = true;
                e.order.status = Status.released;
                (e.paidOut, e.accrued) = (o.price, o.fee);
            }
        } else if (act == Escrow.Act.ClaimAfterWindow) {
            if (o.status == Status.delivered && o.deliveredAt + o.window < time) {
                e.ok = true;
                e.order.status = Status.released;
                (e.paidOut, e.accrued) = (o.price, o.fee);
            }
        } else if (act == Escrow.Act.Dispute) {
            if (o.status == Status.delivered && flag && time <= o.deliveredAt + o.window) {
                e.ok = true;
                e.order.status = Status.disputed;
                e.order.disputedAt = time;
            }
        } else if (act == Escrow.Act.ResolveDispute) {
            if (o.status == Status.disputed && o.disputedAt + o.window < time) {
                e.ok = true;
                e.order.status = Status.burned;
                (e.accrued, e.burnt) = (o.fee, o.price);
            }
        } else {
            if (o.status == Status.opened && o.due < time) {
                e.ok = true;
                e.order.status = Status.refunded;
                e.paidOut = o.price + o.fee;
            }
        }
    }
}

/// @dev Keeps the order as the hook does: one packed word plus the record passed back.
contract EscrowHarness {
    Escrow.Record internal _r;
    uint256 internal _word;

    function open(uint40 price, uint40 fee, uint32 due, uint24 window) external {
        _r = Escrow.Record(address(1), address(2), price, fee, 1, due, window, keccak256("request"));
        _word = Escrow.commitment(_r) | (uint256(Escrow.Status.Open) << 32);
    }

    function act(Escrow.Act a, bool authorized, uint256 time) external returns (Escrow.Effect memory e) {
        (Escrow.Order memory o, uint256 commit) = Escrow.unpack(_word, _r);
        e = Escrow.applyAct(o, a, authorized, time);
        _word = Escrow.pack(commit, o);
    }

    function order() external view returns (Escrow.Order memory o) {
        (o,) = Escrow.unpack(_word, _r);
    }

    function held() external view returns (uint256) {
        (Escrow.Order memory o,) = Escrow.unpack(_word, _r);
        return Escrow.held(o);
    }

    /// @dev A record that differs in any field is refused.
    function actWith(Escrow.Record memory r, Escrow.Act a, uint256 time) external returns (Escrow.Effect memory e) {
        (Escrow.Order memory o, uint256 commit) = Escrow.unpack(_word, r);
        e = Escrow.applyAct(o, a, true, time);
        _word = Escrow.pack(commit, o);
    }
}

contract EscrowTest is Test {
    EscrowHarness internal h;

    function setUp() public {
        h = new EscrowHarness();
    }

    /// @dev Random action sequences: the library reverts exactly when Lean returns `none`, and
    ///      otherwise moves the same amounts to the same state. Each step also keeps
    ///      `held' + paidOut + accrued + burnt = held` (Lean `apply_balance`).
    function testFuzz_matchesLeanApply(uint256 seed, uint40 price, uint40 fee, uint24 window) public {
        uint32 due = 1000;
        h.open(price, fee, due, window);
        LeanEscrow.Order memory ref = LeanEscrow.Order(price, fee, due, window, LeanEscrow.Status.opened, 0, 0);
        uint256 time = 900;
        for (uint256 j; j < 12; ++j) {
            uint256 r = uint256(keccak256(abi.encode(seed, j)));
            // small steps, so the boundaries are hit
            time += r % 3 == 0 ? (r >> 8) % 3 : (r >> 8) % (uint256(window) + 200);
            Escrow.Act a = Escrow.Act(r % 6);
            bool flag = (r >> 40) % 4 != 0;
            ref = _compare(ref, a, flag, time);
        }
    }

    function _compare(LeanEscrow.Order memory ref, Escrow.Act a, bool flag, uint256 time)
        internal
        returns (LeanEscrow.Order memory)
    {
        LeanEscrow.Effect memory expected = LeanEscrow.apply_(time, ref, a, flag);
        uint256 heldBefore = h.held();
        try h.act(a, flag, time) returns (Escrow.Effect memory e) {
            assertTrue(expected.ok, "library allowed what Lean refuses");
            assertEq(e.paidOut, expected.paidOut);
            assertEq(e.accrued, expected.accrued);
            assertEq(e.burnt, expected.burnt);
            assertEq(h.held() + e.paidOut + e.accrued + e.burnt, heldBefore);
        } catch {
            assertFalse(expected.ok, "library refused what Lean allows");
        }
        Escrow.Order memory o = h.order();
        // Lean's statuses are the library's, shifted past `None`
        assertEq(uint256(o.status), uint256(expected.order.status) + 1);
        // one stored time, compared where a transition reads it: `deliveredAt` while
        // Delivered, `disputedAt` while Disputed
        if (o.status == Escrow.Status.Disputed) assertEq(o.disputedAt, expected.order.disputedAt);
        if (o.status == Escrow.Status.Delivered) assertEq(o.deliveredAt, expected.order.deliveredAt);
        return expected.order;
    }

    /// @dev DC4-a with burns: a dispute at the last moment still leaves a whole window for a
    ///      co-signed release.
    function test_lateDisputeLeavesWindow() public {
        h.open(10, 1, 100, 100);
        h.act(Escrow.Act.Deliver, true, 10);
        h.act(Escrow.Act.Dispute, true, 110);
        vm.expectRevert(
            abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.ResolveDispute, Escrow.Status.Disputed)
        );
        h.act(Escrow.Act.ResolveDispute, false, 210);
        Escrow.Effect memory e = h.act(Escrow.Act.Release, true, 210);
        assertEq(e.paidOut, 10);
        assertEq(e.accrued, 1);
    }

    function test_wrongRecordRefused() public {
        h.open(10, 1, 100, 100);
        Escrow.Record memory forged = Escrow.Record(address(1), address(2), 1000, 1, 1, 100, 100, keccak256("request"));
        vm.expectRevert(Escrow.UnknownRecord.selector);
        h.actWith(forged, Escrow.Act.Refund, 101);
    }

    /// @dev Delivery at `due` is too late and a refund at `due` too early (the Lean boundaries).
    function test_dueBoundary() public {
        h.open(10, 1, 100, 100);
        vm.expectRevert();
        h.act(Escrow.Act.Deliver, true, 100);
        vm.expectRevert();
        h.act(Escrow.Act.Refund, false, 100);
        Escrow.Effect memory e = h.act(Escrow.Act.Refund, false, 101);
        assertEq(e.paidOut, 11);
    }
}
