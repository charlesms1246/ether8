// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Script, console} from "forge-std/Script.sol";
import {IIdentityRegistry} from "./Ether8Tree.sol";
import {Ether8Sponsored} from "./Ether8Sponsored.sol";

/// @notice Sepolia entry points. Load the environment, then run one step, for example:
///         forge script script/Ether8.s.sol:Ether8 --rpc-url sepolia --broadcast --slow --skip-simulation
///         and add `--sig "intent(string)" swap-eth-usd` for the other entry points.
/// @dev `--skip-simulation` makes every gas limit come from the node. Foundry's local estimates
///      are far too low for Sepolia's current gas costs, and the transactions then fail.
contract Ether8 is Script, Ether8Sponsored {
    uint256 internal constant PROVIDER_MIN_BALANCE = 0.01 ether;
    uint256 internal constant PROVIDER_TOP_UP = 0.015 ether;

    error NotAgentOwner(uint256 agentId, address provider);

    function run() external {
        Config memory c = _config();
        address operator = _startOperator();
        Tree memory t = _deployTree(c, operator);
        Routing memory r = _deployRouting(c, operator);
        Sponsored memory s = _deploySponsored(c, operator);
        vm.stopBroadcast();

        console.log("root registry    ", address(t.rootRegistry));
        console.log("provider registry", address(t.providerRegistry));
        console.log("title resolver   ", address(t.resolver));
        console.log("alias manager    ", address(t.aliases));
        console.log("title awarder    ", address(t.awarder));
        console.log("provider book    ", address(r.providers));
        console.log("score book       ", address(r.scores));
        console.log("organic ranker   ", address(r.ranker));
        console.log("provider names   ", address(s.names));
        console.log("eligibility hook ", address(s.hook));
        console.log("sponsored market ", address(s.market));
    }

    function intent(string calldata intentLabel) external {
        Config memory c = _config();
        address operator = _startOperator();
        _addRoutedIntent(c, operator, intentLabel);
        vm.stopBroadcast();
    }

    /// @param aliasName The alias, relative to the root.
    /// @param canonical A reserved canonical name, relative to the root.
    function link(string calldata aliasName, string calldata canonical) external {
        Config memory c = _config();
        address operator = _startOperator();
        _linkAlias(c, operator, aliasName, canonical);
        vm.stopBroadcast();
    }

    /// @notice Create a provider's name and resolver, fund it and register its agent.
    /// @param index The provider's account in the agent mnemonic.
    function spawn(string calldata label, uint32 index) external {
        Config memory c = _config();
        uint256 providerKey = _providerKey(index);
        address provider = vm.addr(providerKey);

        address operator = _startOperator();
        _spawnProvider(c, operator, label, provider);
        if (provider.balance < PROVIDER_MIN_BALANCE) payable(provider).transfer(PROVIDER_TOP_UP);
        vm.stopBroadcast();

        console.log("provider", provider);
        if (IIdentityRegistry(c.identityRegistry).balanceOf(provider) != 0) {
            console.log("agent already registered");
            return;
        }
        vm.startBroadcast(providerKey);
        uint256 agentId = _registerAgent(c, label);
        vm.stopBroadcast();
        // Simulated value: confirm it in the receipt before passing it to `records`.
        console.log("agentId ", agentId);
    }

    /// @notice Link the provider's name to its agent registration, seal its resolver against the
    ///         operator, and write its records.
    function records(string calldata label, uint32 index, uint256 agentId) external {
        Config memory c = _config();
        uint256 providerKey = _providerKey(index);
        address provider = vm.addr(providerKey);
        if (IIdentityRegistry(c.identityRegistry).ownerOf(agentId) != provider) {
            revert NotAgentOwner(agentId, provider);
        }

        address operator = _startOperator();
        _sealProvider(c, operator, label, provider, agentId);
        vm.stopBroadcast();

        vm.startBroadcast(providerKey);
        _writeProviderRecords(c, operator, label, provider, agentId);
        vm.stopBroadcast();
    }

    /// @notice Claim the provider's listing with a bond and join an intent. Run after `records`.
    function claim(string calldata label, uint32 index, string calldata intentLabel) external {
        Config memory c = _config();
        address operator = vm.addr(_operatorKey());
        uint256 providerKey = _providerKey(index);

        vm.startBroadcast(providerKey);
        _claimProvider(c, operator, label, providerKey, intentLabel);
        vm.stopBroadcast();
    }

    function _providerKey(uint32 index) private view returns (uint256) {
        return vm.deriveKey(vm.envString("AGENT_MNEMONIC"), index);
    }

    function _operatorKey() private view returns (uint256) {
        // accepted with or without the 0x prefix
        string memory hexKey = vm.envString("DEPLOYER_PRIVATE_KEY");
        if (bytes(hexKey).length == 64) hexKey = string.concat("0x", hexKey);
        return vm.parseUint(hexKey);
    }

    function _startOperator() private returns (address operator) {
        uint256 key = _operatorKey();
        operator = vm.addr(key);
        vm.startBroadcast(key);
    }
}
