// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Script, console} from "forge-std/Script.sol";
import {Ether8Tree, IIdentityRegistry} from "./Ether8Tree.sol";
import {IndexRoot} from "../src/IndexRoot.sol";
import {Ether8Search} from "./Ether8Search.sol";
import {Ether8Sponsored} from "./Ether8Sponsored.sol";
import {BIDDER_BASE} from "./Bidders.sol";

/// @notice Sepolia entry points. Load the environment, then run one step, for example:
///         forge script script/Ether8.s.sol:Ether8 --rpc-url sepolia --broadcast --slow --skip-simulation
///         and add `--sig "intent(string)" swap-eth-usd` for the other entry points.
/// @dev `--skip-simulation` makes every gas limit come from the node. Foundry's local estimates
///      are far too low for Sepolia's current gas costs, and the transactions then fail.
contract Ether8 is Script, Ether8Sponsored, Ether8Search {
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

    /// @notice Link the dictionary's aliases of an intent's titles (`1st.`, `top.`, `no2.`,
    ///         `promoted.` and so on) to them. `intent` does this too; this is for an intent that
    ///         was added before. Safe to run again.
    function aliases(string calldata intentLabel) external {
        Config memory c = _config();
        address operator = _startOperator();
        _linkStandardAliases(c, operator, intentLabel);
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
    ///         The provider's bidding account is listed next to its own, so the claim covers both.
    function claim(string calldata label, uint32 index, string calldata intentLabel) external {
        Config memory c = _config();
        address operator = vm.addr(_operatorKey());
        uint256 providerKey = _providerKey(index);

        vm.startBroadcast(providerKey);
        _claimProvider(c, operator, label, providerKey, _providerKey(BIDDER_BASE + index), intentLabel);
        vm.stopBroadcast();
    }

    /// @notice List the provider's bidding account next to its own, for a provider that claimed
    ///         without one. It sends from the provider's key: run it while its agent is down.
    function bidder(string calldata label, uint32 index) external {
        Config memory c = _config();
        address operator = vm.addr(_operatorKey());
        uint256 providerKey = _providerKey(index);

        vm.startBroadcast(providerKey);
        _writeConsent(c, operator, label, providerKey, _providerKey(BIDDER_BASE + index));
        vm.stopBroadcast();
        console.log("bidding account", vm.addr(_providerKey(BIDDER_BASE + index)));
    }

    /// @notice The two `setData` calls that list the provider's bidding account, as the provider's
    ///         resolver takes them: the list of accounts (the provider and its bidding account) and
    ///         the bidding account's consent. Nothing is sent: the provider's key relays them.
    function bidderCalls(string calldata label, uint32 index) external view {
        Config memory c = _config();
        address operator = vm.addr(_operatorKey());
        address provider = vm.addr(_providerKey(index));
        uint256 key = _providerKey(BIDDER_BASE + index);
        string memory list = string.concat("accounts[", vm.toString(block.chainid), "]");

        console.log("resolver", address(_providerResolver(c, operator, label)));
        console.log("name", vm.toString(_dns(c, _providerName(label))));
        console.log("1 key", list);
        console.log("1 value", vm.toString(abi.encode(provider, vm.addr(key))));
        console.log("2 key", string.concat(list, "[", vm.toLowercase(vm.toString(vm.addr(key))), "]"));
        console.log("2 value", vm.toString(_consent(_node(c, _providerName(label)), key, block.timestamp + 365 days)));
    }

    // Search layer (M7)

    /// @notice Deploy the index root. Commits go through `commitIndex`.
    function deployIndex() external {
        Config memory c = _config();
        address operator = _startOperator();
        IndexRoot deployed = _deployIndex(c, operator);
        vm.stopBroadcast();
        console.log("index root       ", address(deployed));
    }

    /// @notice Commit `INDEX_ROOT_JSON` (default: the indexer's out/root.json) for the current epoch.
    ///         An incomplete crawl is refused. The URI is where the gateway serves the same file,
    ///         `<gateway origin>/index/root.json`, unless `INDEX_URI` says otherwise; the gateway image
    ///         must be built from the same out/ directory.
    function commitIndex() external {
        Config memory c = _config();
        string memory path =
            vm.envOr("INDEX_ROOT_JSON", string.concat(vm.projectRoot(), "/../packages/indexer/out/root.json"));
        string memory rootJson = vm.readFile(path);
        string memory uri = vm.envOr("INDEX_URI", _indexUri(_searchConfig().gateways[0]));
        address operator = _startOperator();
        uint64 epoch = _commitIndex(c, _search(c, operator).index, rootJson, uri);
        vm.stopBroadcast();
        console.log("committed epoch  ", epoch);
        console.log("uri              ", uri);
    }

    /// @notice Deploy the search resolver and make it the root's resolver. Needs the tree whose
    ///         AliasManager has `materialise` (the next redeploy).
    function search() external {
        Config memory c = _config();
        SearchConfig memory sc = _searchConfig();
        address operator = _startOperator();
        Search memory s = _deploySearch(c, operator, sc);
        vm.stopBroadcast();
        console.log("index root       ", address(s.index));
        console.log("search resolver  ", address(s.resolver));
    }

    /// @notice Dry run of `search` that needs no key: prints the addresses, the current state and the
    ///         calls the operator would send. Run it without `--broadcast`.
    function searchPlan() external {
        Config memory c = _config();
        SearchConfig memory sc = _searchConfig();
        address operator = vm.envAddress("ROOT_NAME_OWNER");
        Tree memory t = _tree(c, operator);
        Search memory s = _search(c, operator);

        console.log("operator         ", operator);
        console.log("tree resolver    ", address(t.resolver));
        console.log("alias manager    ", address(t.aliases));
        console.log("index root       ", address(s.index), address(s.index).code.length != 0 ? "deployed" : "to deploy");
        console.log(
            "search resolver  ", address(s.resolver), address(s.resolver).code.length != 0 ? "deployed" : "to deploy"
        );
        console.log("root resolver now", c.ethRegistry.getResolver(c.rootLabel));
        console.log("signer           ", sc.signer);
        console.log("dictionary sha256");
        console.logBytes32(sc.dictionary);
        for (uint256 i; i < sc.gateways.length; ++i) {
            console.log("gateway          ", sc.gateways[i]);
        }

        // A changed AliasManager has a new CREATE2 address, so the tree it belongs to must be deployed.
        (bool ok, bytes memory ret) = address(t.aliases).staticcall(abi.encodeWithSignature("materialiser()"));
        if (address(t.aliases).code.length == 0 || !ok || ret.length != 32) {
            console.log("BLOCKED: no AliasManager with materialise at this salt. Redeploy the tree first (`run`).");
            console.log("simulating the tree redeploy before the wiring");
            vm.startPrank(operator);
            _deployTree(c, operator);
            vm.stopPrank();
        }
        console.log("calls, in order:");
        console.log(" 1. CREATE2 IndexRoot(operator)");
        console.log(" 2. CREATE2 SearchResolver(tree resolver, alias manager, index root, root name, window, operator)");
        console.log(" 3. SearchResolver.setGateways / setSigner / setDictionary");
        console.log(" 4. AliasManager.setMaterialiser(search resolver)");
        console.log(" 5. ETHRegistry.setResolver(root, search resolver)");
        // Simulated only: nothing is broadcast from this function.
        vm.startPrank(operator);
        _deploySearch(c, operator, sc);
        vm.stopPrank();
        console.log("simulation ok; root resolver after", c.ethRegistry.getResolver(c.rootLabel));
        console.log("materialiser after", t.aliases.materialiser());
    }

    /// @notice The addresses at this salt as `.env` lines, with a resolver per provider label.
    ///         Needs no key and sends nothing: all of them follow from the operator and the salt.
    function addresses(string calldata intentLabel, string[] calldata labels) external view {
        Config memory c = _config();
        address operator = vm.envAddress("ROOT_NAME_OWNER");
        Tree memory t = _tree(c, operator);
        Routing memory r = _routing(c, operator);

        _line("ETHER8_ROOT_REGISTRY", address(t.rootRegistry));
        _line("ETHER8_PROVIDER_REGISTRY", address(t.providerRegistry));
        _line("ETHER8_TITLE_RESOLVER", address(t.resolver));
        _line("ETHER8_ALIAS_MANAGER", address(t.aliases));
        _line("ETHER8_TITLE_AWARDER", address(t.awarder));
        _line(
            string.concat("ETHER8_TITLE_REGISTRY_", _envName(intentLabel)),
            c.factory.predictProxyAddress(operator, _salt(c, "registry", intentLabel))
        );
        for (uint256 i; i < labels.length; ++i) {
            _line(
                string.concat("ETHER8_RESOLVER_", _envName(labels[i])),
                address(_providerResolver(c, operator, labels[i]))
            );
        }
        _line("PROVIDERBOOK_ADDRESS", address(r.providers));
        _line("SCOREBOOK_ADDRESS", address(r.scores));
        _line("ORGANIC_RANKER_ADDRESS", address(r.ranker));
        _printLayers(c, operator);
    }

    function _printLayers(Config memory c, address operator) private view {
        Sponsored memory s = _sponsored(c, operator);
        _line("PROVIDER_NAMES", address(s.names));
        _line("ELIGIBILITY_HOOK", address(s.hook));
        _line("SPONSORED_MARKET", address(s.market));
        Search memory search_ = _search(c, operator);
        _line("INDEX_ROOT", address(search_.index));
        _line("SEARCH_RESOLVER", address(search_.resolver));
    }

    function _line(string memory name, address value) private pure {
        console.log(string.concat(name, "=", vm.toString(value)));
    }

    /// @dev A label as part of a variable name: upper case, with `_` for `-`.
    function _envName(string memory label) private pure returns (string memory) {
        return vm.replace(vm.toUppercase(label), "-", "_");
    }

    function _rootResolver(Config memory c, address operator)
        internal
        view
        override(Ether8Tree, Ether8Search)
        returns (address)
    {
        return super._rootResolver(c, operator);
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
