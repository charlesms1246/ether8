// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/console.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {Escrow} from "../../src/route/Escrow.sol";
import {RouteHook} from "../../src/route/RouteHook.sol";
import {RouteSync} from "../../src/route/RouteSync.sol";
import {Swrr} from "../../src/route/Swrr.sol";
import {Ticket} from "../../src/route/Ticket.sol";
import {RouteBase, TestUSDC} from "./base/RouteBase.sol";

contract RouteHookTest is RouteBase {
    address internal buyer;
    address[] internal ps;

    function setUp() public {
        _deploy();
        buyer = _actor("buyer");
        ps = _providers(3, "provider-");
        // rule version 1 applies two epochs after it was set
        _nextEpoch();
        _nextEpoch();
        _publishAndSync(ps, _equalWeights(3));
    }

    function _swapReverts(address payer, bytes memory data, bytes memory reason) internal {
        SwapParams memory p = _swapParams();
        vm.prank(payer);
        vm.expectRevert(_hookRevert(reason));
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);
    }

    // Purchase and settlement

    function test_buyDeliverRelease() public {
        uint256 paid = usdc.balanceOf(buyer);
        (bytes32 id, address provider) = _buy(buyer);
        assertEq(provider, ps[0]); // the top-ranked member wins a tie
        assertEq(paid - usdc.balanceOf(buyer), PRICE + FEE);

        // the buyer holds one ticket, a 0-decimal receipt
        Ticket ticket =
            Ticket(Currency.unwrap(Currency.unwrap(key.currency0) == address(usdc) ? key.currency1 : key.currency0));
        assertEq(ticket.balanceOf(buyer), 1);
        assertEq(ticket.decimals(), 0);
        assertEq(_claims(), 3 * uint256(BOND) + PRICE + FEE);

        _deliver(id);
        _release(id);
        assertEq(uint256(_status(id)), uint256(Escrow.Status.Released));
        assertEq(hook.balanceOf(provider), PRICE);
        assertEq(hook.fees(), FEE);

        uint256 before = usdc.balanceOf(provider);
        vm.prank(provider);
        hook.withdraw();
        assertEq(usdc.balanceOf(provider) - before, PRICE);

        hook.sweep();
        assertEq(usdc.balanceOf(treasury), FEE);
        assertEq(_claims(), 3 * uint256(BOND));
    }

    /// @dev A dispute that stands burns the price; the fee accrues; nobody is paid (DC27-a).
    function test_disputeBurns() public {
        (bytes32 id, address provider) = _buy(buyer);
        _deliver(id);
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.Dispute, Escrow.Status.Delivered));
        hook.dispute(id, rec[id]);
        vm.prank(buyer);
        hook.dispute(id, rec[id]);

        // not before a whole window after the dispute
        vm.warp(block.timestamp + CHALLENGE);
        vm.expectRevert(
            abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.ResolveDispute, Escrow.Status.Disputed)
        );
        hook.resolveDispute(id, rec[id]);
        vm.warp(block.timestamp + 1);
        hook.resolveDispute(id, rec[id]);

        assertEq(uint256(_status(id)), uint256(Escrow.Status.Burned));
        assertEq(hook.balanceOf(buyer), 0);
        assertEq(hook.balanceOf(provider), 0);
        assertEq(hook.burned(), PRICE);
        assertEq(hook.fees(), FEE);

        hook.sweep();
        assertEq(manager.balanceOf(hook.BURN_SINK(), uint256(uint160(address(usdc)))), PRICE);
        assertEq(usdc.balanceOf(treasury), FEE);
    }

    /// @dev A co-signed receipt still releases a disputed order, paying the price only.
    function test_cosignedReleaseAfterDispute() public {
        (bytes32 id, address provider) = _buy(buyer);
        _deliver(id);
        vm.prank(buyer);
        hook.dispute(id, rec[id]);
        _release(id);
        assertEq(hook.balanceOf(provider), PRICE);
        assertEq(hook.fees(), FEE);
    }

    function test_refundAfterDeliveryWindow() public {
        (bytes32 id,) = _buy(buyer);
        vm.warp(block.timestamp + DELIVERY);
        // due is not past yet, and delivery is already too late
        vm.expectRevert(abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.Refund, Escrow.Status.Open));
        hook.refund(id, rec[id]);
        bytes memory late = _receipt(rec[id].provider, id, keccak256("ok"));
        vm.expectRevert(abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.Deliver, Escrow.Status.Open));
        hook.deliver(id, rec[id], keccak256("ok"), late);
        vm.warp(block.timestamp + 1);
        hook.refund(id, rec[id]);
        assertEq(hook.balanceOf(buyer), PRICE + FEE);
        assertEq(uint256(_status(id)), uint256(Escrow.Status.Refunded));
    }

    /// @dev Non-delivery: the buyer is refunded from escrow and the provider's bond pays the same
    ///      amount as a burned penalty. Below the rule's bond it is frozen; after topping up it
    ///      returns at the next sync, not before.
    function test_refundPenalisesTheBond() public {
        (bytes32 id, address provider) = _buy(buyer);
        vm.warp(block.timestamp + DELIVERY + 1);
        hook.refund(id, rec[id]);
        (uint64 bond,,,,,,) = hook.bondOf(intentKey, provider);
        assertEq(bond, BOND - PRICE - FEE);
        assertEq(hook.burned(), PRICE + FEE);
        assertEq(hook.balanceOf(buyer), PRICE + FEE);
        (,,,,,,, uint16 inactive) = hook.routing(INTENT);
        assertEq(inactive, 1);

        vm.prank(provider);
        hook.optIn(INTENT, 1);
        (bond,,,,,,) = hook.bondOf(intentKey, provider);
        assertEq(bond, BOND);
        (,,,,,,, inactive) = hook.routing(INTENT);
        assertEq(inactive, 1);
        _nextEpoch();
        _publishAndSync(ps, _equalWeights(3));
        (,,,,,,, inactive) = hook.routing(INTENT);
        assertEq(inactive, 0);
    }

    /// @dev DC27-y with the correction: each order reserves price + fee of its provider's bond
    ///      until delivery, so a 10 USDC bond holds 9 undelivered orders at 1.01. On its next turn
    ///      the provider is skipped for that order only: the order goes to the next pick in the
    ///      same call and the skip shows in that order's `inactiveMask`, but nothing is frozen.
    ///      Its weight is 0 for that order, so its credit does not move; once it delivers it wins
    ///      again without waiting for a sync.
    function test_fullBondIsSkippedForTheOrderOnly() public {
        uint256 held;
        for (uint256 i; held < 9; ++i) {
            (bytes32 id, address provider) = _buy(buyer);
            if (provider == ps[0]) ++held;
            else _deliver(id);
        }
        (, uint64 reserved, uint32 open,,,,) = hook.bondOf(intentKey, ps[0]);
        assertEq(reserved, 9 * uint256(PRICE + FEE));
        assertEq(open, 9);

        // play on until ps[0] would win by credit
        while (true) {
            (,,,, address[] memory members, uint256[] memory weights, int256[] memory credits,) = hook.routing(INTENT);
            (, uint256 w) = Swrr.pick(weights, credits, Swrr.ALL);
            if (members[w] == ps[0]) break;
            (bytes32 id,) = _buy(buyer);
            _deliver(id);
        }
        (,,,,,, int256[] memory before,) = hook.routing(INTENT);
        (bytes32 skippedOrder, address got) = _buy(buyer);
        assertTrue(got != ps[0]);
        assertEq(lastRoutedMask, 1);
        (,,,,,, int256[] memory afterSkip, uint16 inactive) = hook.routing(INTENT);
        assertEq(inactive, 0, "not frozen");
        assertEq(afterSkip[0], before[0], "weight 0 for the order: no accrual");
        _deliver(skippedOrder);

        // once it delivers it is routed again, within one round of the three members
        _deliverAll(ps[0]);
        bool again;
        for (uint256 i; i < 3 && !again; ++i) {
            (, got) = _buy(buyer);
            again = got == ps[0];
        }
        assertTrue(again);
    }

    function test_ruleBondMustHoldOneOrder() public {
        vm.prank(governance);
        vm.expectRevert(RouteSync.InvalidRule.selector);
        hook.setRule(INTENT, PRICE, FEE, DELIVERY, CHALLENGE, PRICE + FEE - 1, MAX_REQUEST);
        vm.prank(governance);
        hook.setRule(INTENT, PRICE, FEE, DELIVERY, CHALLENGE, PRICE + FEE, MAX_REQUEST);
    }

    /// @dev After a slash leaves no bond, a refund still releases the reservation and takes what
    ///      is left: nothing.
    function test_penaltyTakesWhatIsLeft() public {
        (bytes32 id, address provider) = _buy(buyer);
        bytes32 a = keccak256("a");
        bytes32 b = keccak256("b");
        hook.slash(id, rec[id], a, _receipt(provider, id, a), b, _receipt(provider, id, b));
        uint256 burnedBefore = hook.burned();
        vm.warp(block.timestamp + DELIVERY + 1);
        hook.refund(id, rec[id]);
        (uint64 amount, uint64 reserved, uint32 open,,,,) = hook.bondOf(intentKey, provider);
        assertEq(amount, 0);
        assertEq(reserved, 0);
        assertEq(open, 0);
        assertEq(hook.burned(), burnedBefore);
        assertEq(hook.balanceOf(buyer), PRICE + FEE);
    }

    function _deliverAll(address provider) internal {
        for (uint256 i; i < opened.length; ++i) {
            bytes32 id = opened[i];
            if (rec[id].provider != provider || _status(id) != Escrow.Status.Open) continue;
            _deliver(id);
        }
    }

    function test_claimAfterWindow() public {
        (bytes32 id, address provider) = _buy(buyer);
        _deliver(id);
        vm.warp(block.timestamp + CHALLENGE);
        vm.expectRevert();
        hook.claimAfterWindow(id, rec[id]);
        vm.warp(block.timestamp + 1);
        hook.claimAfterWindow(id, rec[id]);
        assertEq(hook.balanceOf(provider), PRICE);
    }

    function test_deliverNeedsProviderSignature() public {
        (bytes32 id,) = _buy(buyer);
        bytes memory forged = _receipt(buyer, id, keccak256("ok"));
        vm.expectRevert(abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.Deliver, Escrow.Status.Open));
        hook.deliver(id, rec[id], keccak256("ok"), forged);
    }

    function test_releaseNeedsBothSignatures() public {
        (bytes32 id, address provider) = _buy(buyer);
        _deliver(id);
        bytes32 r = keccak256("ok");
        bytes memory sig = _receipt(provider, id, r);
        vm.expectRevert(abi.encodeWithSelector(Escrow.NotAllowed.selector, Escrow.Act.Release, Escrow.Status.Delivered));
        hook.release(id, rec[id], r, sig, sig);
    }

    // Orders

    /// @dev DC27-t: the order id is the EIP-712 digest of the signed order, recomputed here
    ///      from the domain ("Ether8 RouteHook", "1", chainid, hook).
    function test_orderIdIsTheEip712Digest() public {
        bytes memory request = "req";
        RouteHook.Order memory order = _order(buyer, request);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Ether8 RouteHook"),
                keccak256("1"),
                block.chainid,
                address(hook)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Order(address buyer,bytes32 intentNode,uint256 maxPrice,bytes32 requestHash,uint256 deadline,uint256 nonce)"
                ),
                order.buyer,
                order.intentNode,
                order.maxPrice,
                order.requestHash,
                order.deadline,
                order.nonce
            )
        );
        bytes32 expected = keccak256(abi.encodePacked("\x19\x01", domain, structHash));
        assertEq(hook.orderId(order), expected);

        bytes memory data = _hookData(order, request);
        SwapParams memory p = _swapParams();
        vm.recordLogs();
        vm.prank(buyer);
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool requested;
        bool routed;
        bool opened;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == RouteHook.Requested.selector) {
                assertEq(logs[i].topics[1], expected);
                assertEq(abi.decode(logs[i].data, (bytes)), request);
                requested = true;
            }
            if (logs[i].topics[0] == RouteHook.Routed.selector) {
                assertEq(logs[i].topics[1], expected);
                routed = true;
            }
            if (logs[i].topics[0] == RouteHook.Opened.selector) {
                assertEq(logs[i].topics[1], expected);
                Escrow.Record memory r = abi.decode(logs[i].data, (Escrow.Record));
                assertEq(r.buyer, buyer);
                assertEq(r.requestHash, keccak256(request));
                assertEq(r.due, block.timestamp + DELIVERY);
                opened = true;
            }
        }
        assertTrue(requested && routed && opened);
    }

    function test_orderChecks() public {
        bytes memory request = "req";
        RouteHook.Order memory order = _order(buyer, request);
        bytes memory data = _hookData(order, request);
        _swap(buyer, data);
        // replay
        _swapReverts(buyer, data, abi.encodeWithSelector(RouteHook.NonceUsed.selector));

        // a request that is not the signed one
        order = _order(buyer, request);
        _swapReverts(
            buyer,
            abi.encode(order, _sign(buyer, hook.orderId(order)), bytes("other")),
            abi.encodeWithSelector(RouteHook.RequestMismatch.selector)
        );

        // another signer
        order = _order(buyer, request);
        _swapReverts(
            buyer,
            abi.encode(order, _sign(ps[1], hook.orderId(order)), request),
            abi.encodeWithSelector(RouteHook.BadSignature.selector)
        );

        // price above the buyer's limit
        order = _order(buyer, request);
        order.maxPrice = PRICE - 1;
        _swapReverts(buyer, _hookData(order, request), abi.encodeWithSelector(RouteHook.PriceAboveMax.selector));

        // expired signature
        order = _order(buyer, request);
        order.deadline = block.timestamp - 1;
        _swapReverts(buyer, _hookData(order, request), abi.encodeWithSelector(RouteHook.Expired.selector));

        // another intent
        order = _order(buyer, request);
        order.intentNode = bytes32(uint256(1));
        _swapReverts(buyer, _hookData(order, request), abi.encodeWithSelector(RouteHook.WrongIntent.selector));

        // a request longer than the rule allows
        bytes memory long = new bytes(MAX_REQUEST + 1);
        order = _order(buyer, long);
        _swapReverts(buyer, _hookData(order, long), abi.encodeWithSelector(RouteHook.RequestTooLong.selector));
    }

    /// @dev Self-orders revert: the buyer is the provider, or shares its cluster (DC27-i).
    function test_selfOrdersRevert() public {
        bytes memory request = "req";
        // the first order goes to ps[0]
        RouteHook.Order memory order = _order(ps[0], request);
        _swapReverts(ps[0], _hookData(order, request), abi.encodeWithSelector(RouteHook.SelfOrder.selector));

        address sibling = _actor("sibling");
        providerBook.setCluster(sibling, 7);
        providerBook.setCluster(ps[0], 7);
        order = _order(sibling, request);
        _swapReverts(sibling, _hookData(order, request), abi.encodeWithSelector(RouteHook.SelfOrder.selector));

        // the reverted orders accrued nothing: ps[0] is still next
        (, address provider) = _buy(buyer);
        assertEq(provider, ps[0]);
    }

    /// @dev DC27-g: only exact output of one ticket, USDC in.
    function test_onlyOneTicketExactOutput() public {
        bytes memory request = "req";
        RouteHook.Order memory order = _order(buyer, request);
        bytes memory data = _hookData(order, request);
        SwapParams memory p = _swapParams();

        p.amountSpecified = 2;
        vm.prank(buyer);
        vm.expectRevert(_hookRevert(abi.encodeWithSelector(RouteHook.InvalidSwap.selector)));
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);

        p.amountSpecified = -1;
        vm.prank(buyer);
        vm.expectRevert(_hookRevert(abi.encodeWithSelector(RouteHook.InvalidSwap.selector)));
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);

        p = _swapParams();
        p.zeroForOne = !p.zeroForOne;
        p.sqrtPriceLimitX96 = p.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
        vm.prank(buyer);
        vm.expectRevert(_hookRevert(abi.encodeWithSelector(RouteHook.InvalidSwap.selector)));
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);
    }

    function test_noLiquidityNoDonationsNoOtherPools() public {
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(manager);
        vm.expectRevert();
        lp.modifyLiquidity(key, ModifyLiquidityParams(-10, 10, 1e18, 0), "");

        PoolDonateTest donor = new PoolDonateTest(manager);
        vm.expectRevert();
        donor.donate(key, 1, 1, "");

        // another pool on the hook, initialized by someone else
        TestUSDC other = new TestUSDC();
        (Currency c0, Currency c1) = address(other) < address(usdc)
            ? (Currency.wrap(address(other)), Currency.wrap(address(usdc)))
            : (Currency.wrap(address(usdc)), Currency.wrap(address(other)));
        PoolKey memory foreign = PoolKey(c0, c1, key.fee, key.tickSpacing, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(foreign, 2 ** 96);
    }

    function test_permissionBits() public view {
        uint160 bits = uint160(address(hook)) & Hooks.ALL_HOOK_MASK;
        assertEq(bits, FLAGS);
        IHooks h = IHooks(address(hook));
        assertTrue(Hooks.hasPermission(h, Hooks.BEFORE_INITIALIZE_FLAG));
        assertTrue(Hooks.hasPermission(h, Hooks.BEFORE_ADD_LIQUIDITY_FLAG));
        assertTrue(Hooks.hasPermission(h, Hooks.BEFORE_SWAP_FLAG));
        assertTrue(Hooks.hasPermission(h, Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG));
        assertTrue(Hooks.hasPermission(h, Hooks.BEFORE_DONATE_FLAG));
        // afterSwap is dropped (DC27-f)
        assertFalse(Hooks.hasPermission(h, Hooks.AFTER_SWAP_FLAG));
        assertFalse(Hooks.hasPermission(h, Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG));
        assertFalse(Hooks.hasPermission(h, Hooks.AFTER_INITIALIZE_FLAG));
        assertFalse(Hooks.hasPermission(h, Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG));
    }

    // Slash and unbonding

    /// @dev DC25 and DC27-n: two receipts for one order with different responses take the whole
    ///      bond, 10% to the reporter and 90% burned; the provider is frozen.
    function test_slashOnConflictingReceipts() public {
        (bytes32 id, address provider) = _buy(buyer);
        bytes32 a = keccak256("answer a");
        bytes32 b = keccak256("answer b");
        bytes memory sigA = _receipt(provider, id, a);
        bytes memory sigB = _receipt(provider, id, b);
        address reporter = makeAddr("reporter");

        vm.expectRevert(RouteHook.SameResponse.selector);
        hook.slash(id, rec[id], a, sigA, a, sigA);
        bytes memory byBuyer = _receipt(buyer, id, b);
        vm.expectRevert(RouteHook.BadSignature.selector);
        hook.slash(id, rec[id], a, sigA, b, byBuyer);

        vm.prank(reporter);
        hook.slash(id, rec[id], a, sigA, b, sigB);
        assertEq(hook.balanceOf(reporter), BOND / 10);
        assertEq(hook.burned(), BOND - BOND / 10);
        (uint64 amount,,,, bool out,,) = hook.bondOf(intentKey, provider);
        assertEq(amount, 0);
        assertTrue(out);
        (,,,,,,, uint16 inactive) = hook.routing(INTENT);
        assertEq(inactive, 1);

        vm.expectRevert(RouteHook.AlreadySlashed.selector);
        hook.slash(id, rec[id], a, sigA, b, sigB);

        // the order itself is untouched
        assertEq(uint256(_status(id)), uint256(Escrow.Status.Open));
    }

    function test_unbonding() public {
        (bytes32 id, address provider) = _buy(buyer);
        _deliver(id);
        vm.prank(provider);
        hook.optOut(INTENT);
        (,,, uint40 unbondsAt,,,) = hook.bondOf(intentKey, provider);
        // max(2 epochs, delivery + challenge window)
        assertEq(unbondsAt, block.timestamp + 2 days);

        vm.warp(unbondsAt);
        vm.prank(provider);
        vm.expectRevert(RouteSync.StillBonded.selector); // an order is still open
        hook.withdrawBond(INTENT);

        _release(id);
        vm.prank(provider);
        hook.withdrawBond(INTENT);
        assertEq(hook.balanceOf(provider), BOND + PRICE);
    }

    // Snapshots and rules

    /// @dev DC27-q: a new rule version applies from two epochs on; the snapshot keeps the
    ///      version and price it was taken with, and open orders keep theirs.
    function test_ruleVersionsStartTwoEpochsLater() public {
        vm.prank(governance);
        uint32 v2 = hook.setRule(INTENT, 2 * PRICE, FEE, DELIVERY, CHALLENGE, BOND, MAX_REQUEST);
        assertEq(v2, 2);
        assertEq(hook.ruleOf(INTENT, 2).activeFrom, _epoch() + 2);
        (bytes32 open,) = _buy(buyer);

        // next epoch: still version 1
        _nextEpoch();
        _publishAndSync(ps, _equalWeights(3));
        (, uint32 version, uint256 price,,,,,) = hook.routing(INTENT);
        assertEq(version, 1);
        assertEq(price, PRICE);

        // only ps[1] opts in to version 2
        vm.prank(ps[1]);
        hook.optIn(INTENT, 2);
        _nextEpoch();
        _publishAndSync(ps, _equalWeights(3));
        address[] memory members;
        uint256[] memory weights;
        (, version, price,, members, weights,,) = hook.routing(INTENT);
        assertEq(version, 2);
        assertEq(price, 2 * PRICE);
        assertEq(members.length, 1);
        assertEq(members[0], ps[1]);
        assertEq(weights[0], 10_000);

        // the order opened under version 1 keeps its price
        assertEq(rec[open].price, PRICE);
        RouteHook.Order memory order = _order(buyer, "req");
        order.maxPrice = 2 * PRICE;
        uint256 before = usdc.balanceOf(buyer);
        _swap(buyer, _hookData(order, "req"));
        assertEq(before - usdc.balanceOf(buyer), 2 * PRICE + FEE);
    }

    /// @dev DC27-r: a member that opts out is frozen at once and does not come back before the
    ///      next sync, even if it opts in again.
    function test_noRejoinBeforeSync() public {
        vm.prank(ps[0]);
        hook.optOut(INTENT);
        vm.prank(ps[0]);
        hook.optIn(INTENT, 1);
        for (uint256 i; i < 6; ++i) {
            (, address provider) = _buy(buyer);
            assertTrue(provider != ps[0]);
        }
        (,,,,,,, uint16 inactive) = hook.routing(INTENT);
        assertEq(inactive, 1);

        _nextEpoch();
        _publishAndSync(ps, _equalWeights(3));
        (,,,,,,, inactive) = hook.routing(INTENT);
        assertEq(inactive, 0);
        // its frozen credit carried over, so it is first in line
        (, address next) = _nextPick();
        assertEq(next, ps[0]);
    }

    /// @dev DC27-s: credits carry across a sync for members that remain; new members start at
    ///      0; departed members' credits are dropped. Indices follow the new rank order.
    function test_creditsCarryAcrossSync() public {
        _buy(buyer);
        _buy(buyer);
        (,,,,,, int256[] memory before,) = hook.routing(INTENT);
        // ps[0] and ps[1] won: credits -3332, -3333, +6665 with weights 3334/3333/3333
        assertEq(before[2], 6666);

        address newcomer = _providers(1, "newcomer-")[0];
        _nextEpoch();
        // ps[1] leaves; the ranking is now ps[2], newcomer, ps[0]
        address[] memory ranked = new address[](3);
        (ranked[0], ranked[1], ranked[2]) = (ps[2], newcomer, ps[0]);
        vm.prank(ps[1]);
        hook.optOut(INTENT);
        _publishAndSync(ranked, _equalWeights(3));

        (,,,, address[] memory members,, int256[] memory credits,) = hook.routing(INTENT);
        assertEq(members[0], ps[2]);
        assertEq(credits[0], before[2]);
        assertEq(members[1], newcomer);
        assertEq(credits[1], 0);
        assertEq(members[2], ps[0]);
        assertEq(credits[2], before[0]);
    }

    /// @dev DC27-s condition: the snapshot's weights are scaled back to 10,000 whatever the
    ///      filtered set's total, rounding down with the remainder to the top-ranked member.
    function test_weightsRenormalised() public {
        _nextEpoch();
        scores.setBlocked(ps[1], true);
        uint32[] memory w = new uint32[](3);
        (w[0], w[1], w[2]) = (20, 9970, 10);
        _publishAndSync(ps, w);
        (,,,,, uint256[] memory weights,,) = hook.routing(INTENT);
        assertEq(weights.length, 2);
        assertEq(weights[0], 6667); // 6666 + the remainder 1
        assertEq(weights[1], 3333);
    }

    /// @dev DC27-d: a snapshot waits for this epoch's publication, and a ranking published for an
    ///      earlier epoch is no ground for it.
    function test_syncNeedsThisEpochsPublication() public {
        _nextEpoch();
        address[] memory ranked = new address[](1);
        ranked[0] = address(this);
        ranker.publish(intentKey, _epoch() - 1, ranked, _equalWeights(1));
        vm.expectRevert(RouteSync.NotPublished.selector);
        hook.sync(INTENT);

        ranker.publish(intentKey, _epoch(), ranked, _equalWeights(1));
        hook.sync(INTENT);
        (uint64 epoch,,,,,,,) = hook.routing(INTENT);
        assertEq(epoch, _epoch());
    }

    function test_syncOncePerPublishedEpoch() public {
        vm.expectRevert(RouteHook.AlreadySynced.selector);
        hook.sync(INTENT);
        _nextEpoch();
        vm.expectRevert(RouteSync.NotPublished.selector);
        hook.sync(INTENT);
        // until then the last snapshot applies
        _buy(buyer);
    }

    // Gas and the DC14 burst

    /// @dev 16 members. Reports the swap's gas against a plain exact-output swap of the same
    ///      router on a hookless pool with liquidity, and deliver and release.
    function test_gas16Providers() public {
        address[] memory sixteen = _providers(16, "p16-");
        _nextEpoch();
        _publishAndSync(sixteen, _equalWeights(16));
        // warm the round-robin and the buyer's first-time storage
        _buy(buyer);

        bytes memory request = "quote 1 ETH for USDC";
        RouteHook.Order memory order = _order(buyer, request);
        bytes memory data = _hookData(order, request);
        uint256 routed = _measuredSwap(data);
        uint256 g;

        uint256 plain = _plainSwapGas();
        bytes32 id = hook.orderId(order);
        address provider = rec[id].provider;
        bytes32 r = keccak256("ok");
        bytes memory provSig = _receipt(provider, id, r);
        bytes memory buyerSig = _receipt(buyer, id, r);

        _coolAll();
        g = gasleft();
        hook.deliver(id, rec[id], r, provSig);
        uint256 deliverGas = g - gasleft();
        _coolAll();
        g = gasleft();
        hook.release(id, rec[id], r, buyerSig, provSig);
        uint256 releaseGas = g - gasleft();

        console.log("routed swap, 16 providers:", routed);
        console.log("plain exact-output swap:  ", plain);
        console.log("extra over plain swap:    ", routed > plain ? routed - plain : 0);
        console.log("deliver:", deliverGas);
        console.log("release, provider's first payout:", releaseGas);

        // the same provider's next order, with a balance it has not withdrawn yet
        bytes32 next;
        address again;
        while (again != provider) {
            (next, again) = _buy(buyer);
        }
        _deliver(next);
        buyerSig = _receipt(buyer, next, r);
        provSig = _receipt(provider, next, r);
        _coolAll();
        g = gasleft();
        hook.release(next, rec[next], r, buyerSig, provSig);
        console.log("release, provider already owed:", g - gasleft());
    }

    /// @dev The swap's gas by snapshot size: what the round-robin itself costs.
    function test_gasByMembers() public {
        address[] memory pool = _providers(16, "pm-");
        uint256[4] memory sizes = [uint256(1), 4, 8, 16];
        for (uint256 j; j < 4; ++j) {
            address[] memory members = new address[](sizes[j]);
            for (uint256 i; i < sizes[j]; ++i) {
                members[i] = pool[i];
            }
            _nextEpoch();
            _publishAndSync(members, _equalWeights(sizes[j]));
            _buy(buyer);
            bytes memory request = "quote 1 ETH for USDC";
            RouteHook.Order memory order = _order(buyer, request);
            bytes memory data = _hookData(order, request);
            console.log("members:", sizes[j], "swap gas:", _measuredSwap(data));
        }
    }

    /// @dev The router call alone, cold; the order's record is captured afterwards.
    function _measuredSwap(bytes memory data) internal returns (uint256 used) {
        SwapParams memory p = _swapParams();
        vm.recordLogs();
        _coolAll();
        vm.prank(buyer);
        uint256 g = gasleft();
        router.swap(key, p, PoolSwapTest.TestSettings(false, false), data);
        used = g - gasleft();
        _captureRecords();
    }

    /// @dev Every contract a routed order touches starts cold, as in its own transaction.
    function _coolAll() internal {
        vm.cool(address(hook));
        vm.cool(address(manager));
        vm.cool(address(router));
        vm.cool(address(usdc));
        vm.cool(Currency.unwrap(key.currency0));
        vm.cool(Currency.unwrap(key.currency1));
        vm.cool(address(providerBook));
    }

    function _plainSwapGas() internal returns (uint256) {
        TestUSDC token = new TestUSDC();
        token.mint(address(this), 1e30);
        usdc.mint(address(this), 1e30);
        (Currency c0, Currency c1) = address(token) < address(usdc)
            ? (Currency.wrap(address(token)), Currency.wrap(address(usdc)))
            : (Currency.wrap(address(usdc)), Currency.wrap(address(token)));
        PoolKey memory plainKey = PoolKey(c0, c1, 3000, 60, IHooks(address(0)));
        manager.initialize(plainKey, 2 ** 96);
        PoolModifyLiquidityTest lp = new PoolModifyLiquidityTest(manager);
        token.approve(address(lp), type(uint256).max);
        usdc.approve(address(lp), type(uint256).max);
        lp.modifyLiquidity(plainKey, ModifyLiquidityParams(-600, 600, 1e18, 0), "");
        token.approve(address(router), type(uint256).max);
        usdc.approve(address(router), type(uint256).max);
        // a first swap warms the pool, as the routed swap's was
        SwapParams memory p = SwapParams(true, 1000, TickMath.MIN_SQRT_PRICE + 1);
        router.swap(plainKey, p, PoolSwapTest.TestSettings(false, false), "");
        _coolAll();
        vm.cool(address(token));
        uint256 g = gasleft();
        router.swap(plainKey, p, PoolSwapTest.TestSettings(false, false), "");
        return g - gasleft();
    }

    /// @dev DC14 measured: after a member leaves mid-epoch, how many orders in a row the others
    ///      get, against the bound by the frozen credit.
    function test_burstAfterRemoval() public {
        uint256 worst;
        for (uint256 before_; before_ < 6; ++before_) {
            uint256 snap = vm.snapshotState();
            for (uint256 i; i < before_; ++i) {
                _buy(buyer);
            }
            (,,,,,, int256[] memory credits,) = hook.routing(INTENT);
            int256 frozen = credits[1];
            vm.prank(ps[1]);
            hook.optOut(INTENT);

            address last;
            uint256 run;
            uint256 longest;
            for (uint256 i; i < 12; ++i) {
                (, address p) = _buy(buyer);
                run = p == last ? run + 1 : 1;
                last = p;
                if (run > longest) longest = run;
            }
            console.log("orders before removal:", before_);
            console.log("  frozen credit:", vm.toString(frozen));
            console.log("  longest run to one provider after removal:", longest);
            if (longest > worst) worst = longest;
            vm.revertToState(snap);
        }
        // weights 1/3 each: two in a row at most (dev-2's DC4-b example)
        assertLe(worst, 2);
    }
}
