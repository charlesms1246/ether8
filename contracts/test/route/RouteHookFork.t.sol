// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test, console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {HookMiner} from "@uniswap/v4-hooks/utils/HookMiner.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {AliasManager} from "../../src/AliasManager.sol";
import {IFeatured} from "../../src/interfaces/IFeatured.sol";
import {OrganicRanker} from "../../src/OrganicRanker.sol";
import {ProviderBook} from "../../src/ProviderBook.sol";
import {ScoreBook} from "../../src/ScoreBook.sol";
import {Escrow} from "../../src/route/Escrow.sol";
import {RouteHook} from "../../src/route/RouteHook.sol";
import {TicketFactory} from "../../src/route/Ticket.sol";

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @dev On a Sepolia fork: a buyer pays in ETH and receives a ticket in one transaction through
///      the deployed Universal Router. One `V4_SWAP` swaps ETH for exactly `price + fee` USDC on
///      the existing hookless ETH/USDC pool (fee 500), then USDC for one ticket on the routed
///      pool, with the signed order passed through as `hookData`. The hook runs against the
///      deployed PoolManager, AliasManager, ScoreBook, OrganicRanker and ProviderBook.
///
///      Mocked, because no provider qualifies on Sepolia yet (both members' last scores, 4959
///      and 4893, are under the floor of 5000): `ScoreBook.FLOOR()`, so `OrganicRanker.rank`
///      computes real weights from the real scores and members, and `ScoreBook.eligible` for
///      those members. `ScoreBook.currentEpoch()` is mocked only while the rule is set, so it
///      applies at once instead of two epochs later. When the keeper has not published the current
///      epoch, or a member has no score from the epoch before, the publication and the members'
///      scores of the epoch before are mocked too, so the test does not depend on the live ranking.
contract RouteHookForkTest is Test {
    /// @dev Universal Router commands.
    uint8 internal constant V4_SWAP = 0x10;
    uint8 internal constant SWEEP = 0x04;
    address internal constant MSG_SENDER = address(1);
    string internal constant INTENT = "swap-eth-usd";
    uint40 internal constant PRICE = 10_000;
    uint40 internal constant FEE = 1000;

    /// @dev The deployed router's layout (v4-periphery 1.0); the pinned periphery source adds a
    ///      field.
    struct ExactOutputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountOut;
        uint128 amountInMaximum;
        bytes hookData;
    }

    IPoolManager internal manager;
    address internal usdc;
    ScoreBook internal scores;
    OrganicRanker internal ranker;
    ProviderBook internal providers;
    IUniversalRouter internal router;
    RouteHook internal hook;
    PoolKey internal key;
    address internal buyer;
    uint256 internal buyerKey;

    function setUp() public {
        if (!vm.envExists("SEPOLIA_RPC_URL")) vm.skip(true);
        // a few blocks back: the node can lag behind the latest block it reports
        vm.createSelectFork(vm.envString("SEPOLIA_RPC_URL"));
        vm.createSelectFork(vm.envString("SEPOLIA_RPC_URL"), block.number - 5);
        manager = IPoolManager(vm.envAddress("V4_POOL_MANAGER"));
        usdc = vm.envAddress("USDC_SEPOLIA");
        scores = ScoreBook(vm.envAddress("SCOREBOOK_ADDRESS"));
        ranker = OrganicRanker(vm.envAddress("ORGANIC_RANKER_ADDRESS"));
        providers = ProviderBook(vm.envAddress("PROVIDERBOOK_ADDRESS"));
        router = IUniversalRouter(vm.envAddress("UNIVERSAL_ROUTER"));
        assertEq(address(scores.PROVIDERS()), address(providers));
        (buyer, buyerKey) = makeAddrAndKey("fork-buyer");

        _deployHook();
        _snapshot();
    }

    function _deployHook() internal {
        TicketFactory tickets = new TicketFactory();
        bytes memory args = abi.encode(
            manager,
            Currency.wrap(usdc),
            AliasManager(vm.envAddress("ETHER8_ALIAS_MANAGER")),
            scores,
            ranker,
            IFeatured(address(0)),
            tickets,
            address(this),
            address(this)
        );
        uint160 flags = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG
            | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.BEFORE_DONATE_FLAG;
        (address mined, bytes32 salt) = HookMiner.find(address(this), flags, type(RouteHook).creationCode, args);
        hook = new RouteHook{salt: salt}(
            manager,
            Currency.wrap(usdc),
            AliasManager(vm.envAddress("ETHER8_ALIAS_MANAGER")),
            scores,
            ranker,
            IFeatured(address(0)),
            tickets,
            address(this),
            address(this)
        );
        assertEq(address(hook), mined);

        // the rule applies in this epoch
        uint64 epoch = scores.currentEpoch();
        vm.mockCall(address(scores), abi.encodeCall(ScoreBook.currentEpoch, ()), abi.encode(epoch - 2));
        hook.setRule(INTENT, PRICE, FEE, 120, 600, 100_000, 1024);
        vm.clearMockedCalls();
        key = hook.createPool(INTENT);
    }

    /// @dev The members of the live intent opt in, and the hook takes the snapshot from the
    ///      live ranking (with the floor mocked, see above).
    function _snapshot() internal {
        uint64 epoch = scores.currentEpoch();
        address[] memory members = providers.membersOf(INTENT);
        assertGt(members.length, 0);
        if (!_isLive(members, epoch)) _standInForKeeper(members, epoch);

        vm.mockCall(address(scores), abi.encodeWithSelector(scores.FLOOR.selector), abi.encode(uint16(1)));
        for (uint256 i; i < members.length; ++i) {
            vm.mockCall(
                address(scores), abi.encodeCall(ScoreBook.eligible, (members[i], INTENT, epoch - 1)), abi.encode(true)
            );
            deal(usdc, members[i], 1e6);
            vm.startPrank(members[i]);
            IERC20(usdc).approve(address(hook), type(uint256).max);
            hook.optIn(INTENT, 1);
            vm.stopPrank();
        }
        hook.sync(INTENT);
        vm.clearMockedCalls();

        // the live ranking decides who is in: a member with no known score is left out
        (,,,, address[] memory snapshot, uint256[] memory weights,,) = hook.routing(INTENT);
        assertGt(snapshot.length, 0);
        for (uint256 i; i < snapshot.length; ++i) {
            assertTrue(providers.isMember(snapshot[i], INTENT));
            console.log("member", snapshot[i], "weight", weights[i]);
        }
    }

    /// @dev The keeper published this epoch and every member has a score from the epoch before: when
    ///      probers are out or the keeper is behind, neither holds and the live ranking is empty.
    function _isLive(address[] memory members, uint64 epoch) internal view returns (bool) {
        if (ranker.publishedEpoch(keccak256(bytes(INTENT))) != epoch) return false;
        for (uint256 i; i < members.length; ++i) {
            (, bool known) = scores.scoreOf(members[i], epoch - 1);
            if (!known) return false;
        }
        return true;
    }

    function _standInForKeeper(address[] memory members, uint64 epoch) internal {
        console.log("the live ranking is not ready: the publication and last scores are mocked");
        vm.mockCall(
            address(ranker),
            abi.encodeWithSelector(ranker.publishedEpoch.selector, keccak256(bytes(INTENT))),
            abi.encode(epoch)
        );
        for (uint256 i; i < members.length; ++i) {
            vm.mockCall(
                address(scores),
                abi.encodeCall(ScoreBook.scoreOf, (members[i], epoch - 1)),
                abi.encode(uint16(4959), true)
            );
        }
    }

    function test_ethToTicketInOneTransaction() public {
        PoolKey memory ethUsdc = PoolKey(Currency.wrap(address(0)), Currency.wrap(usdc), 500, 10, IHooks(address(0)));
        uint128 paid = PRICE + FEE;

        bytes memory request = bytes('{"intent":"swap-eth-usd","amount":"1"}');
        RouteHook.Order memory order = RouteHook.Order({
            buyer: buyer,
            intentNode: _node(),
            maxPrice: PRICE,
            requestHash: keccak256(request),
            deadline: block.timestamp + 300,
            nonce: 1
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, hook.orderId(order));
        bytes memory hookData = abi.encode(order, abi.encodePacked(r, s, v), request);

        bool usdcFirst = Currency.unwrap(key.currency0) == usdc;
        Currency ticket = usdcFirst ? key.currency1 : key.currency0;
        bytes[] memory params = new bytes[](4);
        params[0] = abi.encode(ExactOutputSingleParams(ethUsdc, true, paid, 0.01 ether, ""));
        params[1] = abi.encode(ExactOutputSingleParams(key, usdcFirst, 1, paid, hookData));
        params[2] = abi.encode(Currency.wrap(address(0)), uint256(0.01 ether));
        params[3] = abi.encode(ticket, uint256(1));
        bytes memory actions = abi.encodePacked(
            uint8(Actions.SWAP_EXACT_OUT_SINGLE),
            uint8(Actions.SWAP_EXACT_OUT_SINGLE),
            uint8(Actions.SETTLE_ALL),
            uint8(Actions.TAKE_ALL)
        );
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(actions, params);
        inputs[1] = abi.encode(address(0), MSG_SENDER, uint256(0));

        vm.deal(buyer, 1 ether);
        uint256 claimsBefore = manager.balanceOf(address(hook), uint256(uint160(usdc)));
        vm.recordLogs();
        vm.prank(buyer);
        router.execute{value: 0.01 ether}(abi.encodePacked(V4_SWAP, SWEEP), inputs, block.timestamp + 300);

        // one ticket, paid in ETH, with exactly price + fee in escrow
        assertEq(IERC20(Currency.unwrap(ticket)).balanceOf(buyer), 1);
        assertEq(manager.balanceOf(address(hook), uint256(uint160(usdc))) - claimsBefore, paid);
        assertEq(IERC20(usdc).balanceOf(buyer), 0);
        console.log("ETH spent (wei):", 1 ether - buyer.balance);

        bytes32 id = hook.orderId(order);
        (Escrow.Status status,) = hook.orderState(id);
        assertEq(uint256(status), uint256(Escrow.Status.Open));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool routed;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(hook) && logs[i].topics[0] == RouteHook.Routed.selector) {
                assertEq(logs[i].topics[1], id);
                console.log("routed to", address(uint160(uint256(logs[i].topics[2]))));
                routed = true;
            }
        }
        assertTrue(routed);
    }

    function _node() internal view returns (bytes32) {
        AliasManager aliases = AliasManager(vm.envAddress("ETHER8_ALIAS_MANAGER"));
        bytes32 intentNode = keccak256(abi.encode(aliases.ROOT_NODE(), keccak256(bytes(INTENT))));
        return keccak256(abi.encode(intentNode, keccak256("best")));
    }
}
