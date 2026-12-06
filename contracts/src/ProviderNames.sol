// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";

/// @notice Tells the eligibility hook which provider name an account holds now.
contract ProviderNames {
    IPermissionedRegistry public immutable PROVIDER_REGISTRY;

    /// @dev The DNS-encoded name above every provider, `providers.<root>`.
    bytes internal _providersName;

    constructor(IPermissionedRegistry providerRegistry, bytes memory providersName) {
        PROVIDER_REGISTRY = providerRegistry;
        _providersName = providersName;
    }

    /// @notice The resolver, namehash and DNS-encoded name of `<label>.providers.<root>`, all empty
    ///         unless `owner` holds that name: an expired or unregistered name has no owner.
    function liveProvider(address owner, string calldata label)
        external
        view
        returns (address resolver, bytes32 node, bytes memory name)
    {
        if (owner == address(0) || PROVIDER_REGISTRY.getOwner(uint256(keccak256(bytes(label)))) != owner) {
            return (address(0), 0, "");
        }
        name = NameCoder.addLabel(_providersName, label);
        return (PROVIDER_REGISTRY.getResolver(label), NameCoder.namehash(name, 0), name);
    }
}
