// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAuctionFactory, IEligibilityHook} from "../src/interfaces/ICca.sol";
import {ProviderNames} from "../src/ProviderNames.sol";
import {SponsoredMarket} from "../src/SponsoredMarket.sol";
import {Ether8Routing} from "./Ether8Routing.sol";

/// @notice Adds the sponsored side: units sold in an auction behind the eligibility hook, and the
///         market that writes `featured.<intent>`.
abstract contract Ether8Sponsored is Ether8Routing {
    /// @dev Half of the proceeds to the probers, half to the buyers' rebate.
    uint256 internal constant PROBER_SHARE = 5000;

    struct Sponsored {
        ProviderNames names;
        IEligibilityHook hook;
        SponsoredMarket market;
    }

    function _sponsored(Config memory c, address operator) internal view returns (Sponsored memory s) {
        s.names = ProviderNames(_create2Address(c, _namesCode(c, operator)));
        s.hook = IEligibilityHook(_create2Address(c, _hookCode(c, operator)));
        s.market = SponsoredMarket(_create2Address(c, _marketCode(c, operator)));
    }

    function _namesCode(Config memory c, address operator) private view returns (bytes memory) {
        return abi.encodePacked(
            type(ProviderNames).creationCode, abi.encode(_tree(c, operator).providerRegistry, _dns(c, PROVIDERS))
        );
    }

    /// @dev Deployed owned by the operator, which then hands it to the market.
    function _hookCode(Config memory c, address operator) private view returns (bytes memory) {
        Routing memory r = _routing(c, operator);
        return abi.encodePacked(
            vm.getCode("EligibilityHook.sol:EligibilityHook"),
            abi.encode(_create2Address(c, _namesCode(c, operator)), r.scores, r.providers, operator)
        );
    }

    function _marketCode(Config memory c, address operator) private view returns (bytes memory) {
        return abi.encodePacked(
            type(SponsoredMarket).creationCode,
            abi.encode(
                IAuctionFactory(vm.envAddress("CCA_FACTORY")),
                IERC20(c.usdc),
                _create2Address(c, _hookCode(c, operator)),
                _tree(c, operator).awarder,
                _routing(c, operator).ranker,
                vm.envOr("PROBER_POOL", operator),
                vm.envOr("REBATE_POOL", operator),
                PROBER_SHARE,
                operator
            )
        );
    }

    /// @dev The awarder takes its sponsor before routing hands it to the ranker.
    function _sponsor(Config memory c, address operator) internal view virtual override returns (address) {
        return _create2Address(c, _marketCode(c, operator));
    }

    /// @dev Call after `_deployRouting`, which already set the market as the awarder's sponsor.
    function _deploySponsored(Config memory c, address operator) internal returns (Sponsored memory s) {
        s = _sponsored(c, operator);
        _create2(c, _namesCode(c, operator));
        _create2(c, _hookCode(c, operator));
        _create2(c, _marketCode(c, operator));

        Ownable hook = Ownable(address(s.hook));
        if (hook.owner() == operator) hook.transferOwnership(address(s.market));
        if (hook.owner() != address(s.market) || _tree(c, operator).awarder.sponsor() != address(s.market)) {
            revert StaleDeployment(address(s.market));
        }
    }
}
