// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IndexRoot} from "../src/IndexRoot.sol";
import {SearchResolver} from "../src/SearchResolver.sol";
import {Ether8Tree} from "./Ether8Tree.sol";

/// @notice The search layer on top of the name tree: the index root and the root's search resolver.
/// @dev Both addresses follow from the operator and the salt, like the rest of the tree.
abstract contract Ether8Search is Ether8Tree {
    /// @dev A proof may be one commitment behind, so a lookup made just before a commit still checks.
    uint256 internal constant COMMIT_WINDOW = 1;
    string internal constant DICTIONARY_FILE = "../packages/names/dictionary.json";

    struct Search {
        IndexRoot index;
        SearchResolver resolver;
    }

    /// @notice What the search resolver is configured with.
    struct SearchConfig {
        string[] gateways;
        address signer;
        bytes32 dictionary;
    }

    error IncompleteIndex();
    error EmptyIndex();
    error EpochTaken(uint64 epoch, uint64 last);

    function _searchConfig() internal view returns (SearchConfig memory s) {
        s.gateways = vm.envString("SEARCH_GATEWAY_URLS", ",");
        s.signer = vm.envAddress("SEARCH_GATEWAY_SIGNER");
        s.dictionary = _dictionaryHash();
    }

    /// @dev The dictionary's identity is sha256 of the published file's bytes (DC16). It is pinned
    ///      on chain through `setDictionary`, so a match made with another dictionary is refused.
    ///      Lead decision 2026-12-06: pin v2 now (0xf5809aaf…7d5b); the owner moves it to v3 once v3
    ///      is approved (DC23), by running `search` again, which sets whatever the file hashes to.
    function _dictionaryHash() internal view returns (bytes32) {
        return sha256(vm.readFileBinary(string.concat(vm.projectRoot(), "/", DICTIONARY_FILE)));
    }

    /// @dev The gateway serves the committed root.json at /index/root.json, next to /lookup.
    function _indexUri(string memory gateway) internal pure returns (string memory) {
        return vm.replace(gateway, "/lookup", "/index/root.json");
    }

    function _search(Config memory c, address operator) internal view returns (Search memory s) {
        s.index = IndexRoot(_create2Address(c, _indexCode(operator)));
        s.resolver = SearchResolver(_create2Address(c, _searchCode(c, operator, s.index)));
    }

    function _indexCode(address operator) private pure returns (bytes memory) {
        return abi.encodePacked(type(IndexRoot).creationCode, abi.encode(operator));
    }

    function _searchCode(Config memory c, address operator, IndexRoot index) private view returns (bytes memory) {
        Tree memory t = _tree(c, operator);
        return abi.encodePacked(
            type(SearchResolver).creationCode,
            abi.encode(t.resolver, t.aliases, index, NameCoder.encode(_rootName(c)), COMMIT_WINDOW, operator)
        );
    }

    /// @dev Keeps the search resolver as the root's resolver when the tree is deployed again.
    function _rootResolver(Config memory c, address operator) internal view virtual override returns (address) {
        address search = address(_search(c, operator).resolver);
        return search.code.length != 0 ? search : super._rootResolver(c, operator);
    }

    function _deployIndex(Config memory c, address operator) internal returns (IndexRoot) {
        _create2(c, _indexCode(operator));
        return _search(c, operator).index;
    }

    /// @notice Commit the indexer's `root.json` for the current epoch. An incomplete crawl is refused.
    /// @param rootJson The contents of `packages/indexer/out/root.json`.
    function _commitIndex(Config memory c, IndexRoot index, string memory rootJson, string memory uri)
        internal
        returns (uint64 epoch)
    {
        if (vm.parseJsonBool(rootJson, ".incomplete")) revert IncompleteIndex();
        bytes32 root = vm.parseJsonBytes32(rootJson, ".root");
        uint256 count = vm.parseJsonUint(rootJson, ".count");
        if (root == bytes32(0) || count == 0) revert EmptyIndex();
        epoch = uint64(block.timestamp / c.epochSeconds);
        uint64 last = index.lastEpoch();
        if (epoch <= last) revert EpochTaken(epoch, last);
        // forge-lint: disable-next-line(unsafe-typecast)
        index.commit(epoch, root, uint64(count), uri);
    }

    /// @notice Deploy the index and the search resolver, configure it, let it materialise aliases,
    ///         and make it the root's resolver. Safe to run again.
    function _deploySearch(Config memory c, address operator, SearchConfig memory sc)
        internal
        returns (Search memory s)
    {
        Tree memory t = _tree(c, operator);
        s = _search(c, operator);
        _create2(c, _indexCode(operator));
        _create2(c, _searchCode(c, operator, s.index));

        if (keccak256(abi.encode(s.resolver.gateways())) != keccak256(abi.encode(sc.gateways))) {
            s.resolver.setGateways(sc.gateways);
        }
        if (s.resolver.signer() != sc.signer) s.resolver.setSigner(sc.signer);
        if (s.resolver.dictionary() != sc.dictionary) s.resolver.setDictionary(sc.dictionary);
        if (t.aliases.materialiser() != address(s.resolver)) t.aliases.setMaterialiser(address(s.resolver));
        if (c.ethRegistry.getResolver(c.rootLabel) != address(s.resolver)) {
            c.ethRegistry.setResolver(uint256(keccak256(bytes(c.rootLabel))), address(s.resolver));
        }
    }
}
