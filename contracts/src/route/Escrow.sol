// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

/// @notice The order lifecycle, exactly as `Ether8.Escrow.apply` in `lean/Ether8/Escrow.lean`
///         defines it (DC8, DC11, DC27).
///
/// `Open → Delivered → Released`, or `Delivered → Disputed → Released | Burned`, or
/// `Open → Refunded`. The fee is held with the order and accrues on release and on burn. A
/// dispute that stands burns the price, so only a non-delivery refunds. The caller checks the
/// signatures and passes the result as `authorized`.
///
/// On chain an order is one word: a 216-bit commitment to its `Record`, its status and one
/// time (`deliveredAt` while Delivered, `disputedAt` while Disputed; no transition reads
/// `deliveredAt` once an order is disputed). Callers pass the record back with each action.
library Escrow {
    enum Status {
        None,
        Open,
        Delivered,
        Disputed,
        Released,
        Refunded,
        Burned
    }

    enum Act {
        Deliver,
        Release,
        ClaimAfterWindow,
        Dispute,
        ResolveDispute,
        Refund
    }

    /// @notice What never changes about an order. Emitted in `RouteHook.Opened`.
    struct Record {
        address buyer;
        address provider;
        uint40 price;
        uint40 fee;
        /// @dev The pool the order was opened in.
        uint16 pool;
        /// @dev Delivery must happen before this: opening time plus the delivery window.
        uint32 due;
        /// @dev The challenge window the order was opened with.
        uint24 window;
        bytes32 requestHash;
    }

    /// @notice Lean's `Order`: what the transitions read and write.
    struct Order {
        uint256 price;
        uint256 fee;
        uint256 due;
        uint256 window;
        Status status;
        uint256 deliveredAt;
        uint256 disputedAt;
    }

    /// @notice What leaves escrow: paid out (to the provider on release, to the buyer on
    ///         refund), accrued to the fee pool, or burned.
    struct Effect {
        uint256 paidOut;
        uint256 accrued;
        uint256 burnt;
    }

    uint256 internal constant STATE_BITS = 40;

    error NotAllowed(Act act, Status status);
    error UnknownRecord();

    /// @notice Lean `apply`, in place on `o`. Reverts where Lean returns `none`.
    function applyAct(Order memory o, Act act, bool authorized, uint256 time) internal pure returns (Effect memory e) {
        Status s = o.status;
        if (act == Act.Deliver) {
            if (s != Status.Open || !authorized || time >= o.due) revert NotAllowed(act, s);
            o.status = Status.Delivered;
            o.deliveredAt = time;
        } else if (act == Act.Release) {
            if ((s != Status.Delivered && s != Status.Disputed) || !authorized) revert NotAllowed(act, s);
            o.status = Status.Released;
            (e.paidOut, e.accrued) = (o.price, o.fee);
        } else if (act == Act.ClaimAfterWindow) {
            if (s != Status.Delivered || o.deliveredAt + o.window >= time) revert NotAllowed(act, s);
            o.status = Status.Released;
            (e.paidOut, e.accrued) = (o.price, o.fee);
        } else if (act == Act.Dispute) {
            if (s != Status.Delivered || !authorized || time > o.deliveredAt + o.window) revert NotAllowed(act, s);
            o.status = Status.Disputed;
            o.disputedAt = time;
        } else if (act == Act.ResolveDispute) {
            if (s != Status.Disputed || o.disputedAt + o.window >= time) revert NotAllowed(act, s);
            o.status = Status.Burned;
            (e.accrued, e.burnt) = (o.fee, o.price);
        } else {
            if (s != Status.Open || o.due >= time) revert NotAllowed(act, s);
            o.status = Status.Refunded;
            e.paidOut = o.price + o.fee;
        }
    }

    /// @notice What an order keeps in escrow (Lean `held`).
    function held(Order memory o) internal pure returns (uint256) {
        Status s = o.status;
        if (s == Status.Open || s == Status.Delivered || s == Status.Disputed) return o.price + o.fee;
        return 0;
    }

    // The stored word

    /// @notice The commitment bits of a record: the top 216 bits of its hash.
    function commitment(Record memory r) internal pure returns (uint256) {
        return (uint256(keccak256(abi.encode(r))) >> STATE_BITS) << STATE_BITS;
    }

    function pack(uint256 commit, Order memory o) internal pure returns (uint256) {
        uint256 time = o.status == Status.Disputed ? o.disputedAt : o.deliveredAt;
        return commit | (uint256(o.status) << 32) | time;
    }

    /// @notice The order behind a stored word, if `r` is its record.
    function unpack(uint256 word, Record memory r) internal pure returns (Order memory o, uint256 commit) {
        commit = commitment(r);
        if (word == 0 || (word >> STATE_BITS) << STATE_BITS != commit) revert UnknownRecord();
        o.price = r.price;
        o.fee = r.fee;
        o.due = r.due;
        o.window = r.window;
        // forge-lint: disable-next-line(unsafe-typecast)
        o.status = Status(uint8(word >> 32));
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 time = uint32(word);
        if (o.status == Status.Disputed) o.disputedAt = time;
        else o.deliveredAt = time;
    }

    function statusOf(uint256 word) internal pure returns (Status) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return Status(uint8(word >> 32));
    }
}
