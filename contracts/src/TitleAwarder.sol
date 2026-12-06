// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC1155Holder} from "@openzeppelin/contracts/token/ERC1155/utils/ERC1155Holder.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {IStandardRegistry} from "@ensv2/registry/interfaces/IStandardRegistry.sol";
import {IAddressSetter} from "@ensv2/resolver/interfaces/setters/IAddressSetter.sol";
import {IDataSetter} from "@ensv2/resolver/interfaces/setters/IDataSetter.sol";
import {ITextSetter} from "@ensv2/resolver/interfaces/setters/ITextSetter.sol";
import {AliasManager} from "./AliasManager.sol";

/// @notice Awards the title `<qualifier>.<intent>.<root>` for the current epoch. The title expires
///         at the end of the epoch; the answer is valid until the end of the next one.
/// @dev Writes the routing values in place into the canonical record, so every alias of it follows,
///      and registers the title in the intent's registry.
///      This contract owns the title token, so a provider cannot refuse it or move it; the winning
///      provider is the record's address and the first entry of its weights.
///      Holds the registrar role on each intent registry and the setter roles on the resolver.
///      The owner writes the organic titles and the sponsor only `featured.`, so neither can write
///      the other's answers.
contract TitleAwarder is Ownable, ERC1155Holder {
    uint256 internal constant TOTAL_WEIGHT = 10_000;
    uint256 internal constant MAX_PROVIDERS = 16;
    uint256 internal constant COIN_TYPE_ETH = 60;

    address public immutable RESOLVER;
    /// @notice The registry of the root name, whose labels are the intents.
    IRegistry public immutable ROOT_REGISTRY;
    AliasManager public immutable ALIASES;
    uint64 public immutable EPOCH_SECONDS;

    /// @notice The only account that can write `featured.`; set once.
    address public sponsor;

    bytes internal _rootName;

    event Awarded(bytes32 indexed node, uint64 indexed epoch, address indexed holder);

    error NotReserved(bytes name);
    error InvalidWeights();
    error InvalidProviders();
    error NotSponsor();
    error SponsorAlreadySet();

    constructor(
        address resolver,
        IRegistry rootRegistry,
        AliasManager aliases,
        bytes memory rootName,
        uint64 epochSeconds,
        address owner
    ) Ownable(owner) {
        RESOLVER = resolver;
        ROOT_REGISTRY = rootRegistry;
        ALIASES = aliases;
        _rootName = rootName;
        EPOCH_SECONDS = epochSeconds;
    }

    function setSponsor(address sponsor_) external onlyOwner {
        if (sponsor != address(0)) revert SponsorAlreadySet();
        sponsor = sponsor_;
    }

    /// @notice Award `featured.<intent>`. The parameters are those of `award`; `ranking` says
    ///         whether the weights were sold or are the score-ranked fallback.
    function feature(
        string calldata intent,
        address[] calldata providers,
        uint32[] calldata weights,
        string calldata ranking,
        string calldata rankingRule,
        bool claimed
    ) external {
        if (msg.sender != sponsor) revert NotSponsor();
        _award(intent, "featured", providers, weights, ranking, rankingRule, claimed);
    }

    /// @notice No provider can be featured.
    function clearFeatured(string calldata intent) external {
        if (msg.sender != sponsor) revert NotSponsor();
        _clear(intent, "featured");
    }

    /// @notice Award an organic title. A title can be awarded once per epoch.
    /// @param providers The routed providers in rank order, at most 16 and all different; the first
    ///        one is the winner.
    /// @param weights Their traffic shares in basis points, summing to 10,000.
    /// @param rankingRule The version of the rule that produced the ranking.
    /// @param claimed Whether every routed provider has claimed its listing.
    function award(
        string calldata intent,
        string calldata qualifier,
        address[] calldata providers,
        uint32[] calldata weights,
        string calldata rankingRule,
        bool claimed
    ) external onlyOwner {
        _award(intent, qualifier, providers, weights, "organic", rankingRule, claimed);
    }

    function _award(
        string calldata intent,
        string memory qualifier,
        address[] calldata providers,
        uint32[] calldata weights,
        string memory ranking,
        string calldata rankingRule,
        bool claimed
    ) internal {
        _checkRouting(providers, weights);
        bytes memory name = _canonical(intent, qualifier);

        uint64 epoch = uint64(block.timestamp) / EPOCH_SECONDS;
        address holder = providers[0];

        // No roles: the title cannot be moved or pointed elsewhere.
        IStandardRegistry(address(ROOT_REGISTRY.getSubregistry(intent)))
            .register(qualifier, address(this), IRegistry(address(0)), address(0), 0, (epoch + 1) * EPOCH_SECONDS);

        ITextSetter(RESOLVER).setText(name, "claimed", claimed ? "true" : "false");
        ITextSetter(RESOLVER).setText(name, "ranking", ranking);
        _write(name, holder, abi.encode(providers, weights), rankingRule, epoch);
    }

    /// @notice No provider qualifies: the answer says so and names no provider and no address.
    function clear(string calldata intent, string calldata qualifier) external onlyOwner {
        _clear(intent, qualifier);
    }

    function _clear(string calldata intent, string memory qualifier) internal {
        bytes memory name = _canonical(intent, qualifier);
        uint64 epoch = uint64(block.timestamp) / EPOCH_SECONDS;

        ITextSetter(RESOLVER).setText(name, "status", "unresolved");
        ITextSetter(RESOLVER).setText(name, "epoch", Strings.toString(epoch));
        IDataSetter(RESOLVER).setData(name, "weights", "");
        IDataSetter(RESOLVER).setData(name, "validUntil", abi.encode(_validUntil(epoch)));
        IAddressSetter(RESOLVER).setAddress(name, COIN_TYPE_ETH, "");

        emit Awarded(NameCoder.namehash(name, 0), epoch, address(0));
    }

    /// @dev An answer outlives its title by one epoch, so it stays usable until the next one, which
    ///      can only be written once that epoch has begun.
    function _validUntil(uint64 epoch) internal view returns (uint64) {
        return (epoch + 2) * EPOCH_SECONDS;
    }

    function _canonical(string calldata intent, string memory qualifier) internal view returns (bytes memory name) {
        name = NameCoder.addLabel(NameCoder.addLabel(_rootName, intent), qualifier);
        if (!ALIASES.isCanonical(NameCoder.namehash(name, 0))) revert NotReserved(name);
    }

    /// @dev Writes into the existing canonical record, which keeps its id.
    function _write(bytes memory name, address holder, bytes memory routing, string calldata rankingRule, uint64 epoch)
        internal
    {
        ITextSetter(RESOLVER).setText(name, "status", "live");
        ITextSetter(RESOLVER).setText(name, "rankingRule", rankingRule);
        ITextSetter(RESOLVER).setText(name, "epoch", Strings.toString(epoch));
        IDataSetter(RESOLVER).setData(name, "weights", routing);
        IDataSetter(RESOLVER).setData(name, "validUntil", abi.encode(_validUntil(epoch)));
        IAddressSetter(RESOLVER).setAddress(name, COIN_TYPE_ETH, abi.encodePacked(holder));

        emit Awarded(NameCoder.namehash(name, 0), epoch, holder);
    }

    function _checkRouting(address[] calldata providers, uint32[] calldata weights) internal pure {
        if (providers.length == 0 || providers.length > MAX_PROVIDERS) revert InvalidProviders();
        if (providers.length != weights.length) revert InvalidWeights();
        uint256 total;
        for (uint256 i; i < providers.length; ++i) {
            if (providers[i] == address(0)) revert InvalidProviders();
            for (uint256 j; j < i; ++j) {
                if (providers[j] == providers[i]) revert InvalidProviders();
            }
            total += weights[i];
        }
        if (total != TOTAL_WEIGHT) revert InvalidWeights();
    }
}
