// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/console.sol";
import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IAddressSetter} from "@ensv2/resolver/interfaces/setters/IAddressSetter.sol";
import {IDataSetter} from "@ensv2/resolver/interfaces/setters/IDataSetter.sol";
import {Ensip28Verifier} from "../src/ensip28/Ensip28Verifier.sol";
import {OrganicRanker} from "../src/OrganicRanker.sol";
import {ProviderBook} from "../src/ProviderBook.sol";
import {ScoreBook} from "../src/ScoreBook.sol";
import {Ether8Routing} from "../script/Ether8Routing.sol";
import {Resolving} from "./base/Resolving.sol";

/// @dev Scores providers with five probers on a Sepolia fork and publishes organic titles.
contract RoutingTest is Resolving, Ether8Routing {
    string internal constant INTENT = "swap-eth-usd";
    string internal constant BEST = "best.swap-eth-usd";

    struct Measure {
        uint32 latency;
        uint16 availability;
        bool schemaOk;
    }

    Tree internal t;
    Routing internal r;
    address internal operator;

    address internal alpha;
    address internal beta;
    uint256 internal alphaKey;
    uint256 internal betaKey;
    address[5] internal probers;
    /// @dev Probers that report far from the truth, or that stay silent.
    mapping(address prober => bool) internal lies;
    mapping(address prober => bool) internal silent;

    /// @dev What an honest prober measures, per provider.
    mapping(address provider => Measure) internal truth;
    uint64 internal genesis;

    function setUp() public {
        if (!vm.envExists("SEPOLIA_RPC_URL")) vm.skip(true);
        vm.createSelectFork("sepolia");
        c = _config();
        c.salt = "ether8-m4-fork-test";
        operator = vm.envAddress("ROOT_NAME_OWNER");

        vm.startPrank(operator);
        t = _deployTree(c, operator);
        r = _deployRouting(c, operator);
        _addRoutedIntent(c, operator, INTENT);
        vm.stopPrank();
        genesis = r.scores.currentEpoch();

        (alpha, alphaKey) = _provider("m4-alpha");
        (beta, betaKey) = _provider("m4-beta");
        truth[alpha] = Measure(100, 10_000, true);
        truth[beta] = Measure(300, 9000, true);

        for (uint256 i; i < probers.length; ++i) {
            probers[i] = makeAddr(string.concat("ether8-m4-prober-", vm.toString(i)));
            _register(probers[i]);
        }

        // Members are drawn from three epochs after joining.
        _close(genesis);
        _close(genesis + 1);
        _close(genesis + 2);
    }

    // Exit tests

    function test_exit1_dishonestProberIsSlashed() public {
        uint64 epoch = genesis + 3;
        address liar = probers[4];
        uint256 bond = r.scores.bondOf(liar);

        vm.recordLogs();
        _round(epoch, liar);
        assertEq(_slashes(vm.getRecordedLogs(), epoch, liar), 2); // once per provider

        assertEq(r.scores.bondOf(liar), bond - 0.004 ether);
        assertEq(r.scores.rewardPool(), 0.004 ether);
        for (uint256 i; i < 4; ++i) {
            assertEq(r.scores.bondOf(probers[i]), bond);
        }
        // and the median ignored it
        (uint16 score, bool known) = r.scores.scoreOf(alpha, epoch);
        assertTrue(known);
        assertEq(score, uint256(10_000) * 2000 / 2100);
    }

    function test_exit2_organicTitleIsAwardedFromScoresAndResolves() public {
        _round(genesis + 3, probers[4]);
        _publish(genesis + 4);

        // weights follow score^2: floor shares, the remainder to the highest
        uint256 a = uint256(10_000) * 2000 / 2100;
        uint256 b = uint256(9000) * 2000 / 2300;
        uint256 second_ = 10_000 * b * b / (a * a + b * b);
        _assertWeights(BEST, alpha, 10_000 - second_, beta, second_);

        assertEq(_text(BEST, "status"), "live");
        assertEq(_text(BEST, "ranking"), "organic");
        assertEq(_text(BEST, "rankingRule"), "organic-v1");
        assertEq(_text(BEST, "claimed"), "true");
        assertEq(_text(BEST, "epoch"), vm.toString(genesis + 4));
        assertEq(_addr(BEST), alpha);
        assertEq(_addr(INTENT), alpha);
        // title to the end of this epoch, answer to the end of the next
        assertEq(abi.decode(_data(BEST, "validUntil"), (uint64)), (genesis + 6) * c.epochSeconds);
        assertEq(_title("best").expiry, (genesis + 5) * c.epochSeconds);
        assertEq(_title("second").expiry, (genesis + 5) * c.epochSeconds);

        assertEq(_data("cheapest.swap-eth-usd", "weights"), _data(BEST, "weights"));
        assertEq(_text("cheapest.swap-eth-usd", "rankingRule"), "organic-v1;uniform-price");
        assertEq(_text("cheapest.swap-eth-usd", "canonical"), "cheapest.swap-eth-usd.ether8.eth");

        assertEq(_addr("second.swap-eth-usd"), beta);
        (address[] memory second, uint32[] memory all) = _weights("second.swap-eth-usd");
        assertEq(second.length, 1);
        assertEq(second[0], beta);
        assertEq(all[0], 10_000);
    }

    function test_exit3_belowFloorGetsNoOrganicWeight() public {
        truth[beta] = Measure(300, 3000, true); // scores 2608, floor 5000
        _round(genesis + 3, address(0));
        _publish(genesis + 4);

        (address[] memory providers, uint32[] memory weights) = _weights(BEST);
        assertEq(providers.length, 1);
        assertEq(providers[0], alpha);
        assertEq(weights[0], 10_000);
        assertEq(_text("second.swap-eth-usd", "status"), "unresolved");
        assertEq(_addr("second.swap-eth-usd"), address(0));
    }

    function test_exit4_noQualifierIsUnresolvedWithoutTitle() public {
        _round(genesis + 3, address(0));
        _publish(genesis + 4);
        assertEq(_addr(BEST), alpha);

        truth[alpha] = Measure(100, 0, false);
        truth[beta] = Measure(300, 0, false);
        _round(genesis + 4, address(0));
        _publish(genesis + 5);

        string[3] memory names = [BEST, "cheapest.swap-eth-usd", "second.swap-eth-usd"];
        for (uint256 i; i < names.length; ++i) {
            assertEq(_text(names[i], "status"), "unresolved");
            assertEq(_data(names[i], "weights"), "");
            assertEq(_addr(names[i]), address(0));
        }
        assertEq(uint8(_title("best").status), uint8(IPermissionedRegistry.Status.AVAILABLE));
    }

    // Ranking

    function test_titleIsAwardedAgainEveryEpoch() public {
        _round(genesis + 3, address(0));
        _publish(genesis + 4);

        truth[alpha] = Measure(300, 9000, true);
        truth[beta] = Measure(100, 10_000, true);
        _round(genesis + 4, address(0));
        // between the two publications the previous answer is still valid
        _goTo(genesis + 5, 1);
        assertGt(abi.decode(_data(BEST, "validUntil"), (uint64)), block.timestamp);
        r.ranker.close(INTENT);
        assertEq(_addr(BEST), beta);
        assertEq(_addr(INTENT), beta);
    }

    function test_publishOncePerEpochAndOnlyAfterTheClose() public {
        _round(genesis + 3, address(0));
        _publish(genesis + 4);

        vm.expectRevert(OrganicRanker.AlreadyPublished.selector);
        r.ranker.close(INTENT);

        _goTo(genesis + 5, 1);
        vm.expectRevert(OrganicRanker.ScoresNotReady.selector);
        r.ranker.close(INTENT);
    }

    function test_onlyTheRankerAwards() public {
        assertEq(t.awarder.owner(), address(r.ranker));
        address[] memory one = new address[](1);
        uint32[] memory all = new uint32[](1);
        (one[0], all[0]) = (operator, 10_000);

        vm.startPrank(operator);
        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.awarder.award(INTENT, "best", one, all, "x", true);
        vm.expectPartialRevert(Ownable.OwnableUnauthorizedAccount.selector);
        t.awarder.clear(INTENT, "best");
        vm.stopPrank();
    }

    function test_equalScoresSplitWithTheRemainderToTheEarlierMember() public {
        (address gamma,) = _provider("m4-gamma");
        truth[beta] = truth[alpha];
        truth[gamma] = truth[alpha];
        uint64 first = _closeThroughJoin();
        _round(first, address(0));

        (address[] memory providers, uint32[] memory weights) = r.ranker.rank(INTENT, first);
        assertEq(providers.length, 3);
        assertEq(providers[0], alpha);
        assertEq(providers[1], beta);
        assertEq(providers[2], gamma);
        assertEq(weights[0], 3334);
        assertEq(weights[1], 3333);
        assertEq(weights[2], 3333);
    }

    function test_sharedAccountCountsAsOneProvider() public {
        // gamma lists alpha's account next to its own, with alpha's consent
        (address gamma, uint256 gammaKey) = _spawnUnclaimed("m4-gamma");
        _listAccounts("m4-gamma", gamma, gammaKey, alpha, alphaKey);
        vm.startPrank(gamma);
        r.providers.claim{value: PROVIDER_BOND}("m4-gamma");
        r.providers.join(INTENT);
        vm.stopPrank();
        assertEq(r.providers.clusterOf(gamma), r.providers.clusterOf(alpha));
        assertTrue(r.providers.clusterOf(beta) != r.providers.clusterOf(alpha));

        truth[gamma] = truth[alpha];
        uint64 first = _closeThroughJoin();
        _round(first, address(0));

        (address[] memory providers,) = r.ranker.rank(INTENT, first);
        assertEq(providers.length, 2);
        assertEq(providers[0], alpha);
        assertEq(providers[1], beta);
    }

    function test_proberInAProvidersClusterIsNotDrawnForIt() public {
        (address insider, uint256 key) = makeAddrAndKey("ether8-m4-insider");
        _register(insider);
        (address delta, uint256 deltaKey) = _spawnUnclaimed("m4-delta");
        _listAccounts("m4-delta", delta, deltaKey, insider, key);
        vm.prank(delta);
        r.providers.claim{value: PROVIDER_BOND}("m4-delta");

        // six probers, five picked per provider; the insider is dropped from its own cluster's
        // draw and nobody takes its place
        uint64 first = _closeThroughJoin();
        assertFalse(_drawn(first, insider, delta));
        uint256 drawn;
        for (uint256 i; i < probers.length; ++i) {
            if (_drawn(first, probers[i], delta)) ++drawn;
        }
        assertGe(drawn, 4);
    }

    function test_unclaimedListingRanksAndIsFlagged() public {
        address seeded = makeAddr("ether8-m4-seeded");
        vm.prank(operator);
        r.providers.list(seeded, INTENT);
        truth[seeded] = truth[alpha];

        uint64 first = _closeThroughJoin();
        _round(first, address(0));
        _publish(first + 1);

        assertEq(_text(BEST, "claimed"), "false");
        (address[] memory providers,) = _weights(BEST);
        assertEq(providers.length, 3);
        vm.prank(seeded);
        vm.expectPartialRevert(ProviderBook.NotClaimed.selector);
        r.providers.join(INTENT);
    }

    // Providers

    function test_claimNeedsTheNameConsentAndBond() public {
        vm.prank(beta);
        vm.expectRevert(ProviderBook.NotNameOwner.selector);
        r.providers.claim{value: PROVIDER_BOND}("m4-alpha");

        (address gamma, uint256 gammaKey) = _spawnUnclaimed("m4-gamma");
        vm.startPrank(gamma);
        vm.expectRevert(ProviderBook.BondTooLow.selector);
        r.providers.claim{value: PROVIDER_BOND - 1}("m4-gamma");
        // nothing listed yet
        vm.expectPartialRevert(ProviderBook.PayeeNotListed.selector);
        r.providers.claim{value: PROVIDER_BOND}("m4-gamma");
        vm.stopPrank();

        // an account that did not consent: alpha's key signs for beta's address
        _listAccounts("m4-gamma", gamma, gammaKey, beta, alphaKey);
        vm.prank(gamma);
        vm.expectPartialRevert(ProviderBook.NoConsent.selector);
        r.providers.claim{value: PROVIDER_BOND}("m4-gamma");
    }

    function test_delistLeavesAtOnceAndUnbondsLater() public {
        uint256 balance = beta.balance;
        vm.prank(beta);
        r.providers.delist();

        assertEq(r.providers.membersOf(INTENT).length, 1);
        assertEq(r.providers.providers().length, 1);
        assertEq(beta.balance, balance);

        uint64 epoch = r.scores.currentEpoch();
        _goTo(epoch + 2, 299);
        vm.prank(beta);
        vm.expectRevert(ProviderBook.StillBonded.selector);
        r.providers.withdrawBond();
        _goTo(epoch + 3, 0);
        vm.prank(beta);
        r.providers.withdrawBond();
        assertEq(beta.balance, balance + PROVIDER_BOND);

        // the operator cannot list a provider that opted out
        vm.prank(operator);
        vm.expectPartialRevert(ProviderBook.OptedOut.selector);
        r.providers.list(beta, INTENT);

        // claiming again does not restore the opt-in
        vm.prank(beta);
        r.providers.claim{value: PROVIDER_BOND}("m4-beta");
        // bonded again, so no longer withdrawable
        vm.prank(beta);
        vm.expectRevert(ProviderBook.StillBonded.selector);
        r.providers.withdrawBond();
        assertFalse(r.providers.isMember(beta, INTENT));
        assertEq(r.providers.providers().length, 2);
    }

    function test_theOperatorCannotOptAClaimedProviderIn() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(ProviderBook.AlreadyClaimed.selector, alpha));
        r.providers.list(alpha, "another-intent");

        // an intent a provider was only listed in does not survive its claim
        (address gamma, uint256 gammaKey) = _spawnUnclaimed("m4-gamma");
        vm.prank(operator);
        r.providers.list(gamma, "another-intent");
        vm.startPrank(gamma);
        _claimProvider(c, operator, "m4-gamma", gammaKey, INTENT);
        vm.stopPrank();
        assertFalse(r.providers.isMember(gamma, "another-intent"));
        assertTrue(r.providers.isMember(gamma, INTENT));
    }

    function test_unlistRemovesOnlyAnUnclaimedListing() public {
        address seeded = makeAddr("ether8-m4-seeded");
        vm.startPrank(operator);
        r.providers.list(seeded, INTENT);
        r.providers.unlist(seeded);
        vm.expectRevert(abi.encodeWithSelector(ProviderBook.NotActive.selector, alpha));
        r.providers.unlist(alpha);
        vm.stopPrank();
        assertFalse(r.providers.isMember(seeded, INTENT));
        assertEq(r.providers.providers().length, 2);
    }

    function test_eligibleNeedsAClaimAnOptInAndTheFloor() public {
        address seeded = makeAddr("ether8-m4-seeded");
        vm.prank(operator);
        r.providers.list(seeded, INTENT);
        truth[seeded] = truth[alpha];
        truth[beta] = Measure(300, 3000, true);
        uint64 first = _closeThroughJoin();
        _round(first, address(0));

        assertTrue(r.scores.eligible(alpha, INTENT, first));
        assertFalse(r.scores.eligible(alpha, "another-intent", first));
        assertFalse(r.scores.eligible(beta, INTENT, first)); // below the floor
        assertFalse(r.scores.eligible(seeded, INTENT, first)); // unclaimed
        assertFalse(r.scores.eligible(alpha, INTENT, first + 1)); // no scores yet
    }

    // Probers

    function test_commitAndRevealRules() public {
        uint64 epoch = genesis + 3;
        Measure memory m = truth[alpha];
        bytes32 salt = bytes32(uint256(1));
        bytes32 commitment = _commitment(probers[0], epoch, alpha, m, salt);

        _goTo(epoch, 0);
        vm.prank(makeAddr("ether8-m4-stranger"));
        vm.expectRevert(ScoreBook.NotAssigned.selector);
        r.scores.commit(epoch, alpha, commitment);

        vm.prank(probers[0]);
        r.scores.commit(epoch, alpha, commitment);
        // a copy of another prober's commitment cannot be revealed by the copier
        vm.prank(probers[1]);
        r.scores.commit(epoch, alpha, commitment);

        vm.prank(probers[0]);
        vm.expectRevert(ScoreBook.OutsideWindow.selector);
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);

        _goTo(epoch, 216);
        vm.prank(probers[0]);
        vm.expectRevert(ScoreBook.OutsideWindow.selector);
        r.scores.commit(epoch, alpha, commitment);

        vm.prank(probers[1]);
        vm.expectRevert(ScoreBook.CommitmentMismatch.selector);
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);

        vm.startPrank(probers[0]);
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);
        vm.expectRevert(ScoreBook.AlreadyRevealed.selector);
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);
        vm.stopPrank();

        // one reveal is too few to score; the prober that did not reveal is slashed
        uint256 bond = r.scores.bondOf(probers[1]);
        vm.roll(block.number + 3); // past the target block of the reveal
        _close(epoch);
        (, bool known) = r.scores.scoreOf(alpha, epoch);
        assertFalse(known);
        assertEq(r.scores.bondOf(probers[1]), bond - 0.002 ether);
        assertEq(r.scores.bondOf(probers[0]), bond);
    }

    function test_exitedProberWithdrawsAfterItsLastDraw() public {
        vm.startPrank(probers[0]);
        r.scores.exitProber();
        uint64 left = r.scores.currentEpoch();
        vm.expectRevert(ScoreBook.StillAssignable.selector);
        r.scores.withdrawBond();
        vm.stopPrank();

        // drawn for epochs up to left + 2, then locked for two more
        for (uint64 e = r.scores.lastClosed() + 1; e <= left + 3; ++e) {
            _close(e);
        }
        vm.prank(probers[0]);
        vm.expectRevert(ScoreBook.StillAssignable.selector);
        r.scores.withdrawBond();
        _close(left + 4);
        uint256 balance = probers[0].balance;
        vm.prank(probers[0]);
        r.scores.withdrawBond();
        assertEq(probers[0].balance, balance + 0.01 ether);
    }

    function test_aWithdrawnProbersSlotIsReused() public {
        for (uint256 i = probers.length; i < r.scores.MAX_PROBERS(); ++i) {
            _register(makeAddr(string.concat("ether8-m4-filler-", vm.toString(i))));
        }
        address late = makeAddr("ether8-m4-late");
        vm.deal(late, 1 ether);
        vm.prank(late);
        vm.expectRevert(ScoreBook.Full.selector);
        r.scores.registerProber{value: 0.01 ether}();

        vm.prank(probers[2]);
        r.scores.exitProber();
        uint64 left = r.scores.currentEpoch();
        for (uint64 e = r.scores.lastClosed() + 1; e <= left + 4; ++e) {
            _close(e);
        }
        vm.prank(probers[2]);
        r.scores.withdrawBond();

        _register(late);
        (address account,,,) = r.scores.probers(2);
        assertEq(account, late);
    }

    // What a prober or a provider can no longer do

    function test_twoLiarsOfFiveAreOutvoted() public {
        lies[probers[3]] = true;
        lies[probers[4]] = true;
        _round(genesis + 3, address(0));

        (uint16 score, bool known) = r.scores.scoreOf(alpha, genesis + 3);
        assertTrue(known);
        assertEq(score, uint256(10_000) * 2000 / 2100);
        for (uint256 i; i < 5; ++i) {
            assertEq(r.scores.bondOf(probers[i]), i < 3 ? 0.01 ether : 0.006 ether);
        }
    }

    /// @dev Two reports of "dead" against two healthy ones: no score, and nobody is slashed.
    function test_noMajorityMeansNoScoreAndNoSlash() public {
        silent[probers[0]] = true;
        lies[probers[3]] = true;
        lies[probers[4]] = true;
        _round(genesis + 3, address(0));

        (, bool known) = r.scores.scoreOf(alpha, genesis + 3);
        assertFalse(known);
        assertEq(r.scores.rewardPool(), 0);
        for (uint256 i; i < 5; ++i) {
            assertEq(r.scores.bondOf(probers[i]), 0.01 ether);
        }
    }

    /// @dev The seed of `epoch` is public during `epoch`; leaving then does not change its draw.
    function test_leavingDoesNotChangeADrawWhoseSeedIsKnown() public {
        uint64 epoch = genesis + 3;
        _goTo(epoch, 250);
        vm.prank(probers[0]);
        r.scores.exitProber();
        vm.prank(probers[0]);
        vm.expectRevert(ScoreBook.Leaving.selector);
        r.scores.exitProber();

        _close(epoch); // draws epoch + 2
        assertTrue(_drawn(epoch + 2, probers[0], alpha));
        _close(epoch + 1); // draws epoch + 3
        assertFalse(_drawn(epoch + 3, probers[0], alpha));
    }

    /// @dev A prober slashed below the minimum leaves on the same schedule, and cannot top up.
    function test_slashedBelowTheMinimumLeaves() public {
        uint64 epoch = genesis + 3;
        _round(epoch, probers[4]);
        assertTrue(_drawn(epoch + 2, probers[4], alpha));

        vm.prank(probers[4]);
        vm.expectRevert(ScoreBook.Leaving.selector);
        r.scores.registerProber{value: 0.01 ether}();

        _close(epoch + 1);
        assertFalse(_drawn(epoch + 3, probers[4], alpha));
    }

    function test_delistingBeforeTheCloseDoesNotSpareTheProbers() public {
        uint64 epoch = genesis + 3;
        _commitAndReveal(epoch, probers[4]);
        vm.prank(beta);
        r.providers.delist();
        uint256 bond = r.scores.bondOf(probers[4]);

        _finish(epoch);
        assertEq(r.scores.bondOf(probers[4]), bond - 0.004 ether);
        (, bool known) = r.scores.scoreOf(beta, epoch);
        assertTrue(known);
    }

    function test_paymentAddressMustBeTheClaimant() public {
        (address gamma, uint256 gammaKey) = _spawnUnclaimed("m4-gamma");
        (address other, uint256 otherKey) = makeAddrAndKey("ether8-m4-payee");
        _listAccounts("m4-gamma", gamma, gammaKey, other, otherKey);
        bytes memory name = _dns(c, _providerName("m4-gamma"));
        address resolver = address(_providerResolver(c, operator, "m4-gamma"));
        vm.prank(gamma);
        IAddressSetter(resolver).setAddress(name, COIN_TYPE_ETH, abi.encodePacked(other));

        vm.prank(gamma);
        vm.expectRevert(abi.encodeWithSelector(ProviderBook.PayeeNotClaimant.selector, other));
        r.providers.claim{value: PROVIDER_BOND}("m4-gamma");
    }

    function test_parametersThatWouldBreakScoringAreRefused() public {
        ScoreBook.Params memory params = _scoreParams(c);
        params.probersPerProvider = 4;
        vm.expectRevert(ScoreBook.InvalidParams.selector);
        new ScoreBook(r.providers, params, bytes32(0));

        params = _scoreParams(c);
        params.latencyRef = 0;
        vm.expectRevert(ScoreBook.InvalidParams.selector);
        new ScoreBook(r.providers, params, bytes32(0));
    }

    // Close and seed

    function test_closeRunsInOrderAfterTheRevealWindow() public {
        uint64 epoch = genesis + 3;
        _goTo(epoch, 287);
        vm.expectRevert(ScoreBook.TooEarly.selector);
        r.scores.close(epoch);
        vm.expectRevert(abi.encodeWithSelector(ScoreBook.NotNext.selector, epoch));
        r.scores.close(epoch + 1);

        vm.expectRevert(ScoreBook.NotReady.selector);
        r.scores.assignedTo(epoch + 2, probers[0]);
        assertEq(r.scores.assignedTo(epoch + 1, probers[0]).length, 2);
    }

    /// @dev No reveal means no target block: the seed is the fallback, at once.
    function test_emptyEpochTakesTheDegradedSeed() public {
        uint64 epoch = genesis + 3;
        bytes32 previous = r.scores.seedOf(epoch - 1);
        _goTo(epoch, 290);
        vm.expectEmit(address(r.scores));
        emit ScoreBook.SeedDegraded(epoch);
        r.scores.close(epoch);
        assertEq(r.scores.seedOf(epoch), keccak256(abi.encode(previous, epoch)));
    }

    function test_seedUsesRevealedSaltsAndTheTargetBlock() public {
        uint64 epoch = genesis + 3;
        _goTo(epoch, 0);
        bytes32 salt = bytes32(uint256(7));
        Measure memory m = truth[alpha];
        vm.prank(probers[0]);
        r.scores.commit(epoch, alpha, _commitment(probers[0], epoch, alpha, m, salt));
        _goTo(epoch, 216);
        uint256 target = block.number + 2;
        vm.prank(probers[0]);
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);

        vm.warp(epoch * c.epochSeconds + 290);
        vm.roll(target); // not yet mined
        vm.expectRevert(ScoreBook.TooEarly.selector);
        r.scores.close(epoch);

        vm.roll(target + 1);
        bytes32 hash = keccak256("target block");
        vm.setBlockhash(target, hash);
        r.scores.close(epoch);
        bytes16 share = bytes16(keccak256(abi.encode(probers[0], alpha, salt)));
        assertEq(r.scores.seedOf(epoch), keccak256(abi.encode(share, hash)));
    }

    /// @dev Far behind, the epochs that nobody was drawn for are skipped.
    function test_catchingUpSkipsTheEpochsNobodyWasDrawnFor() public {
        uint64 epoch = genesis + 3;
        uint64 now_ = epoch + 100;
        _goTo(now_, 10);
        // drawn before the closes fell behind: these two are still judged one by one
        r.scores.close(epoch);
        assertEq(r.scores.lastClosed(), epoch);
        vm.expectEmit(address(r.scores));
        emit ScoreBook.Skipped(epoch + 2, now_ - 3);
        r.scores.close(epoch + 1);
        assertEq(r.scores.lastClosed(), now_ - 3);
        vm.expectRevert(abi.encodeWithSelector(ScoreBook.NotNext.selector, now_ - 2));
        r.scores.close(epoch + 2);
        vm.expectRevert(ScoreBook.NotReady.selector);
        r.scores.seedOf(now_ - 4);

        r.scores.close(now_ - 2);
        r.scores.close(now_ - 1);
        assertEq(r.scores.assignedTo(now_, probers[0]).length, 2);
        assertEq(r.scores.assignedTo(now_ + 1, probers[0]).length, 2);
    }

    /// @dev A few epochs behind, every draw can still hold something: none is skipped.
    function test_aShortDelaySkipsNothing() public {
        uint64 epoch = genesis + 3;
        _goTo(epoch + 3, 10);
        for (uint64 e = epoch; e < epoch + 3; ++e) {
            r.scores.close(e);
            assertEq(r.scores.lastClosed(), e);
        }
        assertEq(r.scores.assignedTo(epoch + 3, probers[0]).length, 2);
    }

    // Absent probers

    function test_aProberThatDoesNotCommitIsBenched() public {
        uint64 epoch = genesis + 3;
        silent[probers[1]] = true;
        uint256 bond = r.scores.bondOf(probers[1]);
        _commitAndReveal(epoch, address(0));
        vm.expectEmit(address(r.scores));
        emit ScoreBook.Benched(epoch, alpha, probers[1], epoch + 8);
        _finish(epoch);
        assertEq(r.scores.bondOf(probers[1]), bond);
        (,,, uint32 benched) = r.scores.probers(1);
        assertEq(benched, epoch + 8);

        // the draw for epoch + 1 was already made; from epoch + 2 it is left out, for six epochs
        silent[probers[1]] = false;
        assertTrue(_drawn(epoch + 1, probers[1], alpha));
        for (uint64 e = epoch + 1; e < epoch + 7; ++e) {
            assertFalse(_drawn(e + 1, probers[1], alpha));
            _close(e);
        }
        assertTrue(_drawn(epoch + 8, probers[1], alpha));
    }

    /// @dev When most of a draw stays away, the provider may be unmeasurable: nobody is benched.
    function test_nobodyIsBenchedWhenMostOfTheDrawIsAbsent() public {
        for (uint256 i; i < 3; ++i) {
            silent[probers[i]] = true;
        }
        _round(genesis + 3, address(0));
        for (uint256 i; i < probers.length; ++i) {
            (,,, uint32 benched) = r.scores.probers(i);
            assertEq(benched, 0);
        }
    }

    // Gas

    /// @dev Each call is its own transaction, priced as forge prices it: Sepolia currently charges
    ///      new storage more. The first epoch fills empty slots; later ones reuse them.
    /// forge-config: default.isolate = true
    function test_commitAndRevealGas() public {
        uint64 epoch = genesis + 3;
        (uint256 commitFirst, uint256 revealFirst) = _gasOfRound(epoch);
        // five epochs on, the ring is on the same slots again
        for (uint64 e = epoch + 1; e < epoch + 4; ++e) {
            _close(e);
        }
        (uint256 commitLater, uint256 revealLater) = _gasOfRound(epoch + 4);

        console.log("commit gas, new slots / reused", commitFirst, commitLater);
        console.log("reveal gas, new slots / reused", revealFirst, revealLater);
        assertLt(commitFirst, 60_000);
        assertLt(commitLater, 60_000);
        assertLt(revealLater, 80_000);
        assertLt(revealFirst, 100_000);
    }

    /// @dev The first commit and reveal of an epoch, which is the dearest reveal.
    function _gasOfRound(uint64 epoch) internal returns (uint256 commitGas, uint256 revealGas) {
        Measure memory m = truth[alpha];
        bytes32 salt = bytes32(uint256(epoch));
        _goTo(epoch, 10);
        bytes32 commitment = _commitment(probers[0], epoch, alpha, m, salt);
        vm.prank(probers[0]);
        uint256 before = gasleft();
        r.scores.commit(epoch, alpha, commitment);
        commitGas = before - gasleft();

        _goTo(epoch, 216);
        uint256 target = block.number + 2;
        vm.prank(probers[0]);
        before = gasleft();
        r.scores.reveal(epoch, alpha, m.latency, m.availability, m.schemaOk, salt);
        revealGas = before - gasleft();

        vm.warp(epoch * c.epochSeconds + 290);
        vm.roll(target + 1);
        r.scores.close(epoch);
    }

    // Helpers

    function _slashes(Vm.Log[] memory logs, uint64 epoch, address prober) internal view returns (uint256 count) {
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(r.scores) && logs[i].topics[0] == ScoreBook.Slashed.selector
                    && logs[i].topics[1] == bytes32(uint256(epoch))
                    && logs[i].topics[3] == bytes32(uint256(uint160(prober)))
            ) ++count;
        }
    }

    function _goTo(uint64 epoch, uint256 offset) internal {
        vm.warp(epoch * c.epochSeconds + offset);
        vm.roll(block.number + 1);
    }

    function _close(uint64 epoch) internal {
        _goTo(epoch, 290);
        r.scores.close(epoch);
    }

    function _publish(uint64 epoch) internal {
        _goTo(epoch, 5);
        r.ranker.close(INTENT);
    }

    /// @dev Close empty epochs until members who joined in the genesis epoch or just now are drawn.
    ///      Returns the first epoch they are assigned in, ready to be played.
    function _closeThroughJoin() internal returns (uint64 first) {
        first = r.scores.currentEpoch() + 3;
        for (uint64 e = r.scores.lastClosed() + 1; e < first; ++e) {
            _close(e);
        }
    }

    function _commitment(address prober, uint64 epoch, address provider, Measure memory m, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(prober, epoch, provider, m.latency, m.availability, m.schemaOk, salt));
    }

    /// @dev Every drawn prober commits and reveals, `liar` and those in `lies` with far-off
    ///      reports; then the close.
    function _round(uint64 epoch, address liar) internal {
        _commitAndReveal(epoch, liar);
        _finish(epoch);
    }

    function _commitAndReveal(uint64 epoch, address liar) internal {
        _goTo(epoch, 10);
        for (uint256 i; i < probers.length; ++i) {
            address[] memory assigned = r.scores.assignedTo(epoch, probers[i]);
            for (uint256 k; k < assigned.length && !silent[probers[i]]; ++k) {
                Measure memory m = _measured(probers[i], assigned[k], liar);
                vm.prank(probers[i]);
                r.scores.commit(epoch, assigned[k], _commitment(probers[i], epoch, assigned[k], m, bytes32(i)));
            }
        }
        _goTo(epoch, 216);
        for (uint256 i; i < probers.length; ++i) {
            address[] memory assigned = r.scores.assignedTo(epoch, probers[i]);
            for (uint256 k; k < assigned.length && !silent[probers[i]]; ++k) {
                Measure memory m = _measured(probers[i], assigned[k], liar);
                vm.prank(probers[i]);
                r.scores.reveal(epoch, assigned[k], m.latency, m.availability, m.schemaOk, bytes32(i));
            }
        }
    }

    /// @dev Mine past the target block of the first reveal and close.
    function _finish(uint64 epoch) internal {
        uint256 target = block.number + 2;
        vm.warp(epoch * c.epochSeconds + 290);
        vm.roll(target + 1);
        vm.setBlockhash(target, keccak256(abi.encode(epoch)));
        r.scores.close(epoch);
    }

    function _measured(address prober, address provider, address liar) internal view returns (Measure memory m) {
        m = truth[provider];
        if (prober == liar || lies[prober]) {
            m = Measure(m.latency * 10 + 1000, m.availability >= 5000 ? 0 : 10_000, !m.schemaOk);
        }
    }

    function _drawn(uint64 epoch, address prober, address provider) internal view returns (bool) {
        address[] memory assigned = r.scores.assignedTo(epoch, prober);
        for (uint256 i; i < assigned.length; ++i) {
            if (assigned[i] == provider) return true;
        }
        return false;
    }

    function _register(address prober) internal {
        vm.deal(prober, 1 ether);
        vm.prank(prober);
        r.scores.registerProber{value: 0.01 ether}();
    }

    /// @dev A provider with its name and payment address, not yet claimed.
    function _spawnUnclaimed(string memory label) internal returns (address provider, uint256 key) {
        (provider, key) = makeAddrAndKey(string.concat("ether8-", label));
        vm.deal(provider, 1 ether);
        vm.startPrank(operator);
        _spawnProvider(c, operator, label, provider);
        vm.stopPrank();

        bytes memory name = _dns(c, _providerName(label));
        address resolver = address(_providerResolver(c, operator, label));
        vm.prank(provider);
        IAddressSetter(resolver).setAddress(name, COIN_TYPE_ETH, abi.encodePacked(provider));
    }

    function _provider(string memory label) internal returns (address provider, uint256 key) {
        (provider, key) = _spawnUnclaimed(label);
        vm.startPrank(provider);
        _claimProvider(c, operator, label, key, INTENT);
        vm.stopPrank();
    }

    /// @dev Lists the provider and `other` as its accounts, `other`'s consent signed by `otherKey`.
    function _listAccounts(string memory label, address provider, uint256 key, address other, uint256 otherKey)
        internal
    {
        bytes32 node = _node(c, _providerName(label));
        bytes memory own = _proof(key, node, provider);
        bytes memory others = _proof(otherKey, node, other);
        string memory list = string.concat("accounts[", Strings.toString(block.chainid), "]");

        _setData(label, provider, list, abi.encode(provider, other));
        _setData(label, provider, string.concat(list, "[", Strings.toHexString(provider), "]"), own);
        _setData(label, provider, string.concat(list, "[", Strings.toHexString(other), "]"), others);
    }

    function _proof(uint256 key, bytes32 node, address account) internal view returns (bytes memory) {
        uint256 expiresAt = block.timestamp + 30 days;
        (uint8 v, bytes32 rs, bytes32 s) =
            vm.sign(key, Ensip28Verifier.consentHash(block.chainid, node, block.chainid, account, expiresAt));
        return abi.encode(expiresAt, abi.encodePacked(rs, s, v));
    }

    function _setData(string memory label, address as_, string memory key, bytes memory value) internal {
        bytes memory name = _dns(c, _providerName(label));
        address resolver = address(_providerResolver(c, operator, label));
        vm.prank(as_);
        IDataSetter(resolver).setData(name, key, value);
    }

    function _title(string memory qualifier) internal view returns (IPermissionedRegistry.State memory) {
        return IPermissionedRegistry(address(t.rootRegistry.getSubregistry(INTENT))).getState(_labelId(qualifier));
    }

    function _weights(string memory name) internal view returns (address[] memory, uint32[] memory) {
        return abi.decode(_data(name, "weights"), (address[], uint32[]));
    }

    function _assertWeights(
        string memory name,
        address first,
        uint256 firstWeight,
        address second,
        uint256 secondWeight
    ) internal view {
        (address[] memory providers, uint32[] memory weights) = _weights(name);
        assertEq(providers.length, 2);
        assertEq(providers[0], first);
        assertEq(providers[1], second);
        assertEq(weights[0], firstWeight);
        assertEq(weights[1], secondWeight);
        assertEq(weights[0] + weights[1], 10_000);
    }
}
