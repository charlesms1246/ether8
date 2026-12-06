// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Vm} from "forge-std/Vm.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IAddressSetter} from "@ensv2/resolver/interfaces/setters/IAddressSetter.sol";
import {IDataSetter} from "@ensv2/resolver/interfaces/setters/IDataSetter.sol";
import {Ensip28Verifier} from "../../src/ensip28/Ensip28Verifier.sol";
import {ScoreBook} from "../../src/ScoreBook.sol";
import {Ether8Routing} from "../../script/Ether8Routing.sol";
import {Resolving} from "./Resolving.sol";

/// @dev Two claimed providers of one intent and five probers on a Sepolia fork, ready to be scored.
abstract contract Scoring is Resolving, Ether8Routing {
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

    function setUp() public virtual {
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
        _claimProvider(c, operator, label, key, 0, INTENT);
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
