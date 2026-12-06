// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {HookMiner} from "@uniswap/v4-hooks/utils/HookMiner.sol";
import {AliasManager} from "../src/AliasManager.sol";
import {IFeatured} from "../src/interfaces/IFeatured.sol";
import {OrganicRanker} from "../src/OrganicRanker.sol";
import {ScoreBook} from "../src/ScoreBook.sol";
import {RouteHook} from "../src/route/RouteHook.sol";
import {TicketFactory} from "../src/route/Ticket.sol";

/// @notice Deploys RouteHook on Sepolia and opens the `swap-eth-usd` pool, and its sponsored pool
///         when `SPONSORED_MARKET` is set:
///         forge build && forge script script/DeployRouteHook.s.sol:DeployRouteHook \
///           --rpc-url sepolia --broadcast --slow --skip-simulation
/// @dev Steps: the `RouteSync` library through the CREATE2 deployer (a fixed salt, so a rerun
///      finds it), the `TicketFactory`, then the hook at a mined address whose low bits are its
///      permissions. The hook's creation code is read from the build artifact and linked to the
///      library here, so the salt is mined against exactly the code that is deployed. Owner and
///      treasury are the deployer. Addresses come from the environment; nothing is hard-coded
///      but the CREATE2 deployer, which is the same on every chain.
contract DeployRouteHook is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 internal constant LIBRARY_SALT = keccak256("ether8 RouteSync v1");
    string internal constant LIBRARY = "src/route/RouteSync.sol:RouteSync";
    string internal constant INTENT = "swap-eth-usd";

    uint160 internal constant FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
        | Hooks.BEFORE_SWAP_FLAG | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.BEFORE_DONATE_FLAG;

    // The first rule set of `swap-eth-usd`, in Sepolia test USDC (6 decimals).
    /// @dev 0.01 USDC per call: small enough for test wallets to buy many tickets. DC27-l asks
    ///      that the price exceed a provider's `deliver` gas cost (about 40k gas with the base
    ///      transaction); on Sepolia gas is worthless, so this holds here, and a mainnet rule
    ///      must be priced against real gas.
    uint40 internal constant PRICE = 10_000;
    /// @dev 0.001 USDC, 10% of the price. Must be non-zero (DC4-c): every attacker order routed
    ///      to someone else costs at least this.
    uint40 internal constant FEE = 1000;
    /// @dev Two minutes to deliver: the provider agents answer in seconds.
    uint32 internal constant DELIVERY_WINDOW = 120;
    /// @dev Ten minutes to dispute or co-sign after delivery, long enough for a buyer agent to
    ///      check the answer, short enough for the demo to show `claimAfterWindow`.
    uint24 internal constant CHALLENGE_WINDOW = 600;
    /// @dev 0.1 USDC: ten non-delivery penalties of price plus fee. Small, because the deployer
    ///      holds 51 test USDC and each provider has to post it.
    uint64 internal constant PROVIDER_BOND = 100_000;
    /// @dev A quote request is a few hundred bytes.
    uint32 internal constant MAX_REQUEST_BYTES = 1024;

    error Create2Failed();
    error WrongAddress(address expected, address deployed);

    function run() external returns (RouteHook hook) {
        uint256 key = _deployerKey();
        address deployer = vm.addr(key);

        vm.startBroadcast(key);
        address library_ = _deployLibrary();
        TicketFactory tickets = new TicketFactory();
        hook = _deployHook(library_, _args(tickets, deployer));
        hook.setRule(INTENT, PRICE, FEE, DELIVERY_WINDOW, CHALLENGE_WINDOW, PROVIDER_BOND, MAX_REQUEST_BYTES);
        hook.createPool(INTENT);
        // with a sponsored market, also the pool that routes `featured.<intent>`
        if (address(hook.MARKET()) != address(0)) {
            string memory featured = string.concat("featured.", INTENT);
            hook.setRule(featured, PRICE, FEE, DELIVERY_WINDOW, CHALLENGE_WINDOW, PROVIDER_BOND, MAX_REQUEST_BYTES);
            hook.createPool(featured);
        }
        vm.stopBroadcast();

        console.log(string.concat("ROUTE_SYNC_LIBRARY=", vm.toString(library_)));
        console.log(string.concat("TICKET_FACTORY=", vm.toString(address(tickets))));
        console.log(string.concat("ROUTE_HOOK=", vm.toString(address(hook))));
        console.log("rule v1 active from epoch", hook.ruleOf(INTENT, 1).activeFrom);
    }

    // The provider agent sends from the same keys while this runs, so each step is one transaction,
    // which `redeploy.sh` repeats if the key's nonce moved under it.

    /// @notice Give the provider at `index` of the agent mnemonic the USDC for its bonds, from the
    ///         deployer, if it holds too little.
    function fundBonds(uint32 index) external {
        IERC20 usdc = IERC20(vm.envAddress("USDC_SEPOLIA"));
        address provider = vm.addr(_providerKey(index));
        uint256 held = usdc.balanceOf(provider);
        uint256 needed = _bonds();
        if (held >= needed) return;
        vm.startBroadcast(_deployerKey());
        require(usdc.transfer(provider, needed - held), "USDC transfer failed");
        vm.stopBroadcast();
    }

    /// @notice Let `ROUTE_HOOK` take the provider's bonds.
    function approveBonds(uint32 index) external {
        vm.startBroadcast(_providerKey(index));
        IERC20(vm.envAddress("USDC_SEPOLIA")).approve(vm.envAddress("ROUTE_HOOK"), _bonds());
        vm.stopBroadcast();
    }

    /// @notice Opt the provider in to rule version 1 of `pool`, topping its bond up from the USDC it
    ///         approved.
    function optIn(uint32 index, string calldata pool) external {
        vm.startBroadcast(_providerKey(index));
        RouteHook(vm.envAddress("ROUTE_HOOK")).optIn(pool, 1);
        vm.stopBroadcast();
    }

    /// @dev What a provider bonds in the pools of the hook: one each.
    function _bonds() internal view returns (uint256) {
        bool sponsored = address(RouteHook(vm.envAddress("ROUTE_HOOK")).MARKET()) != address(0);
        return (sponsored ? 2 : 1) * uint256(PROVIDER_BOND);
    }

    function _providerKey(uint32 index) internal view returns (uint256) {
        return vm.deriveKey(vm.envString("AGENT_MNEMONIC"), index);
    }

    /// @dev As `Ether8.s.sol` reads it: accepted with or without the 0x prefix.
    function _deployerKey() internal view returns (uint256) {
        string memory hexKey = vm.envString("DEPLOYER_PRIVATE_KEY");
        if (bytes(hexKey).length == 64) hexKey = string.concat("0x", hexKey);
        return vm.parseUint(hexKey);
    }

    /// @dev The hook's constructor arguments, from the environment.
    function _args(TicketFactory tickets, address deployer) internal view returns (bytes memory) {
        return abi.encode(
            IPoolManager(vm.envAddress("V4_POOL_MANAGER")),
            Currency.wrap(vm.envAddress("USDC_SEPOLIA")),
            AliasManager(vm.envAddress("ETHER8_ALIAS_MANAGER")),
            ScoreBook(vm.envAddress("SCOREBOOK_ADDRESS")),
            OrganicRanker(vm.envAddress("ORGANIC_RANKER_ADDRESS")),
            IFeatured(vm.envOr("SPONSORED_MARKET", address(0))),
            tickets,
            deployer,
            deployer
        );
    }

    function _deployHook(address library_, bytes memory args) internal returns (RouteHook hook) {
        bytes memory code = linkedHookCode(library_);
        (address mined, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, code, args);
        hook = RouteHook(_create2(salt, abi.encodePacked(code, args)));
        if (address(hook) != mined) revert WrongAddress(mined, address(hook));
    }

    /// @notice RouteHook's creation code from the build artifact, linked to `library_`.
    function linkedHookCode(address library_) public view returns (bytes memory) {
        string memory artifact = vm.readFile(string.concat(vm.projectRoot(), "/out/RouteHook.sol/RouteHook.json"));
        string memory code = vm.parseJsonString(artifact, ".bytecode.object");
        string memory placeholder = string.concat("__$", _hashPrefix(LIBRARY), "$__");
        string memory addr = vm.replace(vm.toLowercase(vm.toString(library_)), "0x", "");
        return vm.parseBytes(vm.replace(code, placeholder, addr));
    }

    function _deployLibrary() internal returns (address library_) {
        bytes memory code = vm.getCode(LIBRARY);
        library_ = vm.computeCreate2Address(LIBRARY_SALT, keccak256(code), CREATE2_DEPLOYER);
        if (library_.code.length == 0) _create2(LIBRARY_SALT, code);
    }

    function _create2(bytes32 salt, bytes memory initCode) internal returns (address deployed) {
        (bool ok, bytes memory ret) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
        if (!ok || ret.length != 20) revert Create2Failed();
        // the deployer returns exactly the 20-byte address
        // forge-lint: disable-next-line(unsafe-typecast)
        deployed = address(bytes20(ret));
    }

    /// @dev Solidity's library placeholder: the first 34 hex digits of the hash of the
    ///      fully qualified library name.
    function _hashPrefix(string memory name) internal pure returns (string memory) {
        bytes memory hexHash = bytes(vm.toString(keccak256(bytes(name))));
        bytes memory prefix = new bytes(34);
        for (uint256 i; i < 34; ++i) {
            prefix[i] = hexHash[i + 2];
        }
        return string(prefix);
    }
}
