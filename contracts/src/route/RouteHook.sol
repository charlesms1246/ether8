// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {AliasManager} from "../AliasManager.sol";
import {IFeatured} from "../interfaces/IFeatured.sol";
import {OrganicRanker} from "../OrganicRanker.sol";
import {ProviderBook} from "../ProviderBook.sol";
import {ScoreBook} from "../ScoreBook.sol";
import {Escrow} from "./Escrow.sol";
import {RouteSync} from "./RouteSync.sol";
import {Swrr} from "./Swrr.sol";
import {Ticket, TicketFactory} from "./Ticket.sol";

/// @notice The Uniswap v4 hook that routes an intent's orders, organic or sponsored.
///
/// Each intent has a service pool `USDC / Ticket`, where buying exactly one ticket is an order.
/// The buyer's signed `Order` travels in `hookData`. The hook picks the provider by smooth
/// weighted round-robin over the intent's snapshot (`sync`), takes exactly `price + fee` USDC
/// as ERC-6909 claims into escrow and gives one ticket. Settlement follows `Escrow`: the
/// provider is paid on a co-signed receipt or after an unchallenged window, a dispute that
/// stands burns the price, and only a non-delivery refunds.
///
/// @dev Matches `lean/Ether8/Swrr.lean` (selection, with every active member allowed) and
///      `lean/Ether8/Escrow.lean` (settlement). Design: DESIGN_FULL §16 as amended by DC4,
///      DC8–DC14, DC25 and DC27.
// Windows are judged by block time, which a proposer can move by far less than they last.
// forge-lint: disable-start(block-timestamp)
contract RouteHook is EIP712, Ownable, IUnlockCallback {
    /// @notice What the buyer signs (EIP-712 type `Order`). `deadline` is the signature's expiry
    ///         only; delivery is due by the opening time plus the rule's delivery window.
    struct Order {
        address buyer;
        bytes32 intentNode;
        uint256 maxPrice;
        bytes32 requestHash;
        uint256 deadline;
        uint256 nonce;
    }

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address buyer,bytes32 intentNode,uint256 maxPrice,bytes32 requestHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 public constant RECEIPT_TYPEHASH =
        keccak256("Receipt(bytes32 orderId,bytes32 requestHash,bytes32 responseHash)");
    address public constant BURN_SINK = RouteSync.BURN_SINK;
    /// @dev A rule set changes from two epochs after it is set (DC27-q).
    uint64 internal constant RULE_DELAY = 2;
    uint256 internal constant UNBONDING_EPOCHS = 2;

    IPoolManager public immutable poolManager;
    Currency public immutable USDC;
    AliasManager public immutable ALIASES;
    ScoreBook public immutable SCORES;
    ProviderBook public immutable PROVIDERS;
    OrganicRanker public immutable RANKER;
    IFeatured public immutable MARKET;
    TicketFactory public immutable TICKETS;

    address public treasury;
    uint16 public poolCount;
    /// @notice Accrued route fees and burned prices, both still held as claims until `sweep`.
    uint128 public fees;
    uint128 public burned;

    mapping(bytes32 intent => RouteSync.Rule[]) internal _rules;
    mapping(bytes32 intent => RouteSync.Pool) internal _pools;
    mapping(uint16 id => bytes32 intent) internal _intentOfPool;
    mapping(Currency ticket => bytes32 intent) public intentOfTicket;
    mapping(bytes32 intent => mapping(address provider => RouteSync.Bond)) public bondOf;
    mapping(bytes32 intent => mapping(address provider => mapping(uint32 version => bool))) public optedIn;
    /// @dev One word per order: a commitment to its record, its status and one time (`Escrow`).
    mapping(bytes32 orderId => uint256) internal _orders;
    mapping(bytes32 orderId => bool) public slashed;
    /// @notice Used nonces, 256 to a word: unordered, and cheap for nonces used close together.
    mapping(address buyer => mapping(uint256 word => uint256 bits)) public nonceBitmap;
    /// @notice USDC owed to an account, withdrawn by `withdraw`.
    mapping(address account => uint256) public balanceOf;

    event RuleSet(bytes32 indexed intent, uint32 indexed version, RouteSync.Rule rule);
    event PoolCreated(bytes32 indexed intent, string name, bytes32 node, Ticket ticket, uint16 id);
    event OptedIn(bytes32 indexed intent, address indexed provider, uint32 indexed version, uint256 bond);
    event OptedOut(bytes32 indexed intent, address indexed provider, uint256 unbondsAt);
    event Synced(bytes32 indexed intent, uint64 indexed epoch, uint32 version, address[] members, uint256 weights);
    /// @notice A member leaves the snapshot until the next `sync` (DC14).
    event Frozen(bytes32 indexed intent, address indexed provider, uint8 index);
    event Requested(bytes32 indexed orderId, bytes request);
    /// @notice The order's record, which every settlement call passes back.
    event Opened(bytes32 indexed orderId, Escrow.Record record);
    event Routed(
        bytes32 indexed orderId,
        address indexed provider,
        uint256 price,
        uint32 ruleVersion,
        bytes32 selectionProof,
        uint16 inactiveMask
    );
    event Delivered(bytes32 indexed orderId, bytes32 responseHash);
    event Released(bytes32 indexed orderId, address indexed provider, uint256 price);
    /// @notice Counted per provider off chain; it does not affect eligibility (DC27-a).
    event Disputed(bytes32 indexed orderId, address indexed provider, address indexed buyer);
    event Burned(bytes32 indexed orderId, address indexed provider, uint256 price);
    /// @notice A non-delivery strike. It does not affect eligibility.
    event Refunded(bytes32 indexed orderId, address indexed provider, uint256 amount);
    /// @notice The non-delivery penalty taken from the provider's bond and burned.
    event Penalised(bytes32 indexed orderId, address indexed provider, uint256 penalty);
    event Slashed(bytes32 indexed orderId, address indexed provider, address indexed reporter, uint256 bond);
    event Withdrawn(address indexed account, uint256 amount);
    event Swept(uint256 fees, uint256 burned);

    error NoRule();
    /// @notice A sponsored pool takes no orders on the units of an epoch two or more back.
    error SnapshotExpired();
    error UnknownIntent();
    error PoolExists();
    error AlreadySynced();
    error NotSynced();
    error InvalidSwap();
    error Expired();
    error WrongIntent();
    error NonceUsed();
    error BadSignature();
    error RequestMismatch();
    error RequestTooLong();
    error PriceAboveMax();
    error NobodyEligible();
    error SelfOrder();
    error NotBuyer();
    error SameResponse();
    error AlreadySlashed();
    error NothingToWithdraw();
    error NoLiquidity();
    error NoDonations();
    error OnlyHookInitializes();
    error NotPoolManager();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    constructor(
        IPoolManager manager,
        Currency usdc,
        AliasManager aliases,
        ScoreBook scores,
        OrganicRanker ranker,
        IFeatured market,
        TicketFactory tickets,
        address owner,
        address treasury_
    ) EIP712("Ether8 RouteHook", "1") Ownable(owner) {
        poolManager = manager;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
        USDC = usdc;
        ALIASES = aliases;
        SCORES = scores;
        PROVIDERS = scores.PROVIDERS();
        RANKER = ranker;
        MARKET = market;
        TICKETS = tickets;
        treasury = treasury_;
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeSwap = true;
        p.beforeDonate = true;
        p.beforeSwapReturnDelta = true;
    }

    // Governance

    /// @notice Set the next rule version of an intent. It applies from two epochs on, so
    ///         providers can opt in to it first (DC27-q).
    function setRule(
        string calldata intent,
        uint40 price,
        uint40 fee,
        uint32 deliveryWindow,
        uint24 challengeWindow,
        uint64 providerBond,
        uint32 maxRequestBytes
    ) external onlyOwner returns (uint32 version) {
        RouteSync.Rule memory rule = RouteSync.Rule(
            price,
            fee,
            deliveryWindow,
            challengeWindow,
            providerBond,
            maxRequestBytes,
            SCORES.currentEpoch() + RULE_DELAY
        );
        version = RouteSync.addRule(_rules[_key(intent)], rule);
        emit RuleSet(_key(intent), version, rule);
    }

    /// @notice Open the service pool of an intent whose `best.` name is a reserved canonical
    ///         name. It deploys the intent's ticket and initializes the pool.
    function createPool(string calldata intent) external onlyOwner returns (PoolKey memory key) {
        bytes32 k = _key(intent);
        RouteSync.Pool storage p = _pools[k];
        if (address(p.ticket) != address(0)) revert PoolExists();
        if (_rules[k].length == 0) revert NoRule();
        uint16 id = ++poolCount;
        (Ticket ticket, bytes32 node) = RouteSync.openPool(p, intent, id, ALIASES, TICKETS, poolManager, USDC);
        _intentOfPool[id] = k;
        intentOfTicket[Currency.wrap(address(ticket))] = k;
        key = poolKey(intent);
        emit PoolCreated(k, intent, node, ticket, id);
    }

    function setTreasury(address treasury_) external onlyOwner {
        treasury = treasury_;
    }

    // Providers

    /// @notice Opt in to a rule version of an intent, topping the bond up to what it asks. A
    ///         provider that opted out or was slashed is routed again from the next `sync`.
    function optIn(string calldata intent, uint32 version) external {
        bytes32 k = _key(intent);
        RouteSync.Bond storage b = bondOf[k][msg.sender];
        uint256 topUp = RouteSync.optIn(_rules[k], b, optedIn[k][msg.sender], version);
        if (topUp != 0) poolManager.unlock(abi.encode(RouteSync.Call.Deposit, msg.sender, topUp));
        emit OptedIn(k, msg.sender, version, b.amount);
    }

    /// @notice Stop being routed at once. The bond can be withdrawn once no order routed to the
    ///         provider is unsettled and `max(2 epochs, delivery + challenge window)` has passed.
    function optOut(string calldata intent) external {
        bytes32 k = _key(intent);
        RouteSync.Bond storage b = bondOf[k][msg.sender];
        RouteSync.optOut(_rules[k], b, UNBONDING_EPOCHS * SCORES.EPOCH_SECONDS());
        _freeze(k, msg.sender);
        emit OptedOut(k, msg.sender, b.unbondsAt);
    }

    function withdrawBond(string calldata intent) external {
        balanceOf[msg.sender] += RouteSync.unbond(bondOf[_key(intent)][msg.sender]);
    }

    // Routing snapshot

    /// @notice Take the routing snapshot of the current epoch, once the ranker has published it.
    ///         Anyone may call it, once per published epoch (DC27-d). Members are the ranked
    ///         providers that are eligible on the last closed scores, opted in to the rule
    ///         version in force and bonded, in rank order, at most 16. Their weights are scaled
    ///         back to 10,000. Remaining members keep their credits; new members start at 0
    ///         (DC27-s).
    function sync(string calldata intent) external {
        bytes32 k = _key(intent);
        RouteSync.Pool storage p = _pools[k];
        if (address(p.ticket) == address(0)) revert UnknownIntent();
        uint64 epoch = SCORES.currentEpoch();
        if (p.epoch == epoch) revert AlreadySynced();
        (uint32 version, RouteSync.Rule memory rule) = RouteSync.ruleAt(_rules[k], epoch);

        (address[] memory members, uint256 weights) = RouteSync.snapshot(
            p,
            bondOf[k],
            optedIn[k],
            _rules[k],
            intent,
            RouteSync.Snapshot(RANKER, SCORES, version, rule.providerBond, epoch, p.epoch, MARKET)
        );
        emit Synced(k, epoch, version, members, weights);
    }

    // Purchase

    // Hook callbacks: the pool manager calls only those whose permission bit the address has.

    function beforeInitialize(address sender, PoolKey calldata, uint160) external view returns (bytes4) {
        // Only reachable for other initializers: the manager skips the hook's own call.
        if (sender != address(this)) revert OnlyHookInitializes();
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NoLiquidity();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert NoDonations();
    }

    /// @dev Exactly one ticket out for USDC in; anything else reverts (DC27-g).
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        bool usdcFirst = key.currency0 == USDC;
        Currency ticket = usdcFirst ? key.currency1 : key.currency0;
        bytes32 k = intentOfTicket[ticket];
        if (k == 0 || params.amountSpecified != 1 || params.zeroForOne != usdcFirst) revert InvalidSwap();

        (Order memory order, bytes memory signature, bytes memory request) = abi.decode(hookData, (Order, bytes, bytes));
        uint256 paid = _open(k, order, signature, request);

        // escrow: the input becomes the hook's claims; the ticket is minted to settle the output
        poolManager.mint(address(this), USDC.toId(), paid);
        poolManager.sync(ticket);
        Ticket(Currency.unwrap(ticket)).mint(address(poolManager), 1);
        poolManager.settle();
        // forge-lint: disable-next-line(unsafe-typecast)
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(-1, int128(int256(paid))), 0);
    }

    function _open(bytes32 k, Order memory order, bytes memory signature, bytes memory request)
        internal
        returns (uint256 paid)
    {
        RouteSync.Pool storage p = _pools[k];
        if (block.timestamp > order.deadline) revert Expired();
        if (order.intentNode != p.node) revert WrongIntent();
        // forge-lint: disable-next-line(incorrect-shift)
        uint256 bit = 1 << (order.nonce & 0xff);
        uint256 bits = nonceBitmap[order.buyer][order.nonce >> 8];
        if (bits & bit != 0) revert NonceUsed();
        nonceBitmap[order.buyer][order.nonce >> 8] = bits | bit;
        bytes32 id = orderId(order);
        if (!SignatureChecker.isValidSignatureNow(order.buyer, id, signature)) revert BadSignature();
        if (keccak256(request) != order.requestHash) revert RequestMismatch();
        if (p.epoch == 0) revert NotSynced();
        if (p.expiresAt != 0 && block.timestamp >= p.expiresAt) revert SnapshotExpired();
        if (request.length > p.maxRequestBytes) revert RequestTooLong();
        uint256 price = p.price;
        if (price > order.maxPrice) revert PriceAboveMax();

        (address provider, bytes32 proof, uint16 inactive) = _select(k, p, price + p.fee);
        // the buyer is not the provider, its payee or any account in its cluster
        if (order.buyer == provider) revert SelfOrder();
        uint256 cluster = PROVIDERS.clusterOf(order.buyer);
        if (cluster != 0 && cluster == PROVIDERS.clusterOf(provider)) revert SelfOrder();

        Escrow.Record memory r = Escrow.Record({
            buyer: order.buyer,
            provider: provider,
            // forge-lint: disable-next-line(unsafe-typecast)
            price: uint40(price),
            fee: p.fee,
            pool: p.id,
            // forge-lint: disable-next-line(unsafe-typecast)
            due: uint32(block.timestamp + p.deliveryWindow),
            window: p.challengeWindow,
            requestHash: order.requestHash
        });
        _orders[id] = Escrow.commitment(r) | (uint256(Escrow.Status.Open) << 32);
        emit Opened(id, r);
        emit Requested(id, request);
        emit Routed(id, provider, price, p.version, proof, inactive);
        return price + p.fee;
    }

    /// @dev One step of the round-robin: Lean `step` with this order's weight vector. Frozen
    ///      members have weight 0. A would-be winner whose free bond cannot reserve `cost` is
    ///      skipped for this order only (DC27 corrections): its weight is 0 for this order, so it
    ///      neither wins nor accrues and is not in Σw, as a capacity removal is in DC12/DC14. The
    ///      pick is then taken again among the rest. Every bit of the returned mask means weight
    ///      0 for this order, frozen or skipped alike.
    ///
    ///      Stated limit: orders that arrive while an honest member's bond is fully reserved go
    ///      to others, so the steering bound holds only while no honest member's bond is fully
    ///      reserved.
    function _select(bytes32 k, RouteSync.Pool storage p, uint256 cost)
        internal
        returns (address provider, bytes32 proof, uint16 mask)
    {
        uint256 n = p.n;
        mask = p.inactive;
        int256[] memory credits = Swrr.loadCredits(p.credits, n);
        proof = Swrr.proof(credits);
        uint256[] memory w = Swrr.weights(p.weights, n, mask);
        while (true) {
            (bool found, uint256 winner) = Swrr.pick(w, credits, Swrr.ALL);
            if (!found) revert NobodyEligible();
            provider = p.members[winner];
            RouteSync.Bond storage b = bondOf[k][provider];
            if (RouteSync.free(b) >= cost) {
                // forge-lint: disable-next-line(unsafe-typecast)
                b.reserved += uint64(cost);
                ++b.open;
                break;
            }
            w[winner] = 0;
            // forge-lint: disable-next-line(incorrect-shift,unsafe-typecast)
            mask |= uint16(1 << winner);
        }
        Swrr.step(w, credits, Swrr.ALL);
        Swrr.storeCredits(p.credits, credits);
    }

    // Settlement

    /// @notice The provider's attestation, before the delivery window ends. Relayable.
    function deliver(bytes32 id, Escrow.Record calldata r, bytes32 responseHash, bytes calldata providerSig) external {
        _settle(id, r, Escrow.Act.Deliver, _signed(r.provider, id, r.requestHash, responseHash, providerSig));
        emit Delivered(id, responseHash);
    }

    /// @notice Pay the provider on a receipt both sides signed. Relayable.
    function release(
        bytes32 id,
        Escrow.Record calldata r,
        bytes32 responseHash,
        bytes calldata buyerSig,
        bytes calldata providerSig
    ) external {
        bool cosigned = _signed(r.buyer, id, r.requestHash, responseHash, buyerSig)
            && _signed(r.provider, id, r.requestHash, responseHash, providerSig);
        _settle(id, r, Escrow.Act.Release, cosigned);
    }

    /// @notice Pay the provider once the challenge window passed without a dispute.
    function claimAfterWindow(bytes32 id, Escrow.Record calldata r) external {
        _settle(id, r, Escrow.Act.ClaimAfterWindow, true);
    }

    /// @notice The buyer contests a delivery. If no co-signed receipt follows within the window,
    ///         the price is burned: the buyer does not get it back (DC27-a).
    function dispute(bytes32 id, Escrow.Record calldata r) external {
        _settle(id, r, Escrow.Act.Dispute, msg.sender == r.buyer);
    }

    function resolveDispute(bytes32 id, Escrow.Record calldata r) external {
        _settle(id, r, Escrow.Act.ResolveDispute, true);
    }

    /// @notice Refund an order that was never delivered. The buyer gets price and fee back from
    ///         escrow, and the provider's bond pays a penalty of price and fee, which is burned.
    function refund(bytes32 id, Escrow.Record calldata r) external {
        _settle(id, r, Escrow.Act.Refund, true);
    }

    /// @dev Delivery releases the order's bond reservation; a refund turns it into the penalty:
    ///      non-delivery costs the provider `price + fee` from its opt-in bond (or what is left),
    ///      burned. A refund is otherwise free to the buyer, so a sybil provider that never
    ///      delivers would let its owner move the round-robin for nothing. A bond left below the
    ///      snapshot rule's bond freezes the provider; after topping up it returns at the next
    ///      `sync`. This is a hook-level extension: `lean/Ether8/Escrow.lean` models the order
    ///      escrow, not bonds.
    function _settle(bytes32 id, Escrow.Record calldata r, Escrow.Act act, bool authorized) internal {
        (Escrow.Order memory o, uint256 commit) = Escrow.unpack(_orders[id], r);
        Escrow.Effect memory e = Escrow.applyAct(o, act, authorized, block.timestamp);
        _orders[id] = Escrow.pack(commit, o);
        if (act == Escrow.Act.Dispute) {
            emit Disputed(id, r.provider, r.buyer);
            return;
        }
        bytes32 k = _intentOfPool[r.pool];
        bool refunded = act == Escrow.Act.Refund;
        (uint256 penalty, bool short) = RouteSync.settleBond(
            bondOf[k][r.provider],
            uint256(r.price) + r.fee,
            act,
            refunded ? _rules[k][_pools[k].version - 1].providerBond : 0
        );
        if (act == Escrow.Act.Deliver) return;
        // forge-lint: disable-next-line(unsafe-typecast)
        fees += uint128(e.accrued);
        if (refunded) {
            balanceOf[r.buyer] += e.paidOut;
            emit Refunded(id, r.provider, e.paidOut);
            // non-delivery: the reservation becomes a burned penalty (see `_settle` NatSpec)
            // forge-lint: disable-next-line(unsafe-typecast)
            burned += uint128(penalty);
            emit Penalised(id, r.provider, penalty);
            if (short) _freeze(k, r.provider);
        } else if (act == Escrow.Act.ResolveDispute) {
            // forge-lint: disable-next-line(unsafe-typecast)
            burned += uint128(e.burnt);
            emit Burned(id, r.provider, e.burnt);
        } else {
            balanceOf[r.provider] += e.paidOut;
            emit Released(id, r.provider, e.paidOut);
        }
    }

    /// @notice Two receipts the provider signed for one order with different responses (DC25).
    ///         The whole opt-in bond goes: 10% to the reporter, 90% burned (DC27-n). The provider
    ///         is frozen and must opt in again with a new bond.
    function slash(
        bytes32 id,
        Escrow.Record calldata r,
        bytes32 responseA,
        bytes calldata sigA,
        bytes32 responseB,
        bytes calldata sigB
    ) external {
        Escrow.unpack(_orders[id], r);
        if (responseA == responseB) revert SameResponse();
        if (slashed[id]) revert AlreadySlashed();
        address provider = r.provider;
        if (
            !_signed(provider, id, r.requestHash, responseA, sigA)
                || !_signed(provider, id, r.requestHash, responseB, sigB)
        ) revert BadSignature();
        slashed[id] = true;

        bytes32 k = _intentOfPool[r.pool];
        uint256 amount = RouteSync.slashBond(bondOf[k][provider]);
        uint256 reward = amount / 10;
        balanceOf[msg.sender] += reward;
        // forge-lint: disable-next-line(unsafe-typecast)
        burned += uint128(amount - reward);
        _freeze(k, provider);
        emit Slashed(id, provider, msg.sender, amount);
    }

    // Funds

    /// @notice Withdraw what the caller is owed, in USDC.
    function withdraw() external {
        uint256 amount = balanceOf[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        balanceOf[msg.sender] = 0;
        poolManager.unlock(abi.encode(RouteSync.Call.Withdraw, msg.sender, amount));
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Send the accrued fees to the treasury and the burned claims to the burn sink.
    function sweep() external {
        (uint256 f, uint256 b) = (fees, burned);
        (fees, burned) = (0, 0);
        poolManager.unlock(abi.encode(RouteSync.Call.Sweep, f, b));
        emit Swept(f, b);
    }

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        RouteSync.moveFunds(poolManager, USDC, treasury, data);
        return "";
    }

    // Views

    /// @notice The order id: the EIP-712 digest of the signed order (DC27-t).
    function orderId(Order memory order) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ORDER_TYPEHASH, order)));
    }

    /// @notice What a receipt signature signs.
    function receiptDigest(bytes32 id, bytes32 requestHash, bytes32 responseHash) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RECEIPT_TYPEHASH, id, requestHash, responseHash)));
    }

    /// @notice An order's status and its one stored time (`Escrow`).
    function orderState(bytes32 id) external view returns (Escrow.Status status, uint32 time) {
        uint256 word = _orders[id];
        // forge-lint: disable-next-line(unsafe-typecast)
        return (Escrow.statusOf(word), uint32(word));
    }

    function ruleOf(string calldata intent, uint32 version) external view returns (RouteSync.Rule memory) {
        return _rules[_key(intent)][version - 1];
    }

    /// @notice The routing snapshot: members, their weights (inactive ones as 0) and credits.
    function routing(string calldata intent)
        external
        view
        returns (
            uint64 epoch,
            uint32 version,
            uint256 price,
            uint256 fee,
            address[] memory members,
            uint256[] memory weights,
            int256[] memory credits,
            uint16 inactive
        )
    {
        RouteSync.Pool storage p = _pools[_key(intent)];
        uint256 n = p.n;
        members = new address[](n);
        for (uint256 i; i < n; ++i) {
            members[i] = p.members[i];
        }
        return (
            p.epoch,
            p.version,
            p.price,
            p.fee,
            members,
            Swrr.weights(p.weights, n, p.inactive),
            Swrr.loadCredits(p.credits, n),
            p.inactive
        );
    }

    function poolKey(string calldata intent) public view returns (PoolKey memory) {
        return RouteSync.keyOf(USDC, _pools[_key(intent)].ticket);
    }

    // Internal

    function _key(string calldata intent) internal pure returns (bytes32) {
        return keccak256(bytes(intent));
    }

    function _signed(address signer, bytes32 id, bytes32 requestHash, bytes32 responseHash, bytes calldata sig)
        internal
        view
        returns (bool)
    {
        return SignatureChecker.isValidSignatureNow(signer, receiptDigest(id, requestHash, responseHash), sig);
    }

    /// @dev Freeze a member of the current snapshot until the next `sync` (DC14, DC27-r).
    function _freeze(bytes32 k, address provider) internal {
        RouteSync.Pool storage p = _pools[k];
        RouteSync.Bond storage b = bondOf[k][provider];
        if (p.epoch == 0 || b.epoch != p.epoch) return;
        uint8 index = b.index;
        // forge-lint: disable-next-line(incorrect-shift)
        p.inactive |= uint16(1 << index);
        emit Frozen(k, provider, index);
    }
}
