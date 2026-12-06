// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IDataResolver} from "@ens/contracts/resolvers/profiles/IDataResolver.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {Ensip28Verifier} from "./ensip28/Ensip28Verifier.sol";

/// @notice Who can be probed and ranked. A provider claims its place with its subname, an ENSIP-28
///         consent for its payment address and a bond. The owner can list a provider that has not
///         claimed yet; such a listing ranks, but is marked unclaimed.
/// @dev Providers that share a payment address or a listed account form one cluster. Clusters only
///      ever merge.
contract ProviderBook is Ownable {
    uint256 public constant MAX_PROVIDERS = 32;
    uint256 public constant MAX_PER_INTENT = 16;
    /// @dev Bounds the signature checks of one claim.
    uint256 internal constant MAX_ACCOUNTS = 8;
    uint256 internal constant UNBONDING = 2;

    enum Status {
        None,
        Listed,
        Claimed,
        Delisted
    }

    struct Provider {
        Status status;
        uint64 joinedEpoch;
        uint128 bond;
    }

    IPermissionedRegistry public immutable PROVIDER_REGISTRY;
    uint256 public immutable MIN_BOND;
    uint256 public immutable EPOCH_SECONDS;

    mapping(address provider => Provider) public providerOf;
    mapping(address provider => uint256) public delistedEpochOf;
    /// @dev Listed and claimed providers, in no particular order.
    address[] internal _active;
    /// @dev Members of an intent, in joining order.
    mapping(bytes32 intent => address[]) internal _members;
    /// @dev The intents a provider is in, to leave them all when it is delisted.
    mapping(address provider => bytes32[]) internal _intentsOf;

    mapping(address account => uint256 cluster) internal _clusterOfAccount;
    mapping(uint256 cluster => uint256 parent) internal _parent;
    uint256 internal _clusterCount;

    /// @dev The DNS-encoded name above every provider, `providers.<root>`.
    bytes internal _providersName;

    event Listed(address indexed provider);
    event Claimed(address indexed provider, string label, address indexed payee, uint256 cluster);
    event Delisted(address indexed provider);
    event Joined(address indexed provider, bytes32 indexed intent);

    error NotNameOwner();
    error NoConsent(address account, Ensip28Verifier.Reason reason);
    error PayeeNotListed(address payee);
    error PayeeNotClaimant(address payee);
    error OptedOut(address provider);
    error AlreadyClaimed(address provider);
    error StillBonded();
    error TooManyAccounts();
    error BondTooLow();
    error NotActive(address provider);
    error NotClaimed(address provider);
    error Full();
    error BondTransferFailed();

    constructor(
        IPermissionedRegistry providerRegistry,
        bytes memory providersName,
        uint256 minBond,
        uint256 epochSeconds,
        address owner
    ) Ownable(owner) {
        PROVIDER_REGISTRY = providerRegistry;
        _providersName = providersName;
        MIN_BOND = minBond;
        EPOCH_SECONDS = epochSeconds;
    }

    // Membership

    /// @notice List a provider from the index before it has claimed its entry.
    function list(address provider, string calldata intent) external onlyOwner {
        Status status = providerOf[provider].status;
        // Only its own claim brings back a provider that left.
        if (status == Status.Delisted) revert OptedOut(provider);
        // A claimed provider chooses its intents itself.
        if (status == Status.Claimed) revert AlreadyClaimed(provider);
        _activate(provider, Status.Listed);
        emit Listed(provider);
        _join(provider, intent);
    }

    /// @notice Claim as the owner of `<label>.providers.<root>`. The name's address record is the
    ///         payment address: it must be the caller, which titles are awarded to, and be listed
    ///         in `accounts[<chain>]` with a valid consent.
    ///         Anything sent is added to the bond. Intents it was only listed in are dropped:
    ///         it joins the ones it wants.
    function claim(string calldata label) external payable {
        if (PROVIDER_REGISTRY.getOwner(uint256(keccak256(bytes(label)))) != msg.sender) {
            revert NotNameOwner();
        }
        Provider storage p = providerOf[msg.sender];
        p.bond += uint128(msg.value);
        if (p.bond < MIN_BOND) revert BondTooLow();

        (address payee, address[] memory accounts) = _verifiedAccounts(label);
        if (payee != msg.sender) revert PayeeNotClaimant(payee);
        uint256 cluster = _cluster(msg.sender, 0);
        for (uint256 i; i < accounts.length; ++i) {
            cluster = _cluster(accounts[i], cluster);
        }

        if (p.status == Status.Listed) _leaveIntents(msg.sender);
        _activate(msg.sender, Status.Claimed);
        emit Claimed(msg.sender, label, payee, cluster);
    }

    /// @notice Opt in to an intent.
    function join(string calldata intent) external {
        if (providerOf[msg.sender].status != Status.Claimed) revert NotClaimed(msg.sender);
        _join(msg.sender, intent);
    }

    /// @notice Opt out of everything, at once. The bond stays locked for a while.
    function delist() external {
        _delist(msg.sender);
    }

    function withdrawBond() external {
        Provider storage p = providerOf[msg.sender];
        // forge-lint: disable-next-line(block-timestamp)
        if (p.status != Status.Delisted || block.timestamp / EPOCH_SECONDS <= unbondsAfter(msg.sender)) {
            revert StillBonded();
        }
        uint256 bond = p.bond;
        p.bond = 0;
        (bool ok,) = msg.sender.call{value: bond}("");
        if (!ok) revert BondTransferFailed();
    }

    /// @notice A delisted provider's bond is locked up to the end of this epoch, so that evidence
    ///         against it can still arrive.
    function unbondsAfter(address provider) public view virtual returns (uint256) {
        return delistedEpochOf[provider] + UNBONDING;
    }

    /// @notice Remove an unclaimed listing.
    function unlist(address provider) external onlyOwner {
        if (providerOf[provider].status != Status.Listed) revert NotActive(provider);
        _delist(provider);
    }

    // Views

    function providers() external view returns (address[] memory) {
        return _active;
    }

    /// @notice The members of an intent, in joining order.
    function membersOf(string calldata intent) external view returns (address[] memory) {
        return _members[keccak256(bytes(intent))];
    }

    function isMember(address provider, string calldata intent) external view returns (bool) {
        return _contains(_members[keccak256(bytes(intent))], provider);
    }

    /// @notice The cluster of an account; 0 if it belongs to none.
    function clusterOf(address account) public view returns (uint256) {
        return _find(_clusterOfAccount[account]);
    }

    // Internal

    function _isActive(Status status) internal pure returns (bool) {
        return status == Status.Listed || status == Status.Claimed;
    }

    function _activate(address provider, Status status) internal {
        Provider storage p = providerOf[provider];
        if (!_isActive(p.status)) {
            if (_active.length == MAX_PROVIDERS) revert Full();
            _active.push(provider);
            // forge-lint: disable-next-line(unsafe-typecast,block-timestamp)
            p.joinedEpoch = uint64(block.timestamp / EPOCH_SECONDS);
        }
        p.status = status;
    }

    function _join(address provider, string calldata intent) internal {
        bytes32 key = keccak256(bytes(intent));
        address[] storage members = _members[key];
        if (_contains(members, provider)) return;
        if (members.length == MAX_PER_INTENT) revert Full();
        members.push(provider);
        _intentsOf[provider].push(key);
        emit Joined(provider, key);
    }

    function _contains(address[] storage list_, address account) internal view returns (bool) {
        for (uint256 i; i < list_.length; ++i) {
            if (list_[i] == account) return true;
        }
        return false;
    }

    /// @dev Keeps the others in order, which breaks ties between equal scores.
    function _remove(address[] storage members, address provider) internal {
        uint256 n;
        for (uint256 i; i < members.length; ++i) {
            if (members[i] != provider) members[n++] = members[i];
        }
        while (members.length > n) members.pop();
    }

    function _delist(address provider) internal {
        Provider storage p = providerOf[provider];
        if (!_isActive(p.status)) revert NotActive(provider);
        p.status = Status.Delisted;
        delistedEpochOf[provider] = block.timestamp / EPOCH_SECONDS;
        _remove(_active, provider);
        _leaveIntents(provider);
        emit Delisted(provider);
    }

    function _leaveIntents(address provider) internal {
        bytes32[] storage joined = _intentsOf[provider];
        for (uint256 i; i < joined.length; ++i) {
            _remove(_members[joined[i]], provider);
        }
        delete _intentsOf[provider];
    }

    /// @dev Every account listed for this chain with its consent checked, and the payment address,
    ///      which must be one of them.
    function _verifiedAccounts(string calldata label) internal view returns (address payee, address[] memory accounts) {
        bytes memory name = NameCoder.addLabel(_providersName, label);
        bytes32 node = NameCoder.namehash(name, 0);
        IExtendedResolver resolver = IExtendedResolver(PROVIDER_REGISTRY.getResolver(label));

        payee = abi.decode(resolver.resolve(name, abi.encodeCall(IAddrResolver.addr, (node))), (address));

        string memory key = string.concat("accounts[", Strings.toString(block.chainid), "]");
        bytes memory listed = _data(resolver, name, node, key);
        uint256 count = listed.length / 32;
        if (count > MAX_ACCOUNTS) revert TooManyAccounts();

        accounts = new address[](count);
        bool payeeListed;
        for (uint256 i; i < count; ++i) {
            uint256 word;
            assembly ("memory-safe") {
                word := mload(add(listed, mul(add(i, 1), 32)))
            }
            // ENSIP-28: an address in the low 20 bytes of each word
            // forge-lint: disable-next-line(unsafe-typecast)
            address account = address(uint160(word));
            bytes memory proof = _data(resolver, name, node, string.concat(key, "[", Strings.toHexString(account), "]"));
            Ensip28Verifier.Reason reason = Ensip28Verifier.verify(proof, block.chainid, node, block.chainid, account);
            if (reason != Ensip28Verifier.Reason.None) revert NoConsent(account, reason);
            accounts[i] = account;
            if (account == payee) payeeListed = true;
        }
        if (!payeeListed) revert PayeeNotListed(payee);
    }

    function _data(IExtendedResolver resolver, bytes memory name, bytes32 node, string memory key)
        internal
        view
        returns (bytes memory)
    {
        bytes memory answer = resolver.resolve(name, abi.encodeCall(IDataResolver.data, (node, key)));
        return abi.decode(answer, (bytes));
    }

    /// @dev Puts `account` in `cluster`, merging the cluster it is already in. A `cluster` of 0
    ///      means none yet.
    function _cluster(address account, uint256 cluster) internal returns (uint256) {
        uint256 own = clusterOf(account);
        if (own == 0) {
            if (cluster == 0) cluster = ++_clusterCount;
            _clusterOfAccount[account] = cluster;
        } else if (cluster == 0) {
            cluster = own;
        } else if (own != cluster) {
            _parent[own] = cluster;
        }
        return cluster;
    }

    function _find(uint256 cluster) internal view returns (uint256) {
        while (_parent[cluster] != 0) {
            cluster = _parent[cluster];
        }
        return cluster;
    }
}
