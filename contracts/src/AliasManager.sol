// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IPermissionedResolver} from "@ensv2/resolver/interfaces/IPermissionedResolver.sol";
import {ITextSetter} from "@ensv2/resolver/interfaces/setters/ITextSetter.sol";
import {Labels} from "./Labels.sol";

/// @notice Creates the canonical records of the name tree and links alias names to them.
/// @dev Holds the link and text roles on the tree's resolver. Names are DNS-encoded, must sit
///      below the root name and must have plain labels.
contract AliasManager is Ownable {
    IPermissionedResolver public immutable RESOLVER;
    bytes32 public immutable ROOT_NODE;

    /// @notice Nodes whose record was created by `reserve`. Only these can be alias targets.
    mapping(bytes32 node => bool) public isCanonical;

    string internal _root;

    event AliasUnlinked(bytes32 indexed node, bytes name);

    error InvalidName(bytes name);
    error NameInUse(bytes name);
    error UnknownCanonical(bytes32 node);

    /// @param rootName The DNS-encoded root name of the tree.
    constructor(IPermissionedResolver resolver, bytes memory rootName, address owner) Ownable(owner) {
        RESOLVER = resolver;
        ROOT_NODE = NameCoder.namehash(rootName, 0);
        _root = NameCoder.decode(rootName);
    }

    /// @notice Create the record of a canonical name before it has a holder. It has no address.
    function reserve(bytes calldata name) external onlyOwner {
        bytes32 node = _checkName(name);
        // Also rejects an alias: writing through it would overwrite its target.
        if (RESOLVER.getRecordId(node) != 0) revert NameInUse(name);
        isCanonical[node] = true;

        ITextSetter resolver = ITextSetter(address(RESOLVER));
        resolver.setText(name, "status", "pending");
        resolver.setText(name, "canonical", NameCoder.decode(name));
        resolver.setText(name, "root", _root);
    }

    /// @notice Make `aliasName` serve the record of a reserved canonical name.
    function link(bytes calldata aliasName, bytes32 canonicalNode) external onlyOwner {
        if (!isCanonical[canonicalNode]) revert UnknownCanonical(canonicalNode);
        // A canonical name that became an alias would leave its own record behind.
        if (isCanonical[_checkName(aliasName)]) revert NameInUse(aliasName);
        RESOLVER.linkToNode(aliasName, canonicalNode);
    }

    /// @notice Stop `aliasName` serving a canonical record: it answers as an unknown name again.
    function unlink(bytes calldata aliasName) external onlyOwner {
        bytes32 node = _checkName(aliasName);
        if (isCanonical[node]) revert NameInUse(aliasName);
        RESOLVER.linkToRecord(aliasName, 0);
        emit AliasUnlinked(node, aliasName);
    }

    /// @dev Returns the namehash of `name` after checking its position and its labels.
    function _checkName(bytes memory name) internal view returns (bytes32) {
        (bool matched,,, uint256 rootOffset) = NameCoder.matchSuffix(name, 0, ROOT_NODE);
        if (!matched || rootOffset == 0) revert InvalidName(name);

        for (uint256 offset; offset < rootOffset;) {
            string memory label;
            (label, offset) = NameCoder.extractLabel(name, offset);
            if (!Labels.isPlain(bytes(label))) revert InvalidName(name);
        }
        return NameCoder.namehash(name, 0);
    }
}
