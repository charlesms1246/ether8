// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {HookMiner} from "@uniswap/v4-hooks/utils/HookMiner.sol";
import {AliasManager} from "../../../src/AliasManager.sol";
import {IFeatured} from "../../../src/interfaces/IFeatured.sol";
import {OrganicRanker} from "../../../src/OrganicRanker.sol";
import {ProviderBook} from "../../../src/ProviderBook.sol";
import {ScoreBook} from "../../../src/ScoreBook.sol";
import {Escrow} from "../../../src/route/Escrow.sol";
import {RouteHook} from "../../../src/route/RouteHook.sol";
import {RouteSync} from "../../../src/route/RouteSync.sol";
import {Swrr} from "../../../src/route/Swrr.sol";
import {TicketFactory} from "../../../src/route/Ticket.sol";

/// @dev Stand-ins with the same function signatures as the deployed M2/M4 contracts, so the hook
///      runs against what it actually calls: `AliasManager.ROOT_NODE/isCanonical`,
///      `ScoreBook.currentEpoch/EPOCH_SECONDS/PROVIDERS/eligible`, `ProviderBook.clusterOf`,
///      `OrganicRanker.publishedEpoch/rank`.
contract MockAliases {
    bytes32 public constant ROOT_NODE = keccak256("ether8 test root");
    mapping(bytes32 node => bool) public isCanonical;

    function reserve(bytes32 node) external {
        isCanonical[node] = true;
    }
}

contract MockProviders {
    mapping(address account => uint256) public clusterOf;

    function setCluster(address account, uint256 cluster) external {
        clusterOf[account] = cluster;
    }
}

contract MockScores {
    uint32 public constant EPOCH_SECONDS = 1 days;
    address public immutable PROVIDERS;
    mapping(address provider => bool) public blocked;

    constructor(address providers) {
        PROVIDERS = providers;
    }

    function currentEpoch() external view returns (uint64) {
        return uint64(block.timestamp / EPOCH_SECONDS);
    }

    function setBlocked(address provider, bool value) external {
        blocked[provider] = value;
    }

    function eligible(address provider, string calldata, uint64) external view returns (bool) {
        return !blocked[provider];
    }

    /// @dev Every score is full unless one is set.
    mapping(address provider => uint16) internal _scores;

    function setScore(address provider, uint16 score) external {
        _scores[provider] = score;
    }

    function scoreOf(address provider, uint64) external view returns (uint16, bool) {
        uint16 score = _scores[provider];
        return (score == 0 ? 10_000 : score, true);
    }
}

contract MockMarket {
    mapping(bytes32 intent => uint64) public awardedEpoch;
    bool internal _sold;
    address[] internal _providers;
    uint32[] internal _weights;

    function award(bytes32 intent, uint64 epoch, bool sold, address[] memory providers, uint32[] memory weights)
        external
    {
        awardedEpoch[intent] = epoch;
        _sold = sold;
        _providers = providers;
        _weights = weights;
    }

    function featured(string calldata) external view returns (bool, address[] memory, uint32[] memory) {
        return (_sold, _providers, _weights);
    }
}

contract MockRanker {
    mapping(bytes32 intent => uint64) public publishedEpoch;
    address[] internal _providers;
    uint32[] internal _weights;

    function publish(bytes32 intent, uint64 epoch, address[] memory providers, uint32[] memory weights) external {
        publishedEpoch[intent] = epoch;
        _providers = providers;
        _weights = weights;
    }

    function rank(string calldata, uint64) external view returns (address[] memory, uint32[] memory) {
        return (_providers, _weights);
    }
}

