// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Script, console} from "forge-std/Script.sol";
import {Ether8Search} from "../../script/Ether8Search.sol";

/// @notice Sets up the search layer on a local anvil fork of Sepolia for packages/gateway's end-to-end
///         test. Run only against that fork, with the root owner impersonated:
///         forge script test/e2e/SearchFork.s.sol --rpc-url http://127.0.0.1:<port> --broadcast --unlocked --sender <owner>
contract SearchFork is Script, Ether8Search {
    function run() external {
        // No key is ever loaded: broadcasting needs `--unlocked`, which only a local node impersonating
        // the owner accepts. The flag is a second guard against running it by mistake.
        require(vm.envBool("E2E_LOCAL_FORK"), "local anvil fork only");
        Config memory c = _config();
        address operator = vm.envAddress("ROOT_NAME_OWNER");
        address alpha = vm.envAddress("E2E_PROVIDER");

        vm.startBroadcast(operator);
        Tree memory t = _deployTree(c, operator);
        _addIntent(c, operator, "swap-eth-usd", "best");
        address[] memory providers = new address[](1);
        uint32[] memory weights = new uint32[](1);
        (providers[0], weights[0]) = (alpha, 10_000);
        t.awarder.award("swap-eth-usd", "best", providers, weights, "organic-v1", true);
        Search memory s = _deploySearch(c, operator, _searchConfig());
        _commitIndex(c, s.index, vm.readFile(vm.envString("INDEX_ROOT_JSON")), "file://e2e");
        vm.stopBroadcast();

        console.log("search resolver", address(s.resolver));
    }
}
