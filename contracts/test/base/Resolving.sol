// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test} from "forge-std/Test.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IDataResolver} from "@ens/contracts/resolvers/profiles/IDataResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IUniversalResolver} from "@ens/contracts/universalResolver/IUniversalResolver.sol";
import {Ether8Tree} from "../../script/Ether8Tree.sol";

/// @dev Reads records of names under the root through the live Universal Resolver.
abstract contract Resolving is Test, Ether8Tree {
    Config internal c;

    function _resolve(string memory relative, bytes memory call) internal view returns (bytes memory result) {
        (result,) = IUniversalResolver(vm.envAddress("ENS_UNIVERSAL_RESOLVER")).resolve(_dns(c, relative), call);
    }

    function _text(string memory relative, string memory key) internal view returns (string memory) {
        bytes memory call = abi.encodeCall(ITextResolver.text, (_node(c, relative), key));
        return abi.decode(_resolve(relative, call), (string));
    }

    function _data(string memory relative, string memory key) internal view returns (bytes memory) {
        bytes memory call = abi.encodeCall(IDataResolver.data, (_node(c, relative), key));
        return abi.decode(_resolve(relative, call), (bytes));
    }

    function _addr(string memory relative) internal view returns (address) {
        bytes memory call = abi.encodeCall(IAddrResolver.addr, (_node(c, relative)));
        return abi.decode(_resolve(relative, call), (address));
    }

    function _labelId(string memory label) internal pure returns (uint256) {
        return uint256(keccak256(bytes(label)));
    }
}
