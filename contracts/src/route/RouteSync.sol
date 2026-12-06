// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AliasManager} from "../AliasManager.sol";
import {IFeatured} from "../interfaces/IFeatured.sol";
import {OrganicRanker} from "../OrganicRanker.sol";
import {ScoreBook} from "../ScoreBook.sol";
import {Weights} from "../Weights.sol";
import {Escrow} from "./Escrow.sol";
import {Swrr} from "./Swrr.sol";
import {Ticket, TicketFactory} from "./Ticket.sol";

/// @notice RouteHook's state types, and the routing snapshot that `RouteHook.sync` takes. An
///         external library, so the hook stays under the contract size limit.
library RouteSync {
    uint256 internal constant TOTAL_WEIGHT = 10_000;
    int24 internal constant TICK_SPACING = 1;
    uint160 internal constant SQRT_PRICE_1_1 = 2 ** 96;

    /// @dev The prefix that names an intent's sponsored pool, which routes `featured.<intent>`.
    bytes9 internal constant SPONSORED = "featured.";

    error NotPublished();
    error InvalidRule();
    error NoRule();
    error UnknownVersion();
    error NotOptedIn();
    error NothingToSlash();
    error StillBonded();
    error NotCanonical(bytes32 node);

    /// @notice A version of an intent's rule set. Versions apply from `activeFrom`, an epoch.
    struct Rule {
        uint40 price;
        uint40 fee;
        uint32 deliveryWindow;
        uint24 challengeWindow;
        uint64 providerBond;
        uint32 maxRequestBytes;
        uint64 activeFrom;
    }

    /// @dev The routing snapshot of an intent. The first slot is what every order reads.
    struct Pool {
        uint64 epoch;
        uint32 version;
        uint40 price;
        uint40 fee;
        uint32 deliveryWindow;
        uint24 challengeWindow;
        uint8 n;
        /// @dev Members frozen since the snapshot (DC14): they neither accrue nor win.
        uint16 inactive;
        /// @dev 16 bits per member.
        uint256 weights;
        Ticket ticket;
        uint32 maxRequestBytes;
        uint16 id;
        /// @dev When the snapshot stops taking orders; 0 for never.
        uint40 expiresAt;
        /// @dev 64 bits per member.
        uint256[4] credits;
        address[16] members;
        /// @dev The canonical `best.<intent>` node that orders name.
        bytes32 node;
        string intent;
    }

    /// @notice A provider's opt-in bond for one intent, and where it sits in the snapshot.
    /// @dev The bond bounds a provider's undelivered orders: each order routed to it reserves
    ///      its `price + fee` until it is delivered or refunded (DC27-y), so at most
    ///      `free bond / (price + fee)` can await delivery at once; beyond that it has weight 0
    ///      for each order until a delivery frees its bond. A refund turns the reservation into the penalty. Delivery
    ///      ends it, so a buyer's dispute cannot hold an honest provider's bond.
    struct Bond {
        uint64 amount;
        /// @dev The part of `amount` reserved by unsettled orders.
        uint64 reserved;
        /// @dev Orders routed to it that are not settled yet.
        uint32 open;
        /// @dev When an opted-out bond can be withdrawn.
        uint40 unbondsAt;
        /// @dev Opted out or slashed: it must opt in again to be routed.
        bool out;
        /// @dev The snapshot it was last a member of, and its index there.
        uint32 epoch;
        uint8 index;
    }

    /// @dev What the snapshot filters the ranking by.
    struct Snapshot {
        OrganicRanker ranker;
        ScoreBook scores;
        uint32 version;
        uint64 bond;
        uint64 epoch;
        /// @dev The epoch of the snapshot being replaced; 0 if none.
        uint64 previous;
        IFeatured market;
    }

    /// @notice A pool is named by its intent, or `featured.<intent>` for the sponsored pool.
    function parse(string calldata name) internal pure returns (bool sponsored, string calldata intent) {
        sponsored = bytes(name).length > 9 && bytes9(bytes(name)[:9]) == SPONSORED;
        intent = sponsored ? name[9:] : name;
    }

    /// @notice Takes the snapshot (`RouteHook.sync`): members, weights and carried credits from
    ///         `_members`, and the terms of rule version `s.version`, which orders opened under
    ///         it keep.
    function snapshot(
        Pool storage p,
        mapping(address => Bond) storage bonds,
        mapping(address => mapping(uint32 => bool)) storage opted,
        Rule[] storage rules,
        string calldata intent,
        Snapshot memory s
    ) external returns (address[] memory list, uint256 weights) {
        int256[] memory credits;
        (list, weights, credits) = _members(p, bonds, opted, intent, s);
        uint256 n = list.length;
        for (uint256 i; i < n; ++i) {
            p.members[i] = list[i];
        }
        Swrr.storeCredits(p.credits, credits);
        Rule storage rule = rules[s.version - 1];
        p.epoch = s.epoch;
        p.version = s.version;
        p.price = rule.price;
        p.fee = rule.fee;
        p.deliveryWindow = rule.deliveryWindow;
        p.challengeWindow = rule.challengeWindow;
        // forge-lint: disable-next-line(unsafe-typecast)
        p.n = uint8(n);
        p.inactive = 0;
        p.weights = weights;
        p.maxRequestBytes = rule.maxRequestBytes;
        p.expiresAt = _expiry(intent, s);
    }

    /// @dev Units are sold for one epoch, so a sponsored snapshot lasts no longer than the answer
    ///      of `featured.`: to the end of the next epoch, while the next award is awaited. Organic
    ///      weights stay until they are replaced (DC27-d).
    function _expiry(string calldata name, Snapshot memory s) internal view returns (uint40) {
        (bool sponsored,) = parse(name);
        // a timestamp
        // forge-lint: disable-next-line(unsafe-typecast)
        return sponsored ? uint40((s.epoch + 2) * uint256(s.scores.EPOCH_SECONDS())) : 0;
    }

    /// @dev The organic pool weighs the ranking of the scores of `epoch - 1`. The sponsored pool
    ///      weighs what each holder of the epoch's units held times that score, once
    ///      `featured.<intent>` was written, which waits for every claim; if the units did not
    ///      sell, it weighs the ranking too. Either is only available once published.
    function _shares(string calldata name, Snapshot memory s) internal view returns (Ranked memory r) {
        (bool sponsored, string calldata intent) = parse(name);
        r.intent = intent;
        bytes32 key = keccak256(bytes(intent));
        if (!sponsored) {
            if (s.ranker.publishedEpoch(key) != s.epoch) revert NotPublished();
            (r.providers, r.shares) = s.ranker.rank(intent, s.epoch - 1);
            return r;
        }
        if (s.market.awardedEpoch(key) != s.epoch) revert NotPublished();
        bool sold;
        (sold, r.providers, r.shares) = s.market.featured(intent);
        if (!sold) return r;

        uint256[] memory power = new uint256[](r.providers.length);
        for (uint256 i; i < power.length; ++i) {
            (uint16 score,) = s.scores.scoreOf(r.providers[i], s.epoch - 1);
            power[i] = uint256(r.shares[i]) * score;
        }
        (r.providers, r.shares) = Weights.split(r.providers, power);
    }

    /// @notice The snapshot's members: the providers ranked as `_shares` says that are
    ///         claimed with a score at the floor (`ScoreBook.eligible`), opted in to the version
    ///         and bonded, in rank order, at most 16. Weights are scaled to 10,000. Members of the
    ///         previous snapshot keep their credits, new ones start at 0 (DC27-s). Records each
    ///         member's new index on its bond.
    function _members(
        Pool storage p,
        mapping(address => Bond) storage bonds,
        mapping(address => mapping(uint32 => bool)) storage opted,
        string calldata name,
        Snapshot memory s
    ) internal returns (address[] memory list, uint256 weights, int256[] memory credits) {
        Ranked memory r = _shares(name, s);
        Members memory m = Members(
            new address[](Swrr.MAX_MEMBERS),
            new uint256[](Swrr.MAX_MEMBERS),
            new int256[](Swrr.MAX_MEMBERS),
            Swrr.loadCredits(p.credits, p.n),
            0
        );
        for (uint256 i; i < r.providers.length && m.n < Swrr.MAX_MEMBERS; ++i) {
            address provider = r.providers[i];
            if (!_qualifies(bonds[provider], opted[provider], r.intent, s, provider)) continue;
            _admit(bonds[provider], m, s, provider, r.shares[i]);
        }
        (list, credits) = (m.list, m.credits);
        uint256[] memory shares = m.shares;
        uint256 n = m.n;
        assembly ("memory-safe") {
            mstore(list, n)
            mstore(shares, n)
            mstore(credits, n)
        }
        weights = normalise(shares);
    }

    /// @dev The intent of a pool and its providers best first, with their weights.
    struct Ranked {
        string intent;
        address[] providers;
        uint32[] shares;
    }

    struct Members {
        address[] list;
        uint256[] shares;
        int256[] credits;
        /// @dev The credits of the snapshot being replaced.
        int256[] old;
        uint256 n;
    }

    function _qualifies(
        Bond storage b,
        mapping(uint32 => bool) storage opted,
        string memory intent,
        Snapshot memory s,
        address provider
    ) internal view returns (bool) {
        if (b.out || b.amount < s.bond || !opted[s.version]) return false;
        return s.scores.eligible(provider, intent, s.epoch - 1);
    }

    function _admit(Bond storage b, Members memory m, Snapshot memory s, address provider, uint256 share) internal {
        uint256 n = m.n;
        if (s.previous != 0 && b.epoch == s.previous) m.credits[n] = m.old[b.index];
        // forge-lint: disable-next-line(unsafe-typecast)
        b.epoch = uint32(s.epoch);
        // forge-lint: disable-next-line(unsafe-typecast)
        b.index = uint8(n);
        m.list[n] = provider;
        m.shares[n] = share;
        m.n = n + 1;
    }

    /// @notice Scale shares to a total of exactly 10,000: rounded-down shares, the remainder to
    ///         the top-ranked member, as `OrganicRanker.rank` does (DC27-s). Packed 16 bits per
    ///         member.
    function normalise(uint256[] memory shares) internal pure returns (uint256 packed) {
        uint256 total;
        for (uint256 i; i < shares.length; ++i) {
            total += shares[i];
        }
        if (total == 0) return 0;
        uint256 remainder = TOTAL_WEIGHT;
        for (uint256 i; i < shares.length; ++i) {
            shares[i] = TOTAL_WEIGHT * shares[i] / total;
            remainder -= shares[i];
        }
        shares[0] += remainder;
        for (uint256 i; i < shares.length; ++i) {
            packed |= shares[i] << (16 * i);
        }
    }

    // Rules and opt-in bonds

    /// @dev DC4-c: steering costs at least the fee, so it must not be 0. The bond must hold at
    ///      least one order's reservation, or no member could ever be routed.
    function addRule(Rule[] storage rules, Rule memory rule) external returns (uint32) {
        if (
            rule.price == 0 || rule.fee == 0 || rule.deliveryWindow == 0 || rule.challengeWindow == 0
                || rule.maxRequestBytes == 0 || rule.providerBond < uint256(rule.price) + rule.fee
        ) revert InvalidRule();
        rules.push(rule);
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(rules.length);
    }

    /// @notice The newest version in force at `epoch`.
    function ruleAt(Rule[] storage rules, uint64 epoch) external view returns (uint32, Rule memory) {
        for (uint256 v = rules.length; v > 0; --v) {
            // forge-lint: disable-next-line(unsafe-typecast)
            if (rules[v - 1].activeFrom <= epoch) return (uint32(v), rules[v - 1]);
        }
        revert NoRule();
    }

    /// @notice Records the opt-in and returns the bond top-up the provider owes.
    function optIn(Rule[] storage rules, Bond storage b, mapping(uint32 => bool) storage opted, uint32 version)
        external
        returns (uint256 topUp)
    {
        if (version == 0 || version > rules.length) revert UnknownVersion();
        uint256 required = rules[version - 1].providerBond;
        // the free part must reach the rule's bond
        opted[version] = true;
        b.out = false;
        b.unbondsAt = 0;
        // the free part must reach the rule's bond
        uint256 needed = required + b.reserved;
        if (b.amount < needed) {
            topUp = needed - b.amount;
            // forge-lint: disable-next-line(unsafe-typecast)
            b.amount = uint64(needed);
        }
    }

    /// @notice The part of the bond not reserved by unsettled orders.
    function free(Bond storage b) internal view returns (uint256) {
        (uint256 amount, uint256 reserved) = (b.amount, b.reserved);
        return amount > reserved ? amount - reserved : 0;
    }

    /// @notice The bond side of a settlement. `Deliver` ends the order's reservation. A refund
    ///      ends it too and takes it as the penalty, `cost` or what is left of the bond. Every
    ///      final state ends the order's count. Returns the penalty, and whether the bond is now
    ///      under `required`.
    function settleBond(Bond storage b, uint256 cost, Escrow.Act act, uint256 required)
        external
        returns (uint256 penalty, bool short)
    {
        if (act == Escrow.Act.Deliver || act == Escrow.Act.Refund) {
            // forge-lint: disable-next-line(unsafe-typecast)
            b.reserved -= uint64(cost);
        }
        if (act == Escrow.Act.Deliver) return (0, false);
        --b.open;
        if (act != Escrow.Act.Refund) return (0, false);
        penalty = cost < b.amount ? cost : b.amount;
        // forge-lint: disable-next-line(unsafe-typecast)
        b.amount -= uint64(penalty);
        short = b.amount < required;
    }

    /// @notice A slash takes the whole bond and marks the provider out.
    function slashBond(Bond storage b) external returns (uint256 amount) {
        amount = b.amount;
        if (amount == 0) revert NothingToSlash();
        b.amount = 0;
        b.out = true;
    }

    /// @notice An opted-out bond with no unsettled orders, once its wait is over.
    function unbond(Bond storage b) external returns (uint256 amount) {
        amount = b.amount;
        // an unbonding wait of epochs, which a proposer's clock skew cannot shorten noticeably
        // forge-lint: disable-next-line(block-timestamp)
        if (!b.out || b.open != 0 || block.timestamp < b.unbondsAt || amount == 0) revert StillBonded();
        b.amount = 0;
    }

    /// @notice Marks the bond out; it unbonds after `max(minWait, delivery + challenge window)`
    ///         of the newest rule.
    function optOut(Rule[] storage rules, Bond storage b, uint256 minWait) external {
        if (b.out || b.amount == 0) revert NotOptedIn();
        b.out = true;
        uint256 wait = minWait;
        if (rules.length != 0) {
            Rule storage r = rules[rules.length - 1];
            uint256 windows = uint256(r.deliveryWindow) + r.challengeWindow;
            if (windows > wait) wait = windows;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        b.unbondsAt = uint40(block.timestamp + wait);
    }

    // Pools

    /// @notice Deploys the intent's ticket and initializes its pool. Runs in the hook's context,
    ///         so the pool manager sees the hook initialize and skips `beforeInitialize`.
    /// @dev The pool's intent is the canonical `best.<intent>` name, which `AliasManager` must
    ///      have reserved.
    function openPool(
        Pool storage p,
        string calldata intent,
        uint16 id,
        AliasManager aliases,
        TicketFactory tickets,
        IPoolManager manager,
        Currency usdc
    ) external returns (Ticket ticket, bytes32 node) {
        (bool sponsored, string calldata base) = parse(intent);
        bytes32 intentNode = keccak256(abi.encode(aliases.ROOT_NODE(), keccak256(bytes(base))));
        node = keccak256(abi.encode(intentNode, keccak256(bytes(sponsored ? "featured" : "best"))));
        if (!aliases.isCanonical(node)) revert NotCanonical(node);
        ticket = tickets.deploy(string.concat("Ether8 ticket ", intent));
        p.ticket = ticket;
        p.id = id;
        p.node = node;
        p.intent = intent;
        manager.initialize(keyOf(usdc, ticket), SQRT_PRICE_1_1);
    }

    /// @notice The pool key of an intent's service pool. `address(this)` is the hook: the library
    ///         runs in its context.
    function keyOf(Currency usdc, Ticket ticket) internal view returns (PoolKey memory) {
        Currency t = Currency.wrap(address(ticket));
        (Currency c0, Currency c1) = usdc < t ? (usdc, t) : (t, usdc);
        return PoolKey(c0, c1, LPFeeLibrary.DYNAMIC_FEE_FLAG, TICK_SPACING, IHooks(address(this)));
    }

    // Funds

    enum Call {
        Deposit,
        Withdraw,
        Sweep
    }

    address internal constant BURN_SINK = 0x000000000000000000000000000000000000dEaD;

    error TransferFailed();

    /// @notice The hook's unlock callback, in its context: a bond deposit (`a` pays `b` USDC
    ///         into claims), a withdrawal (`b` claims out to `a` as USDC) or a sweep (`a` fees to
    ///         the treasury as USDC, `b` burned claims to the burn sink).
    function moveFunds(IPoolManager manager, Currency usdc, address treasury, bytes calldata data) external {
        (Call call, uint256 a, uint256 b) = abi.decode(data, (Call, uint256, uint256));
        uint256 id = usdc.toId();
        if (call == Call.Deposit) {
            manager.sync(usdc);
            // forge-lint: disable-next-line(unsafe-typecast)
            if (!IERC20(Currency.unwrap(usdc)).transferFrom(address(uint160(a)), address(manager), b)) {
                revert TransferFailed();
            }
            manager.settle();
            manager.mint(address(this), id, b);
        } else if (call == Call.Withdraw) {
            manager.burn(address(this), id, b);
            // forge-lint: disable-next-line(unsafe-typecast)
            manager.take(usdc, address(uint160(a)), b);
        } else {
            if (a != 0) {
                manager.burn(address(this), id, a);
                manager.take(usdc, treasury, a);
            }
            if (b != 0) manager.transfer(BURN_SINK, id, b);
        }
    }
}
