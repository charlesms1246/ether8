// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {AliasManager} from "../../../src/AliasManager.sol";
import {IFeatured} from "../../../src/interfaces/IFeatured.sol";
import {OrganicRanker} from "../../../src/OrganicRanker.sol";
import {ScoreBook} from "../../../src/ScoreBook.sol";
import {RouteHook} from "../../../src/route/RouteHook.sol";
import {TicketFactory} from "../../../src/route/Ticket.sol";
import {DeployRouteHook} from "../../../script/DeployRouteHook.s.sol";

/// @dev Stand-ins with the deployed contracts' signatures, so a snapshot can be taken at once on
///      a fork: the live scores are under the floor and the live ranker publishes on its own
///      schedule.
contract FixtureScores {
    uint32 public constant EPOCH_SECONDS = 300;
    address public immutable PROVIDERS;
    uint64 public currentEpoch = 100;

    constructor(address providers) {
        PROVIDERS = providers;
    }

    function setEpoch(uint64 epoch) external {
        currentEpoch = epoch;
    }

    function eligible(address, string calldata, uint64) external pure returns (bool) {
        return true;
    }
}

contract FixtureAliases {
    bytes32 public constant ROOT_NODE = keccak256("ether8 buyer fixture root");
    mapping(bytes32 node => bool) public isCanonical;

    function reserve(bytes32 node) external {
        isCanonical[node] = true;
    }
}

contract FixtureProviders {
    function clusterOf(address) external pure returns (uint256) {
        return 0;
    }
}

contract FixtureRanker {
    mapping(bytes32 intent => uint64) public publishedEpoch;
    address[] internal _providers;
    uint32[] internal _weights;

    function publish(bytes32 intent, uint64 epoch, address[] calldata providers, uint32[] calldata weights) external {
        publishedEpoch[intent] = epoch;
        _providers = providers;
        _weights = weights;
    }

    function rank(string calldata, uint64) external view returns (address[] memory, uint32[] memory) {
        return (_providers, _weights);
    }
}

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @notice For `packages/sdk`'s buyer test, on an anvil fork of Sepolia only: deploys RouteHook
///         the way `DeployRouteHook` does, against the deployed PoolManager and USDC and the
///         stand-ins above, sets the deploy script's rule, opts one provider in and takes the
///         snapshot. Prints `HOOK <address>`.
///         forge script test/route/fixtures/BuyerFixture.s.sol:BuyerFixture --sig "fixture()" \
///           --rpc-url http://127.0.0.1:<port> --broadcast
/// @dev Keys come from FIXTURE_DEPLOYER_KEY and FIXTURE_PROVIDER_KEY (anvil's test keys).
contract BuyerFixture is DeployRouteHook {
    struct ExactOutputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountOut;
        uint128 amountInMaximum;
        bytes hookData;
    }

    function fixture() external {
        uint256 deployerKey = vm.envUint("FIXTURE_DEPLOYER_KEY");
        uint256 providerKey = vm.envUint("FIXTURE_PROVIDER_KEY");

        vm.startBroadcast(deployerKey);
        (RouteHook hook, FixtureScores scores, FixtureRanker ranker) = _deployAll(vm.addr(deployerKey));
        // the rule is in force two epochs later; the ranking names the one provider
        scores.setEpoch(scores.currentEpoch() + 2);
        address[] memory ranked = new address[](1);
        ranked[0] = vm.addr(providerKey);
        uint32[] memory weights = new uint32[](1);
        weights[0] = 10_000;
        ranker.publish(keccak256(bytes(INTENT)), scores.currentEpoch(), ranked, weights);
        vm.stopBroadcast();

        address usdc = vm.envAddress("USDC_SEPOLIA");
        vm.startBroadcast(providerKey);
        _buyUsdc(usdc, uint128(PROVIDER_BOND) * 2);
        IERC20(usdc).approve(address(hook), type(uint256).max);
        hook.optIn(INTENT, 1);
        vm.stopBroadcast();

        vm.startBroadcast(deployerKey);
        hook.sync(INTENT);
        vm.stopBroadcast();

        console.log("HOOK", address(hook));
    }

    function _deployAll(address deployer)
        internal
        returns (RouteHook hook, FixtureScores scores, FixtureRanker ranker)
    {
        scores = new FixtureScores(address(new FixtureProviders()));
        ranker = new FixtureRanker();
        FixtureAliases aliases = new FixtureAliases();
        bytes32 intentNode = keccak256(abi.encode(aliases.ROOT_NODE(), keccak256(bytes(INTENT))));
        aliases.reserve(keccak256(abi.encode(intentNode, keccak256("best"))));

        address library_ = _deployLibrary();
        bytes memory args = abi.encode(
            IPoolManager(vm.envAddress("V4_POOL_MANAGER")),
            Currency.wrap(vm.envAddress("USDC_SEPOLIA")),
            AliasManager(address(aliases)),
            ScoreBook(address(scores)),
            OrganicRanker(address(ranker)),
            // no sponsored market: the fixture routes the organic pool only
            IFeatured(address(0)),
            new TicketFactory(),
            deployer,
            deployer
        );
        hook = _deployHook(library_, args);
        hook.setRule(INTENT, PRICE, FEE, DELIVERY_WINDOW, CHALLENGE_WINDOW, PROVIDER_BOND, MAX_REQUEST_BYTES);
        hook.createPool(INTENT);
    }

    /// @dev Exactly `amount` USDC for ETH, on the hookless ETH/USDC pool (fee 500).
    function _buyUsdc(address usdc, uint128 amount) internal {
        PoolKey memory key = PoolKey(Currency.wrap(address(0)), Currency.wrap(usdc), 500, 10, IHooks(address(0)));
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactOutputSingleParams(key, true, amount, 0.01 ether, ""));
        params[1] = abi.encode(Currency.wrap(address(0)), uint256(0.01 ether));
        params[2] = abi.encode(Currency.wrap(usdc), uint256(amount));
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(
            abi.encodePacked(uint8(Actions.SWAP_EXACT_OUT_SINGLE), uint8(Actions.SETTLE_ALL), uint8(Actions.TAKE_ALL)),
            params
        );
        inputs[1] = abi.encode(address(0), address(1), uint256(0));
        IUniversalRouter(vm.envAddress("UNIVERSAL_ROUTER")).execute{value: 0.01 ether}(
            abi.encodePacked(uint8(0x10), uint8(0x04)), inputs, block.timestamp + 600
        );
    }
}
