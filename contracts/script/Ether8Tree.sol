// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {CommonBase} from "forge-std/Base.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IVerifiableFactory} from "@ensdomains/verifiable-factory/IVerifiableFactory.sol";
import {IEACGrantInitializable, Grant} from "@ensv2/access-control/interfaces/IEACGrantInitializable.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {IPermissionedResolver} from "@ensv2/resolver/interfaces/IPermissionedResolver.sol";
import {IPermissionedResolverInitializable} from "@ensv2/resolver/interfaces/IPermissionedResolverInitializable.sol";
import {IAddressSetter} from "@ensv2/resolver/interfaces/setters/IAddressSetter.sol";
import {IDataSetter} from "@ensv2/resolver/interfaces/setters/IDataSetter.sol";
import {ITextSetter} from "@ensv2/resolver/interfaces/setters/ITextSetter.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {AliasManager} from "../src/AliasManager.sol";
import {Labels} from "../src/Labels.sol";
import {TitleAwarder} from "../src/TitleAwarder.sol";

interface IIdentityRegistry {
    function register(string calldata agentURI) external returns (uint256 agentId);
    function balanceOf(address owner) external view returns (uint256);
    function ownerOf(uint256 agentId) external view returns (address);
}

/// @notice Builds the Ether8 name tree on the deployed ENSv2 contracts. Every function is safe to
///         run again, and sends its transactions as whoever the caller is broadcasting as.
/// @dev All addresses follow from the operator and the salt, so no address needs to be saved.
abstract contract Ether8Tree is CommonBase {
    uint256 internal constant COIN_TYPE_ETH = 60;
    uint64 internal constant NO_EXPIRY = type(uint64).max;
    string internal constant PROVIDERS = "providers";
    /// @dev The published dictionary: the qualifiers and their aliases, and the dictionary's hash.
    string internal constant DICTIONARY_FILE = "../packages/names/dictionary.json";
    /// @dev What lets the operator grant text and address keys on a provider's resolver.
    uint256 internal constant PROVIDER_ADMIN_ROLES =
        PermissionedResolverLib.ROLE_SET_TEXT_ADMIN | PermissionedResolverLib.ROLE_SET_ADDRESS_ADMIN;

    struct Config {
        IPermissionedRegistry ethRegistry;
        IVerifiableFactory factory;
        address userRegistryImpl;
        address resolverImpl;
        address identityRegistry;
        address usdc;
        string rootLabel;
        string domain;
        string salt;
        uint64 epochSeconds;
    }

    struct Tree {
        IPermissionedRegistry rootRegistry;
        IPermissionedRegistry providerRegistry;
        IPermissionedResolver resolver;
        AliasManager aliases;
        TitleAwarder awarder;
    }

    error StaleDeployment(address resolver);
    error DeployFailed(address expected);
    error InvalidLabel(string label);

    function _config() internal view returns (Config memory) {
        return Config({
            ethRegistry: IPermissionedRegistry(vm.envAddress("ENSV2_ETH_REGISTRY")),
            factory: IVerifiableFactory(vm.envAddress("ENS_VERIFIABLE_FACTORY")),
            userRegistryImpl: vm.envAddress("ENS_USER_REGISTRY_IMPL"),
            resolverImpl: vm.envAddress("ENS_PERMISSIONED_RESOLVER_IMPL"),
            identityRegistry: vm.envAddress("ERC8004_IDENTITY_REGISTRY"),
            usdc: vm.envAddress("USDC_SEPOLIA"),
            rootLabel: vm.envString("ROOT_LABEL"),
            domain: vm.envString("PUBLIC_DOMAIN"),
            salt: vm.envOr("ENS_TREE_SALT", string("ether8-v2")),
            epochSeconds: uint64(vm.envUint("EPOCH_SECONDS"))
        });
    }

    // Names

    function _rootName(Config memory c) internal pure returns (string memory) {
        return string.concat(c.rootLabel, ".eth");
    }

    /// @dev DNS-encodes a name given relative to the root.
    function _dns(Config memory c, string memory relative) internal pure returns (bytes memory) {
        return NameCoder.encode(string.concat(relative, ".", _rootName(c)));
    }

    function _node(Config memory c, string memory relative) internal pure returns (bytes32) {
        return NameCoder.namehash(_dns(c, relative), 0);
    }

    function _providerName(string memory label) internal pure returns (string memory) {
        return string.concat(label, ".", PROVIDERS);
    }

    // Addresses

    function _salt(Config memory c, string memory kind, string memory label) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(c.salt, kind, label)));
    }

    function _tree(Config memory c, address operator) internal view returns (Tree memory t) {
        t.rootRegistry = IPermissionedRegistry(c.factory.predictProxyAddress(operator, _salt(c, "registry", "")));
        t.providerRegistry =
            IPermissionedRegistry(c.factory.predictProxyAddress(operator, _salt(c, "registry", PROVIDERS)));
        t.resolver = IPermissionedResolver(c.factory.predictProxyAddress(operator, _salt(c, "resolver", "")));
        t.aliases = AliasManager(_create2Address(c, _aliasManagerCode(c, t, operator)));
        t.awarder = TitleAwarder(_create2Address(c, _titleAwarderCode(c, t, operator)));
    }

    function _aliasManagerCode(Config memory c, Tree memory t, address operator) private pure returns (bytes memory) {
        return abi.encodePacked(
            type(AliasManager).creationCode, abi.encode(t.resolver, NameCoder.encode(_rootName(c)), operator)
        );
    }

    function _titleAwarderCode(Config memory c, Tree memory t, address operator) private pure returns (bytes memory) {
        return abi.encodePacked(
            type(TitleAwarder).creationCode,
            abi.encode(t.resolver, t.rootRegistry, t.aliases, NameCoder.encode(_rootName(c)), c.epochSeconds, operator)
        );
    }

    function _create2Address(Config memory c, bytes memory initCode) internal pure returns (address) {
        return vm.computeCreate2Address(keccak256(bytes(c.salt)), keccak256(initCode), CREATE2_FACTORY);
    }

    function _create2(Config memory c, bytes memory initCode) internal {
        address expected = _create2Address(c, initCode);
        if (expected.code.length != 0) return;
        (bool ok,) = CREATE2_FACTORY.call(abi.encodePacked(keccak256(bytes(c.salt)), initCode));
        if (!ok || expected.code.length == 0) revert DeployFailed(expected);
    }

    function _proxy(Config memory c, address operator, address implementation, uint256 salt, bytes memory initData)
        private
        returns (address proxy)
    {
        proxy = c.factory.predictProxyAddress(operator, salt);
        if (proxy.code.length == 0) c.factory.deployProxy(implementation, salt, initData);
    }

    function _registry(Config memory c, address operator, string memory label, Grant memory grant)
        private
        returns (IPermissionedRegistry)
    {
        Grant[] memory grants = new Grant[](1);
        grants[0] = grant;
        return IPermissionedRegistry(
            _proxy(
                c,
                operator,
                c.userRegistryImpl,
                _salt(c, "registry", label),
                abi.encodeCall(IEACGrantInitializable.initialize, (grants))
            )
        );
    }

    /// @dev Registers a permanent label with no token roles, if it is free.
    function _registerOnce(
        IPermissionedRegistry registry,
        string memory label,
        address owner,
        IRegistry subregistry,
        address resolver
    ) private {
        if (registry.getState(uint256(keccak256(bytes(label)))).status == IPermissionedRegistry.Status.AVAILABLE) {
            registry.register(label, owner, subregistry, resolver, 0, NO_EXPIRY);
        }
    }

    // Tree

    function _deployTree(Config memory c, address operator) internal returns (Tree memory t) {
        t = _tree(c, operator);

        _registry(c, operator, "", Grant(operator, RegistryRolesLib.ROLE_REGISTRAR));
        // The operator manages the fleet, and can later hand that to another contract.
        uint256 fleet = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER;
        _registry(c, operator, PROVIDERS, Grant(operator, fleet | (fleet << 128)));

        _deployTitleResolver(c, operator, t);
        _create2(c, _aliasManagerCode(c, t, operator));
        _create2(c, _titleAwarderCode(c, t, operator));

        _registerOnce(t.rootRegistry, PROVIDERS, operator, t.providerRegistry, address(0));

        uint256 rootId = uint256(keccak256(bytes(c.rootLabel)));
        if (c.ethRegistry.getSubregistry(c.rootLabel) != t.rootRegistry) {
            c.ethRegistry.setSubregistry(rootId, t.rootRegistry);
        }
        address rootResolver = _rootResolver(c, operator);
        if (c.ethRegistry.getResolver(c.rootLabel) != rootResolver) {
            c.ethRegistry.setResolver(rootId, rootResolver);
        }
    }

    /// @dev The resolver of the root name: the tree's resolver, unless a layer in front of it exists.
    function _rootResolver(Config memory c, address operator) internal view virtual returns (address) {
        return address(_tree(c, operator).resolver);
    }

    /// @dev Only the two contracts get roles, so no account can write the tree's records directly.
    ///      The default record is written here: it has a status and a search pointer, no address.
    function _deployTitleResolver(Config memory c, address operator, Tree memory t) private {
        uint256 linker = PermissionedResolverLib.ROLE_LINK | PermissionedResolverLib.ROLE_SET_TEXT;
        uint256 writer = PermissionedResolverLib.ROLE_SET_TEXT | PermissionedResolverLib.ROLE_SET_DATA
            | PermissionedResolverLib.ROLE_SET_ADDRESS;
        Grant[] memory grants = new Grant[](2);
        grants[0] = Grant(address(t.aliases), linker);
        grants[1] = Grant(address(t.awarder), writer);

        bytes memory defaultName = hex"00";
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(ITextSetter.setText, (defaultName, "status", "unresolved"));
        calls[1] = abi.encodeCall(ITextSetter.setText, (defaultName, "search", string.concat("https://", c.domain)));

        _proxy(
            c,
            operator,
            c.resolverImpl,
            _salt(c, "resolver", ""),
            abi.encodeCall(IPermissionedResolverInitializable.initialize, (grants, calls))
        );
        // An existing proxy keeps its first grants. If the contracts changed, use a new salt.
        if (
            !t.resolver.hasRootRoles(linker, address(t.aliases)) || !t.resolver.hasRootRoles(writer, address(t.awarder))
        ) revert StaleDeployment(address(t.resolver));
    }

    // Intents and aliases

    /// @dev Creates the intent's title registry and reserves `<qualifier>.<intent>`. Adding `best`
    ///      also points the bare intent at it.
    function _addIntent(Config memory c, address operator, string memory intent, string memory qualifier) internal {
        Tree memory t = _tree(c, operator);
        IPermissionedRegistry titles =
            _registry(c, operator, intent, Grant(address(t.awarder), RegistryRolesLib.ROLE_REGISTRAR));
        _registerOnce(t.rootRegistry, intent, operator, titles, address(0));

        string memory canonical = string.concat(qualifier, ".", intent);
        if (!t.aliases.isCanonical(_node(c, canonical))) t.aliases.reserve(_dns(c, canonical));
        // Only the organic default: a bare intent never answers with another qualifier.
        if (keccak256(bytes(qualifier)) == keccak256("best")) {
            _linkAlias(c, operator, intent, canonical);
        }
    }

    function _linkAlias(Config memory c, address operator, string memory aliasName, string memory canonical) internal {
        Tree memory t = _tree(c, operator);
        bytes32 canonicalNode = _node(c, canonical);
        uint256 recordId = t.resolver.getRecordId(canonicalNode);
        if (recordId == 0 || t.resolver.getRecordId(_node(c, aliasName)) != recordId) {
            t.aliases.link(_dns(c, aliasName), canonicalNode);
        }
    }

    // Providers

    function _providerResolver(Config memory c, address operator, string memory label)
        internal
        view
        returns (IPermissionedResolver)
    {
        return IPermissionedResolver(c.factory.predictProxyAddress(operator, _salt(c, "resolver", label)));
    }

    /// @dev Gives the provider its own resolver and name. The provider can write its agent records
    ///      and any data record there; `parent` and `settings` stay with the operator.
    function _spawnProvider(Config memory c, address operator, string memory label, address provider)
        internal
        returns (IPermissionedResolver resolver)
    {
        if (!Labels.isPlain(bytes(label))) revert InvalidLabel(label);
        Tree memory t = _tree(c, operator);
        bytes memory name = _dns(c, _providerName(label));

        Grant[] memory grants = new Grant[](2);
        // Admin roles only for text and address: the operator grants per key, including to itself.
        grants[0] = Grant(operator, PROVIDER_ADMIN_ROLES);
        grants[1] = Grant(provider, PermissionedResolverLib.ROLE_SET_DATA);
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodeCall(ITextSetter.setText, (name, "parent", string.concat(PROVIDERS, ".", _rootName(c))));
        resolver = IPermissionedResolver(
            _proxy(
                c,
                operator,
                c.resolverImpl,
                _salt(c, "resolver", label),
                abi.encodeCall(IPermissionedResolverInitializable.initialize, (grants, calls))
            )
        );

        // The label already has a resolver for another account.
        if (!resolver.hasRootRoles(PermissionedResolverLib.ROLE_SET_DATA, provider)) {
            revert StaleDeployment(address(resolver));
        }

        // A sealed resolver already has its grants and takes no more.
        if (resolver.hasRootRoles(PROVIDER_ADMIN_ROLES, operator)) {
            _grantText(resolver, name, "parent", operator);
            _grantText(resolver, name, "settings", operator);
            _grantText(resolver, name, "agent-context", provider);
            _grantText(resolver, name, "agent-endpoint[mcp]", provider);
            _grantText(resolver, name, "agent-endpoint[a2a]", provider);
            _grantText(resolver, name, "agent-endpoint[web]", provider);
            resolver.grantSetterRoles(abi.encodeCall(IAddressSetter.setAddress, (name, COIN_TYPE_ETH, "")), provider);
        }

        _registerOnce(t.providerRegistry, label, provider, IRegistry(address(0)), address(resolver));
    }

    function _grantText(IPermissionedResolver resolver, bytes memory name, string memory key, address account)
        internal
    {
        resolver.grantSetterRoles(abi.encodeCall(ITextSetter.setText, (name, key, "")), account);
    }

    /// @dev Grants the provider the key that links its agent registration, then gives up the
    ///      operator's admin roles. From then on only the provider can write its agent records and
    ///      address; a new key or agent id needs a new resolver.
    function _sealProvider(Config memory c, address operator, string memory label, address provider, uint256 agentId)
        internal
    {
        IPermissionedResolver resolver = _providerResolver(c, operator, label);
        if (!resolver.hasRootRoles(PROVIDER_ADMIN_ROLES, operator)) return;
        _grantText(resolver, _dns(c, _providerName(label)), _registrationKey(c, agentId), provider);
        resolver.revokeRootRoles(PROVIDER_ADMIN_ROLES, operator);
    }

    /// @dev Sent by the provider. Its ERC-8004 registration names its ENS name.
    function _registerAgent(Config memory c, string memory label) internal returns (uint256) {
        string memory json = string.concat(
            '{"type":"https://eips.ethereum.org/EIPS/eip-8004#registration-v1","name":"',
            label,
            '","services":[{"name":"ENS","endpoint":"',
            string.concat(_providerName(label), ".", _rootName(c)),
            '","version":"v1"},{"name":"MCP","endpoint":"',
            _endpoint(c, label),
            '"}]}'
        );
        return IIdentityRegistry(c.identityRegistry)
            .register(string.concat("data:application/json;base64,", vm.toBase64(bytes(json))));
    }

    function _endpoint(Config memory c, string memory label) internal pure returns (string memory) {
        return string.concat("https://", c.domain, "/agents/", label, "/mcp");
    }

    /// @dev The ENSIP-25 key that links a name to its ERC-8004 registration.
    function _registrationKey(Config memory c, uint256 agentId) internal view returns (string memory) {
        return string.concat(
            "agent-registration[", vm.toString(_erc7930(c.identityRegistry)), "][", vm.toString(agentId), "]"
        );
    }

    /// @dev ERC-7930 interoperable address of `account` on this EVM chain.
    function _erc7930(address account) internal view returns (bytes memory) {
        uint256 length;
        for (uint256 id = block.chainid; id != 0; id >>= 8) {
            ++length;
        }
        bytes memory chain = new bytes(length);
        for (uint256 i; i < length; ++i) {
            chain[i] = bytes1(uint8(block.chainid >> (8 * (length - 1 - i))));
        }
        // version 1, chain type eip155; a chain id is at most 32 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        return abi.encodePacked(bytes4(0x00010000), uint8(length), chain, uint8(20), account);
    }

    /// @dev Sent by the provider, after the operator sealed its resolver.
    function _writeProviderRecords(
        Config memory c,
        address operator,
        string memory label,
        address provider,
        uint256 agentId
    ) internal {
        address resolver = address(_providerResolver(c, operator, label));
        bytes memory name = _dns(c, _providerName(label));
        ITextSetter(resolver).setText(name, "agent-context", string.concat("Ether8 provider ", label));
        ITextSetter(resolver).setText(name, "agent-endpoint[mcp]", _endpoint(c, label));
        ITextSetter(resolver).setText(name, _registrationKey(c, agentId), "1");
        IDataSetter(resolver).setData(name, "payment-preference", _erc7930(c.usdc));
        IAddressSetter(resolver).setAddress(name, COIN_TYPE_ETH, abi.encodePacked(provider));
    }
}
