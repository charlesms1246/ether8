// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @notice One Merkle root of the search index per epoch, committed by the operator. Leaves are
///         keccak256(bytes.concat(keccak256(abi.encode(intent, endpoint, status, entryHash)))),
///         nodes are sorted-pair keccak, and an odd node moves up a layer unchanged.
contract IndexRoot is Ownable {
    error EpochNotIncreasing(uint64 epoch, uint64 last);
    error ZeroRoot();

    event RootCommitted(uint64 indexed epoch, bytes32 root, uint64 count, string uri);

    mapping(uint64 epoch => bytes32 root) public rootOf;
    /// @notice The epoch of the commitment before `epoch`'s, so readers can step back by commitment.
    mapping(uint64 epoch => uint64 previous) public previousOf;
    uint64 public lastEpoch;

    constructor(address operator) Ownable(operator) {}

    function commit(uint64 epoch, bytes32 root, uint64 count, string calldata uri) external onlyOwner {
        if (root == bytes32(0)) revert ZeroRoot();
        if (epoch <= lastEpoch) revert EpochNotIncreasing(epoch, lastEpoch);
        previousOf[epoch] = lastEpoch;
        lastEpoch = epoch;
        rootOf[epoch] = root;
        emit RootCommitted(epoch, root, count, uri);
    }

    function latest() external view returns (uint64 epoch, bytes32 root) {
        return (lastEpoch, rootOf[lastEpoch]);
    }

    function verify(
        uint64 epoch,
        string calldata intent,
        string calldata endpoint,
        uint8 status,
        bytes32 entryHash,
        bytes32[] calldata proof
    ) external view returns (bool) {
        bytes32 root = rootOf[epoch];
        if (root == bytes32(0)) return false;
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(intent, endpoint, status, entryHash))));
        return MerkleProof.verifyCalldata(proof, root, leaf);
    }
}
