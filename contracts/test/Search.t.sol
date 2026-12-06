// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {EIP3668, OffchainLookup} from "@ens/contracts/ccipRead/EIP3668.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {IUniversalResolver} from "@ens/contracts/universalResolver/IUniversalResolver.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {console} from "forge-std/console.sol";
import {AliasManager} from "../src/AliasManager.sol";
import {IndexRoot} from "../src/IndexRoot.sol";
import {SearchResolver} from "../src/SearchResolver.sol";
import {Ether8Search} from "../script/Ether8Search.sol";
import {Ether8Tree} from "../script/Ether8Tree.sol";
import {Resolving} from "./base/Resolving.sol";

interface ICCIPReader {
    function ccipReadCallback(bytes memory response, bytes memory extraData) external view;
}

/// @dev The search layer on a Sepolia fork, read through the live Universal Resolver. The test plays
///      the EIP-3668 client: it catches the `OffchainLookup`, answers as the gateway would, and calls
///      the Universal Resolver's callback.
contract SearchTest is Resolving, Ether8Search {
    string internal constant CANONICAL = "best.swap-eth-usd";
    string internal constant TYPO = "best.swpethusd";
    string internal constant INTENT = "swap-eth-usd";
    string internal constant ENDPOINT = "https://alpha.example/mcp";

    Tree internal t;
    Search internal s;
    address internal operator;
    address internal alpha = makeAddr("ether8-alpha");
    address internal beta = makeAddr("ether8-beta");
    uint256 internal signerKey = 0x5ea4c4;
    uint64 internal epoch;

    // A four-leaf index: a live and a dead entry for the intent, and two others.
    bytes32[4] internal leaves;
    bytes32 internal constant ENTRY_HASH = keccak256("alpha entry");
    bytes32 internal constant DEAD_HASH = keccak256("dead entry");

    function setUp() public {
        if (!vm.envExists("SEPOLIA_RPC_URL")) vm.skip(true);
        vm.createSelectFork("sepolia");
        c = _config();
        c.salt = "ether8-search-test";
        operator = vm.envAddress("ROOT_NAME_OWNER");

        vm.startPrank(operator);
        t = _deployTree(c, operator);
        _addIntent(c, operator, INTENT, "best");
        _linkAlias(c, operator, "1st.swap-eth-usd", CANONICAL);
        _addIntent(c, operator, "bridge-eth", "best");
        s = _deploySearch(c, operator, _testConfig());
        (address[] memory providers, uint32[] memory weights) = _routing(alpha, beta);
        t.awarder.award(INTENT, "best", providers, weights, "organic-v1", true);

        leaves[0] = s.resolver.leafOf(INTENT, ENDPOINT, 1, ENTRY_HASH);
        leaves[1] = s.resolver.leafOf(INTENT, "https://dead.example/mcp", 0, DEAD_HASH);
        leaves[2] = s.resolver.leafOf("bridge-eth", "https://bridge.example", 1, keccak256("bridge"));
        leaves[3] = s.resolver.leafOf("lend-dai", "https://lend.example", 1, keccak256("lend"));
        epoch = _commitIndex(c, s.index, _rootJson(_root(), false), "ipfs://index");
        vm.stopPrank();
    }

    // Wiring

    function test_searchResolverIsTheRootResolver() public view {
        assertEq(c.ethRegistry.getResolver(c.rootLabel), address(s.resolver));
        assertEq(t.aliases.materialiser(), address(s.resolver));
        (address resolver,,) = IUniversalResolver(vm.envAddress("ENS_UNIVERSAL_RESOLVER")).findResolver(_dns(c, TYPO));
        assertEq(resolver, address(s.resolver));
        assertEq(s.resolver.dictionary(), _dictionaryHash());
    }

    function test_redeployingTheTreeKeepsTheSearchResolver() public {
        vm.prank(operator);
        _deployTree(c, operator);
        assertEq(c.ethRegistry.getResolver(c.rootLabel), address(s.resolver));
    }

    function test_commitRefusesAnIncompleteIndex() public {
        vm.warp(block.timestamp + c.epochSeconds);
        vm.startPrank(operator);
        vm.expectRevert(IncompleteIndex.selector);
        this.commitFor(_rootJson(_root(), true));
        vm.expectRevert(EmptyIndex.selector);
        this.commitFor(_rootJson(bytes32(0), false));
        vm.stopPrank();
    }

    function test_commitUriIsTheGatewaysCopy() public pure {
        assertEq(_indexUri("https://gw.example/lookup"), "https://gw.example/index/root.json");
    }

    function commitFor(string memory rootJson) external {
        _commitIndex(c, s.index, rootJson, "ipfs://index");
    }

    // Layers 1 and 2 stay on chain

    function test_canonicalAndAliasesResolveWithoutTheGateway() public view {
        assertEq(_addr(CANONICAL), alpha);
        assertEq(_addr("1st.swap-eth-usd"), alpha);
        assertEq(_addr(INTENT), alpha);
        assertEq(_text("1st.swap-eth-usd", "canonical"), "best.swap-eth-usd.ether8.eth");
    }

    function test_unsearchableNamesAnswerTheDefaultRecord() public view {
        // three labels below the root, and the root itself
        assertEq(_text("a.best.swap-eth-usd", "status"), "unresolved");
        (bytes memory result,) = IUniversalResolver(vm.envAddress("ENS_UNIVERSAL_RESOLVER"))
            .resolve(NameCoder.encode("ether8.eth"), abi.encodeCall(ITextResolver.text, (bytes32(0), "status")));
        assertEq(abi.decode(result, (string)), "unresolved");
    }

    function test_searchIsOffWithoutASigner() public {
        vm.prank(operator);
        s.resolver.setSigner(address(0));
        assertEq(_text(TYPO, "status"), "unresolved");
        assertEq(_addr(TYPO), address(0));
    }

    // Layer 3: the gateway

    function test_unknownNameAsksTheGateway() public view {
        bytes memory call = abi.encodeCall(IAddrResolver.addr, (_node(c, TYPO)));
        EIP3668.Params memory p = _lookup(TYPO, call);
        assertEq(p.sender, vm.envAddress("ENS_UNIVERSAL_RESOLVER"));
        assertEq(p.urls.length, 1);
        assertEq(p.urls[0], "http://127.0.0.1:8787/lookup");
        assertEq(p.callData, abi.encodeCall(IExtendedResolver.resolve, (_dns(c, TYPO), call)));
    }

    function test_typoResolvesToTheCanonicalRecords() public view {
        bytes memory response = abi.encode(_match(TYPO));
        assertEq(
            abi.decode(_answer(TYPO, abi.encodeCall(IAddrResolver.addr, (_node(c, TYPO))), response), (address)), alpha
        );
        bytes memory canonical =
            _answer(TYPO, abi.encodeCall(ITextResolver.text, (_node(c, TYPO), "canonical")), response);
        assertEq(abi.decode(canonical, (string)), "best.swap-eth-usd.ether8.eth");
    }

    function test_typoMulticallResolves() public view {
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(IAddrResolver.addr, (_node(c, TYPO)));
        calls[1] = abi.encodeCall(ITextResolver.text, (_node(c, TYPO), "status"));
        bytes[] memory results = abi.decode(
            _answer(TYPO, abi.encodeCall(IMulticallable.multicall, (calls)), abi.encode(_match(TYPO))), (bytes[])
        );
        assertEq(abi.decode(results[0], (address)), alpha);
        assertEq(abi.decode(results[1], (string)), "live");
    }

    function test_noMatchIsTheDefaultRecord() public view {
        SearchResolver.Match memory none;
        bytes memory response = abi.encode(none);
        string memory name = "best.xyzzy";
        assertEq(
            abi.decode(_answer(name, abi.encodeCall(IAddrResolver.addr, (_node(c, name))), response), (address)),
            address(0)
        );
        bytes memory status = _answer(name, abi.encodeCall(ITextResolver.text, (_node(c, name), "status")), response);
        assertEq(abi.decode(status, (string)), "unresolved");
    }

    function test_callbackGas() public view {
        bytes memory extra = abi.encode(_dns(c, TYPO), abi.encodeCall(IAddrResolver.addr, (_node(c, TYPO))));
        bytes memory response = abi.encode(_match(TYPO));
        uint256 before = gasleft();
        s.resolver.resolveCallback(response, extra);
        console.log("resolveCallback gas", before - gasleft());
    }

    // Checks on a match

    function test_tamperedProofFails() public {
        SearchResolver.Match memory m = _match(TYPO);
        m.proof[0] = bytes32(uint256(m.proof[0]) ^ 1);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.InvalidProof.selector));
    }

    function test_tamperedEntryFails() public {
        // the signature covers the leaf, so a changed endpoint fails before the proof does
        SearchResolver.Match memory m = _match(TYPO);
        m.endpoint = "https://evil.example/mcp";
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.BadSignature.selector));
        // and a signed but unproven entry fails on the proof
        m = _signed(TYPO, _dns(c, CANONICAL), INTENT, "https://evil.example/mcp", 1, ENTRY_HASH, _proof(0));
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.InvalidProof.selector));
    }

    function test_throughTheUniversalResolverATamperedProofReverts() public view {
        SearchResolver.Match memory m = _match(TYPO);
        m.proof[1] = bytes32(0);
        bytes memory call = abi.encodeCall(IAddrResolver.addr, (_node(c, TYPO)));
        EIP3668.Params memory p = _lookup(TYPO, call);
        (bool ok,) = p.sender.staticcall(abi.encodeCall(ICCIPReader.ccipReadCallback, (abi.encode(m), p.extraData)));
        assertFalse(ok);
    }

    function test_signatureBindsQueryAndCanonical() public {
        // a match signed for another query
        SearchResolver.Match memory m = _match("best.swapethusdd");
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.BadSignature.selector));
        // the canonical name swapped after signing
        m = _match(TYPO);
        m.canonical = _dns(c, "best.bridge-eth");
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.BadSignature.selector));
        // signed by another key
        m = _match(TYPO);
        (uint8 v, bytes32 r, bytes32 sig) = vm.sign(0xbad, s.resolver.matchDigest(_dns(c, TYPO), m));
        m.signature = abi.encodePacked(r, sig, v);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.BadSignature.selector));
    }

    function test_canonicalMustCarryTheProvenIntent() public {
        // bridge-eth's live entry, signed, but pointing at the swap canonical name
        SearchResolver.Match memory m = _signed(
            TYPO, _dns(c, CANONICAL), "bridge-eth", "https://bridge.example", 1, keccak256("bridge"), _proof(2)
        );
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.InvalidCanonical.selector, _dns(c, CANONICAL)));
    }

    function test_deadEntryIsNotRoutable() public {
        SearchResolver.Match memory m =
            _signed(TYPO, _dns(c, CANONICAL), INTENT, "https://dead.example/mcp", 0, DEAD_HASH, _proof(1));
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.NotRoutable.selector, uint8(0)));
    }

    function test_canonicalMustBeLive() public {
        // reserved but never awarded: pending
        bytes memory bridge = _dns(c, "best.bridge-eth");
        SearchResolver.Match memory m =
            _signed(TYPO, bridge, "bridge-eth", "https://bridge.example", 1, keccak256("bridge"), _proof(2));
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.NotLive.selector, bridge));

        // live, then past its validity
        vm.warp(block.timestamp + 2 * c.epochSeconds);
        m = _match(TYPO);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.NotLive.selector, _dns(c, CANONICAL)));
    }

    function test_expiredOrForeignDictionaryFails() public {
        SearchResolver.Match memory m = _match(TYPO);
        vm.warp(m.expires + 1);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.MatchExpired.selector, m.expires));

        vm.warp(m.expires - 1);
        vm.prank(operator);
        s.resolver.setDictionary(keccak256("v3"));
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.DictionaryMismatch.selector, m.dictionary));
    }

    function test_proofMayLagOneCommit() public {
        bytes32 root = _root();
        // the next crawl is committed many epochs later: the previous commitment still checks
        vm.startPrank(operator);
        vm.warp(block.timestamp + 50 * c.epochSeconds);
        uint64 next = _commitIndex(c, s.index, _rootJson(root, false), "ipfs://index");
        vm.stopPrank();
        assertEq(s.index.previousOf(next), epoch);
        _relive();
        SearchResolver.Match memory m = _atEpoch(TYPO, epoch);
        s.resolver.resolveCallback(abi.encode(m), _extra(TYPO));

        // two commitments behind is stale
        vm.startPrank(operator);
        vm.warp(block.timestamp + c.epochSeconds);
        uint64 third = _commitIndex(c, s.index, _rootJson(root, false), "ipfs://index");
        vm.stopPrank();
        m = _atEpoch(TYPO, epoch);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.StaleEpoch.selector, epoch, third));
        // and a proof against an epoch that was never committed
        m = _atEpoch(TYPO, epoch + 1);
        _expectCallbackRevert(m, abi.encodeWithSelector(SearchResolver.StaleEpoch.selector, epoch + 1, third));
    }

    /// @dev Awards the title again after time moved on, so the canonical record is live.
    function _relive() internal {
        (address[] memory providers, uint32[] memory weights) = _routing(alpha, beta);
        vm.prank(operator);
        t.awarder.award(INTENT, "best", providers, weights, "organic-v1", true);
    }

    function _atEpoch(string memory query, uint64 at) internal view returns (SearchResolver.Match memory m) {
        m = _match(query);
        m.epoch = at;
        return _resign(query, m);
    }

    // Materialisation (N13)

    function test_materialisedNameResolvesWithoutTheGateway() public {
        bytes memory response = abi.encode(_match(TYPO));
        vm.prank(makeAddr("anyone"));
        uint256 before = gasleft();
        s.resolver.materialise(_dns(c, TYPO), response);
        console.log("materialise gas", before - gasleft());

        assertEq(t.resolver.getRecordId(_node(c, TYPO)), t.resolver.getRecordId(_node(c, CANONICAL)));
        // the Universal Resolver answers directly now: no OffchainLookup
        assertEq(_addr(TYPO), alpha);
        assertEq(_text(TYPO, "canonical"), "best.swap-eth-usd.ether8.eth");
    }

    function test_materialiseNeverMovesALink() public {
        bytes memory response = abi.encode(_match(TYPO));
        s.resolver.materialise(_dns(c, TYPO), response);
        vm.expectRevert(abi.encodeWithSelector(AliasManager.NameInUse.selector, _dns(c, TYPO)));
        s.resolver.materialise(_dns(c, TYPO), response);

        // an operator alias cannot be taken over by a signed match either
        bytes memory taken = _dns(c, "1st.swap-eth-usd");
        response = abi.encode(_match("1st.swap-eth-usd"));
        vm.expectRevert(abi.encodeWithSelector(AliasManager.NameInUse.selector, taken));
        s.resolver.materialise(taken, response);

        SearchResolver.Match memory none;
        vm.expectRevert(SearchResolver.NoMatch.selector);
        s.resolver.materialise(_dns(c, "best.xyzzy"), abi.encode(none));
    }

    function test_onlyTheMaterialiserLinks() public {
        vm.expectRevert(abi.encodeWithSelector(AliasManager.NotMaterialiser.selector, address(this)));
        t.aliases.materialise(_dns(c, TYPO), _node(c, CANONICAL));
    }

    function test_materialiseChecksLikeTheCallback() public {
        SearchResolver.Match memory m = _match(TYPO);
        m.proof[0] = bytes32(0);
        vm.expectRevert(SearchResolver.InvalidProof.selector);
        s.resolver.materialise(_dns(c, TYPO), abi.encode(m));
        assertEq(t.resolver.getRecordId(_node(c, TYPO)), 0);
    }

    // Helpers

    function _rootResolver(Config memory config, address account)
        internal
        view
        override(Ether8Tree, Ether8Search)
        returns (address)
    {
        return super._rootResolver(config, account);
    }

    function _testConfig() internal view returns (SearchConfig memory sc) {
        sc.gateways = new string[](1);
        sc.gateways[0] = "http://127.0.0.1:8787/lookup";
        sc.signer = vm.addr(signerKey);
        sc.dictionary = _dictionaryHash();
    }

    function _routing(address first, address second) internal pure returns (address[] memory p, uint32[] memory w) {
        p = new address[](2);
        w = new uint32[](2);
        (p[0], p[1], w[0], w[1]) = (first, second, 7000, 3000);
    }

    function _hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function _root() internal view returns (bytes32) {
        return _hashPair(_hashPair(leaves[0], leaves[1]), _hashPair(leaves[2], leaves[3]));
    }

    function _proof(uint256 i) internal view returns (bytes32[] memory proof) {
        proof = new bytes32[](2);
        proof[0] = leaves[i ^ 1];
        proof[1] = i < 2 ? _hashPair(leaves[2], leaves[3]) : _hashPair(leaves[0], leaves[1]);
    }

    function _rootJson(bytes32 root, bool incomplete) internal pure returns (string memory) {
        return
            string.concat(
                '{"root":"', vm.toString(root), '","count":4,"incomplete":', incomplete ? "true" : "false", "}"
            );
    }

    function _match(string memory query) internal view returns (SearchResolver.Match memory) {
        return _signed(query, _dns(c, CANONICAL), INTENT, ENDPOINT, 1, ENTRY_HASH, _proof(0));
    }

    function _signed(
        string memory query,
        bytes memory canonical,
        string memory intent,
        string memory endpoint,
        uint8 status,
        bytes32 entryHash,
        bytes32[] memory proof
    ) internal view returns (SearchResolver.Match memory m) {
        m.canonical = canonical;
        m.epoch = s.index.lastEpoch();
        m.intent = intent;
        m.endpoint = endpoint;
        m.status = status;
        m.entryHash = entryHash;
        m.proof = proof;
        m.dictionary = s.resolver.dictionary();
        m.expires = uint64(block.timestamp + 600);
        return _resign(query, m);
    }

    function _resign(string memory query, SearchResolver.Match memory m)
        internal
        view
        returns (SearchResolver.Match memory)
    {
        (uint8 v, bytes32 r, bytes32 sig) = vm.sign(signerKey, s.resolver.matchDigest(_dns(c, query), m));
        m.signature = abi.encodePacked(r, sig, v);
        return m;
    }

    function _extra(string memory query) internal view returns (bytes memory) {
        return abi.encode(_dns(c, query), abi.encodeCall(IAddrResolver.addr, (_node(c, query))));
    }

    function _expectCallbackRevert(SearchResolver.Match memory m, bytes memory err) internal {
        vm.expectRevert(err);
        s.resolver.resolveCallback(abi.encode(m), _extra(TYPO));
    }

    /// @dev Calls the Universal Resolver and returns the `OffchainLookup` it raises.
    function _lookup(string memory relative, bytes memory call) internal view returns (EIP3668.Params memory) {
        address ur = vm.envAddress("ENS_UNIVERSAL_RESOLVER");
        (bool ok, bytes memory err) =
            ur.staticcall(abi.encodeCall(IUniversalResolver.resolve, (_dns(c, relative), call)));
        // forge-lint: disable-next-line(unsafe-typecast)
        require(!ok && bytes4(err) == OffchainLookup.selector, "no OffchainLookup");
        bytes memory args = new bytes(err.length - 4);
        for (uint256 i; i < args.length; ++i) {
            args[i] = err[i + 4];
        }
        return EIP3668.decode(args);
    }

    /// @dev The client side of EIP-3668: look up, then hand `response` to the sender's callback.
    function _answer(string memory relative, bytes memory call, bytes memory response)
        internal
        view
        returns (bytes memory)
    {
        EIP3668.Params memory p = _lookup(relative, call);
        (bool ok, bytes memory ret) =
            p.sender.staticcall(abi.encodeWithSelector(p.callbackFunction, response, p.extraData));
        require(ok, "callback reverted");
        (bytes memory result, address resolver) = abi.decode(ret, (bytes, address));
        assertEq(resolver, address(s.resolver));
        return result;
    }
}
