// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IndexRoot} from "../src/IndexRoot.sol";

/// @notice Checks proofs produced by the TypeScript indexer (packages/indexer/scripts/export-proofs.ts).
contract IndexRootTest is Test {
    using stdJson for string;

    struct Leaf {
        string intent;
        string endpoint;
        uint8 status;
        bytes32 entryHash;
        bytes32[] proof;
    }

    event RootCommitted(uint64 indexed epoch, bytes32 root, uint64 count, string uri);

    uint64 constant EPOCH = 5_900_000;
    address constant OPERATOR = address(0xA11CE);

    IndexRoot index;
    string json;

    function setUp() public {
        index = new IndexRoot(OPERATOR);
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/fixtures/index-proofs.json"));
    }

    function _root(string memory tree) internal view returns (bytes32) {
        return json.readBytes32(string.concat(".", tree, ".root"));
    }

    function _leaves(string memory tree) internal view returns (Leaf[] memory leaves) {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".", tree, ".entries[", vm.toString(n), "]"))) ++n;
        leaves = new Leaf[](n);
        for (uint256 i; i < n; ++i) {
            string memory p = string.concat(".", tree, ".entries[", vm.toString(i), "]");
            leaves[i] = Leaf(
                json.readString(string.concat(p, ".intent")),
                json.readString(string.concat(p, ".endpoint")),
                uint8(json.readUint(string.concat(p, ".status"))),
                json.readBytes32(string.concat(p, ".entryHash")),
                json.readBytes32Array(string.concat(p, ".proof"))
            );
        }
    }

    function _commit(uint64 epoch, string memory tree) internal {
        vm.prank(OPERATOR);
        index.commit(epoch, _root(tree), uint64(json.readUint(string.concat(".", tree, ".count"))), "ipfs://index");
    }

    function _verify(uint64 epoch, Leaf memory l) internal view returns (bool) {
        return index.verify(epoch, l.intent, l.endpoint, l.status, l.entryHash, l.proof);
    }

    function _verifiesAll(string memory tree) internal {
        _commit(EPOCH, tree);
        Leaf[] memory leaves = _leaves(tree);
        assertGt(leaves.length, 0);
        for (uint256 i; i < leaves.length; ++i) {
            assertTrue(_verify(EPOCH, leaves[i]), leaves[i].endpoint);
        }
    }

    function test_commitStoresRootAndEmits() public {
        bytes32 root = _root("main");
        vm.expectEmit(address(index));
        emit RootCommitted(EPOCH, root, 9, "ipfs://index");
        _commit(EPOCH, "main");
        assertEq(index.rootOf(EPOCH), root);
        (uint64 epoch, bytes32 latestRoot) = index.latest();
        assertEq(epoch, EPOCH);
        assertEq(latestRoot, root);
    }

    function test_mainProofsVerify() public {
        _verifiesAll("main");
    }

    function test_singleLeafTreeVerifies() public {
        Leaf[] memory leaves = _leaves("single");
        assertEq(leaves[0].proof.length, 0);
        _verifiesAll("single");
    }

    /// The fifth leaf of a five-leaf tree is carried up twice and has a one-element proof.
    function test_oddTreeVerifies() public {
        Leaf[] memory leaves = _leaves("odd");
        assertEq(leaves.length, 5);
        assertEq(leaves[4].proof.length, 1);
        _verifiesAll("odd");
    }

    function test_tamperedFieldsFail() public {
        _commit(EPOCH, "main");
        Leaf memory l = _leaves("main")[0];
        assertTrue(_verify(EPOCH, l));

        Leaf memory t = _copy(l);
        t.intent = string.concat(l.intent, "x");
        assertFalse(_verify(EPOCH, t));

        t = _copy(l);
        t.endpoint = string.concat(l.endpoint, "/");
        assertFalse(_verify(EPOCH, t));

        t = _copy(l);
        t.status = l.status ^ 1;
        assertFalse(_verify(EPOCH, t));

        t = _copy(l);
        t.entryHash = l.entryHash ^ bytes32(uint256(1));
        assertFalse(_verify(EPOCH, t));

        t = _copy(l);
        t.proof[1] = t.proof[1] ^ bytes32(uint256(1));
        assertFalse(_verify(EPOCH, t));
    }

    function test_wrongEpochFails() public {
        _commit(EPOCH, "main");
        Leaf memory l = _leaves("main")[0];
        assertFalse(_verify(EPOCH + 1, l));
        assertFalse(_verify(EPOCH - 1, l));
        // A proof against one epoch's root does not verify against a later, different root.
        _commit(EPOCH + 1, "odd");
        assertFalse(_verify(EPOCH + 1, _leaves("main")[3]));
    }

    function test_nonOwnerCommitReverts() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        index.commit(EPOCH, bytes32(uint256(1)), 1, "");
    }

    function test_nonIncreasingEpochReverts() public {
        _commit(EPOCH, "main");
        vm.startPrank(OPERATOR);
        vm.expectRevert(abi.encodeWithSelector(IndexRoot.EpochNotIncreasing.selector, EPOCH, EPOCH));
        index.commit(EPOCH, bytes32(uint256(1)), 1, "");
        vm.expectRevert(abi.encodeWithSelector(IndexRoot.EpochNotIncreasing.selector, EPOCH - 1, EPOCH));
        index.commit(EPOCH - 1, bytes32(uint256(1)), 1, "");
        vm.stopPrank();
    }

    function test_zeroRootReverts() public {
        vm.prank(OPERATOR);
        vm.expectRevert(IndexRoot.ZeroRoot.selector);
        index.commit(EPOCH, bytes32(0), 0, "");
    }

    function _copy(Leaf memory l) internal pure returns (Leaf memory c) {
        bytes32[] memory proof = new bytes32[](l.proof.length);
        for (uint256 i; i < proof.length; ++i) {
            proof[i] = l.proof[i];
        }
        c = Leaf(l.intent, l.endpoint, l.status, l.entryHash, proof);
    }
}
