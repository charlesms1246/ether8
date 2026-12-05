// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Test} from "forge-std/Test.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {PermissionedResolver} from "@ensv2/resolver/PermissionedResolver.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {BaseHook} from "@uniswap/v4-hooks/base/BaseHook.sol";
import {IValidationHook} from "@cca/interfaces/IValidationHook.sol";

/// @dev Proves the pinned dependencies compile together, and that the pinned ENSv2 interfaces
///      read the live Sepolia deployment.
contract DepsTest is Test {
    function test_dependenciesCompile() public pure {
        assertGt(type(PermissionedRegistry).creationCode.length, 0);
        assertGt(type(PermissionedResolver).creationCode.length, 0);
        assertTrue(type(IPoolManager).interfaceId != bytes4(0));
        assertTrue(type(BaseHook).interfaceId != bytes4(0));
        assertTrue(type(IValidationHook).interfaceId != bytes4(0));
    }

    function testFork_liveDeployment() public {
        if (!vm.envExists("SEPOLIA_RPC_URL")) vm.skip(true);
        vm.createSelectFork("sepolia");

        IPermissionedRegistry ethRegistry = IPermissionedRegistry(vm.envAddress("ENSV2_ETH_REGISTRY"));
        uint256 labelHash = uint256(keccak256(bytes(vm.envString("ROOT_LABEL"))));
        assertEq(ethRegistry.getState(labelHash).latestOwner, vm.envAddress("ROOT_NAME_OWNER"));

        assertGt(vm.envAddress("V4_POOL_MANAGER").code.length, 0);
        assertGt(vm.envAddress("CCA_FACTORY").code.length, 0);
    }
}