contract TestUSDC is ERC20 {
    constructor() ERC20("Test USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev A local PoolManager, the hook at a mined address, one intent and helpers to buy and
///      settle orders.
abstract contract RouteBase is Test {
    /// @dev The pool's name: the intent, or `featured.<intent>` for a sponsored pool.
    string internal INTENT = "swap-eth-usd";
    string internal constant BASE_INTENT = "swap-eth-usd";
    uint40 internal constant PRICE = 1_000_000;
    uint40 internal constant FEE = 10_000;
    uint32 internal constant DELIVERY = 1 hours;
    uint24 internal constant CHALLENGE = 1 hours;
    uint64 internal constant BOND = 10_000_000;
    uint32 internal constant MAX_REQUEST = 1024;

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
        | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.BEFORE_DONATE_FLAG;

    IPoolManager internal manager;
    PoolSwapTest internal router;
    TestUSDC internal usdc;
    MockAliases internal aliases;
    MockProviders internal providerBook;
    MockScores internal scores;
    MockRanker internal ranker;
    RouteHook internal hook;
    PoolKey internal key;
    bytes32 internal intentKey;
    MockMarket internal market;
    bytes32 internal node;
    address internal governance = makeAddr("governance");
    address internal treasury = makeAddr("treasury");

    mapping(address account => uint256) internal keyOf;
    /// @dev Order records, from `Opened`; settlement calls pass them back.
    mapping(bytes32 id => Escrow.Record) internal rec;
    bytes32[] internal opened;
    /// @dev The `inactiveMask` of the last `Routed` event seen.
    uint16 internal lastRoutedMask;
    uint256 internal nextNonce;

    function _deploy() internal {
        vm.warp(100 days);
        manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        router = new PoolSwapTest(manager);
        usdc = new TestUSDC();
        aliases = new MockAliases();
        providerBook = new MockProviders();
        scores = new MockScores(address(providerBook));
        ranker = new MockRanker();
        market = new MockMarket();
        intentKey = keccak256(bytes(INTENT));
        TicketFactory tickets = new TicketFactory();

        bytes memory args = abi.encode(
            manager,
            Currency.wrap(address(usdc)),
            AliasManager(address(aliases)),
            ScoreBook(address(scores)),
            OrganicRanker(address(ranker)),
            IFeatured(address(market)),
            tickets,
            governance,
            treasury
        );
        (address mined, bytes32 salt) = HookMiner.find(address(this), FLAGS, type(RouteHook).creationCode, args);
        hook = new RouteHook{salt: salt}(
            manager,
            Currency.wrap(address(usdc)),
            AliasManager(address(aliases)),
            ScoreBook(address(scores)),
            OrganicRanker(address(ranker)),
            IFeatured(address(market)),
            tickets,
            governance,
            treasury
        );
        assertEq(address(hook), mined);

        bytes32 intentNode = keccak256(abi.encode(aliases.ROOT_NODE(), keccak256(bytes(BASE_INTENT))));
        node = keccak256(abi.encode(intentNode, keccak256(bytes(_sponsored() ? "featured" : "best"))));
        aliases.reserve(node);
        vm.startPrank(governance);
        hook.setRule(INTENT, PRICE, FEE, DELIVERY, CHALLENGE, BOND, MAX_REQUEST);
        key = hook.createPool(INTENT);
        vm.stopPrank();
    }

    // Actors

    function _actor(string memory name) internal returns (address account) {
        uint256 pk;
        (account, pk) = makeAddrAndKey(name);
        keyOf[account] = pk;
        usdc.mint(account, 1_000_000e6);
        vm.startPrank(account);
        usdc.approve(address(router), type(uint256).max);
        usdc.approve(address(hook), type(uint256).max);
        vm.stopPrank();
    }

    function _providers(uint256 count, string memory prefix) internal returns (address[] memory list) {
        list = new address[](count);
        for (uint256 i; i < count; ++i) {
            list[i] = _actor(string.concat(prefix, vm.toString(i)));
            vm.prank(list[i]);
            hook.optIn(INTENT, 1);
        }
    }

    function _epoch() internal view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }

    /// @dev Move to the start of the next epoch.
    function _nextEpoch() internal {
        vm.warp((uint256(_epoch()) + 1) * 1 days + 1);
    }

    function _sponsored() internal view returns (bool) {
        return keccak256(bytes(INTENT)) != keccak256(bytes(BASE_INTENT));
    }

    /// @dev Publish a ranking, or for a sponsored pool sold units, for the current epoch and take
    ///      the snapshot.
    function _publishAndSync(address[] memory ranked, uint32[] memory weights) internal {
        if (_sponsored()) market.award(keccak256(bytes(BASE_INTENT)), _epoch(), true, ranked, weights);
        else ranker.publish(intentKey, _epoch(), ranked, weights);
        hook.sync(INTENT);
    }

    function _equalWeights(uint256 n) internal pure returns (uint32[] memory w) {
        w = new uint32[](n);
        for (uint256 i; i < n; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            w[i] = uint32(10_000 / n);
        }
        // forge-lint: disable-next-line(divide-before-multiply,unsafe-typecast)
        w[0] += uint32(10_000 - (10_000 / n) * n);
    }

    // Orders

    function _order(address buyer, bytes memory request) internal returns (RouteHook.Order memory order) {
        order = RouteHook.Order({
            buyer: buyer,
            intentNode: node,
            maxPrice: PRICE,
            requestHash: keccak256(request),
            deadline: block.timestamp + 1 hours,
            nonce: ++nextNonce
        });
    }

    function _sign(address signer, bytes32 digest) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keyOf[signer], digest);
        return abi.encodePacked(r, s, v);
    }

    function _hookData(RouteHook.Order memory order, bytes memory request) internal view returns (bytes memory) {
        return abi.encode(order, _sign(order.buyer, hook.orderId(order)), request);
    }

    function _swapParams() internal view returns (SwapParams memory) {
        bool usdcFirst = Currency.unwrap(key.currency0) == address(usdc);
        return SwapParams({
            zeroForOne: usdcFirst,
            amountSpecified: 1,
            sqrtPriceLimitX96: usdcFirst ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
        });
    }

    function _swap(address payer, bytes memory hookData) internal {
        SwapParams memory p = _swapParams();
        vm.recordLogs();
        vm.prank(payer);
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), hookData);
        _captureRecords();
    }

    /// @dev Keeps the records of orders opened since `vm.recordLogs`.
    function _captureRecords() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(hook)) continue;
            if (logs[i].topics[0] == RouteHook.Opened.selector) {
                rec[logs[i].topics[1]] = abi.decode(logs[i].data, (Escrow.Record));
                opened.push(logs[i].topics[1]);
            } else if (logs[i].topics[0] == RouteHook.Routed.selector) {
                (,,, lastRoutedMask) = abi.decode(logs[i].data, (uint256, uint32, bytes32, uint16));
            }
        }
    }

    function _status(bytes32 id) internal view returns (Escrow.Status status) {
        (status,) = hook.orderState(id);
    }

    /// @dev Buy one ticket for `buyer`; returns the order id and its provider.
    function _buy(address buyer) internal returns (bytes32 id, address provider) {
        bytes memory request = abi.encodePacked("quote 1 ETH ", vm.toString(nextNonce));
        RouteHook.Order memory order = _order(buyer, request);
        _swap(buyer, _hookData(order, request));
        id = hook.orderId(order);
        provider = rec[id].provider;
    }

    function _receipt(address signer, bytes32 id, bytes32 response) internal view returns (bytes memory) {
        return _sign(signer, hook.receiptDigest(id, rec[id].requestHash, response));
    }

    function _deliver(bytes32 id) internal {
        address provider = rec[id].provider;
        hook.deliver(id, rec[id], keccak256("ok"), _receipt(provider, id, keccak256("ok")));
    }

    function _release(bytes32 id) internal {
        Escrow.Record memory o = rec[id];
        bytes32 response = keccak256("ok");
        hook.release(id, rec[id], response, _receipt(o.buyer, id, response), _receipt(o.provider, id, response));
    }

    /// @dev The revert the pool manager raises when the hook reverts in `beforeSwap`.
    function _hookRevert(bytes memory reason) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(hook),
            IHooks.beforeSwap.selector,
            reason,
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    // Accounting

    /// @dev The hook's USDC claims.
    function _claims() internal view returns (uint256) {
        return manager.balanceOf(address(hook), uint256(uint160(address(usdc))));
    }

    /// @dev The member that the next order goes to, from the snapshot (Lean `pick`), with weight
    ///      0 for members whose free bond cannot reserve price + fee, as the hook does.
    function _nextPick() internal view returns (bool found, address provider) {
        (,, uint256 price, uint256 fee, address[] memory members, uint256[] memory weights, int256[] memory credits,) =
            hook.routing(INTENT);
        while (true) {
            uint256 winner;
            (found, winner) = Swrr.pick(weights, credits, Swrr.ALL);
            if (!found) return (false, address(0));
            (uint64 amount, uint64 reserved,,,,,) = hook.bondOf(intentKey, members[winner]);
            if (amount >= reserved && amount - reserved >= price + fee) return (true, members[winner]);
            weights[winner] = 0;
        }
    }
}
