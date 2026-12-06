// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IDataSetter} from "@ensv2/resolver/interfaces/setters/IDataSetter.sol";
import {Ensip28Verifier} from "../src/ensip28/Ensip28Verifier.sol";
import {OrganicRanker} from "../src/OrganicRanker.sol";
import {ProviderBook} from "../src/ProviderBook.sol";
import {ScoreBook} from "../src/ScoreBook.sol";
import {Ether8Tree} from "./Ether8Tree.sol";

/// @notice Adds scoring and organic routing on top of the name tree. After `_deployRouting` the
///         ranker owns the title awarder, so only scores can award a title.
abstract contract Ether8Routing is Ether8Tree {
    string internal constant RULE_VERSION = "organic-v1";
    uint256 internal constant SHARPNESS = 2;
    uint256 internal constant PROVIDER_BOND = 0.005 ether;

    struct Routing {
        ProviderBook providers;
        ScoreBook scores;
        OrganicRanker ranker;
    }

    function _scoreParams(Config memory c) internal pure returns (ScoreBook.Params memory) {
        return ScoreBook.Params({
            epochSeconds: uint32(c.epochSeconds),
            commitWindow: 216,
            revealEnd: 288,
            probersPerProvider: 5,
            minReveals: 3,
            floor: 5000,
            latencyRef: 2000,
            latencyTolerance: 750,
            availabilityTolerance: 4000,
            minBond: 0.01 ether,
            slashAmount: 0.002 ether
        });
    }

    function _routing(Config memory c, address operator) internal view returns (Routing memory r) {
        r.providers = ProviderBook(_create2Address(c, _providerBookCode(c, operator)));
        r.scores = ScoreBook(_create2Address(c, _scoreBookCode(c, r.providers)));
        r.ranker = OrganicRanker(_create2Address(c, _rankerCode(c, operator, r.scores)));
    }

    function _providerBookCode(Config memory c, address operator) private view returns (bytes memory) {
        return abi.encodePacked(
            type(ProviderBook).creationCode,
            abi.encode(_tree(c, operator).providerRegistry, _dns(c, PROVIDERS), PROVIDER_BOND, c.epochSeconds, operator)
        );
    }

    function _scoreBookCode(Config memory c, ProviderBook providers) private pure returns (bytes memory) {
        // The bootstrap seed is public and draws nobody: no prober is old enough in its epochs.
        return abi.encodePacked(
            type(ScoreBook).creationCode, abi.encode(providers, _scoreParams(c), keccak256(bytes(c.salt)))
        );
    }

    function _rankerCode(Config memory c, address operator, ScoreBook scores) private view returns (bytes memory) {
        return abi.encodePacked(
            type(OrganicRanker).creationCode, abi.encode(_tree(c, operator).awarder, scores, SHARPNESS, RULE_VERSION)
        );
    }

    function _deployRouting(Config memory c, address operator) internal returns (Routing memory r) {
        r = _routing(c, operator);
        _create2(c, _providerBookCode(c, operator));
        _create2(c, _scoreBookCode(c, r.providers));
        _create2(c, _rankerCode(c, operator, r.scores));

        Tree memory t = _tree(c, operator);
        if (t.awarder.owner() == operator) {
            address sponsor = _sponsor(c, operator);
            if (sponsor != address(0)) t.awarder.setSponsor(sponsor);
            t.awarder.transferOwnership(address(r.ranker));
        }
        if (t.awarder.owner() != address(r.ranker)) {
            revert StaleDeployment(address(t.resolver));
        }
    }

    /// @dev Who may write `featured.` names; none unless a sponsored market is added.
    function _sponsor(Config memory, address) internal view virtual returns (address) {
        return address(0);
    }

    /// @dev An intent answers `best`, `second` and `cheapest`, and `featured` with its aliases
    ///      `sponsored` and `promoted`; the bare intent follows `best`.
    function _addRoutedIntent(Config memory c, address operator, string memory intent) internal {
        _addIntent(c, operator, intent, "best");
        _addIntent(c, operator, intent, "second");
        _addIntent(c, operator, intent, "cheapest");
        _addIntent(c, operator, intent, "featured");
        _linkStandardAliases(c, operator, intent);
    }

    /// @dev Links each alias that the dictionary gives a title of the intent (`1st`, `top`, `no2`,
    ///      `promoted` and so on) to it, so those names resolve without the search gateway. Safe to
    ///      run again.
    function _linkStandardAliases(Config memory c, address operator, string memory intent) internal {
        string memory dictionary = vm.readFile(string.concat(vm.projectRoot(), "/", DICTIONARY_FILE));
        _linkQualifier(c, operator, intent, "best", vm.parseJsonStringArray(dictionary, ".qualifiers.organic.best"));
        _linkQualifier(c, operator, intent, "second", vm.parseJsonStringArray(dictionary, ".qualifiers.organic.second"));
        _linkQualifier(
            c, operator, intent, "cheapest", vm.parseJsonStringArray(dictionary, ".qualifiers.organic.cheapest")
        );
        _linkQualifier(
            c, operator, intent, "featured", vm.parseJsonStringArray(dictionary, ".qualifiers.sponsored.featured")
        );
    }

    function _linkQualifier(
        Config memory c,
        address operator,
        string memory intent,
        string memory qualifier,
        string[] memory aliases
    ) private {
        for (uint256 i; i < aliases.length; ++i) {
            _linkAlias(c, operator, string.concat(aliases[i], ".", intent), string.concat(qualifier, ".", intent));
        }
    }

    /// @dev Sent by the provider, whose account is also the payment address: it lists that account
    ///      under ENSIP-28 with its consent, claims its listing with a bond and joins the intent.
    ///      A non-zero `bidderKey` lists the provider's bidding account too, with its consent.
    function _claimProvider(
        Config memory c,
        address operator,
        string memory label,
        uint256 providerKey,
        uint256 bidderKey,
        string memory intent
    ) internal {
        _writeConsent(c, operator, label, providerKey, bidderKey);

        ProviderBook book = _routing(c, operator).providers;
        (ProviderBook.Status status,,) = book.providerOf(vm.addr(providerKey));
        if (status != ProviderBook.Status.Claimed) book.claim{value: PROVIDER_BOND}(label);
        book.join(intent);
    }

    function _writeConsent(Config memory c, address operator, string memory label, uint256 key, uint256 bidderKey)
        internal
    {
        address account = vm.addr(key);
        bytes32 node = _node(c, _providerName(label));
        bytes memory name = _dns(c, _providerName(label));
        IDataSetter resolver = IDataSetter(address(_providerResolver(c, operator, label)));
        string memory list = string.concat("accounts[", Strings.toString(block.chainid), "]");

        resolver.setData(name, list, bidderKey == 0 ? abi.encode(account) : abi.encode(account, vm.addr(bidderKey)));
        resolver.setData(
            name,
            string.concat(list, "[", Strings.toHexString(account), "]"),
            _consent(node, key, block.timestamp + 365 days)
        );
        if (bidderKey == 0) return;
        resolver.setData(
            name,
            string.concat(list, "[", Strings.toHexString(vm.addr(bidderKey)), "]"),
            _consent(node, bidderKey, block.timestamp + 365 days)
        );
    }

    /// @dev The ENSIP-28 proof record of an account listed under `node` on this chain.
    function _consent(bytes32 node, uint256 key, uint256 expiresAt) internal view returns (bytes memory) {
        bytes32 hash = Ensip28Verifier.consentHash(block.chainid, node, block.chainid, vm.addr(key), expiresAt);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, hash);
        return abi.encode(expiresAt, abi.encodePacked(r, s, v));
    }
}
