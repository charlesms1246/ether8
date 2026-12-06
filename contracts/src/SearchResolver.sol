// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {OffchainLookup} from "@ens/contracts/ccipRead/EIP3668.sol";
import {ResolverFeatures} from "@ens/contracts/resolvers/ResolverFeatures.sol";
import {IDataResolver} from "@ens/contracts/resolvers/profiles/IDataResolver.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IERC7996} from "@ens/contracts/utils/IERC7996.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import {IPermissionedResolver} from "@ensv2/resolver/interfaces/IPermissionedResolver.sol";
import {AliasManager} from "./AliasManager.sol";
import {IndexRoot} from "./IndexRoot.sol";
import {Labels} from "./Labels.sol";

/// @notice The root's resolver: search as resolution (ENSIP-10 + EIP-3668).
///         A name with a record (canonical or alias) is answered on chain from the tree's resolver.
///         Any other searchable name goes to the search gateway, whose answer is either "no match"
///         (the default record: unresolved, no address) or a match to a canonical name, which is
///         answered with that name's records only if:
///         - the gateway's signer signed it for this query, under the pinned dictionary, unexpired;
///         - a live index entry for the canonical intent is in the latest committed index root, or
///           in one of the `COMMIT_WINDOW` commitments before it;
///         - the canonical name is reserved and its record is live and still valid.
///         `materialise` makes a checked match permanent: the name is linked on chain and needs no
///         gateway from then on.
///
///         Trust model, stated plainly: **the gateway signer alone chooses which reserved, live name
///         a query maps to**, sponsored names included. Nothing on chain ties the query to the
///         canonical name it is answered with. The Merkle proof only shows that the chosen intent has
///         a live entry in the committed catalogue (anyone can get an entry listed); it does not
///         secure the match. What the checks do bound: the answer is signed by the configured key for
///         these exact query bytes, it is a reserved canonical name that is live now, and it was made
///         under the pinned dictionary, so anyone can rerun the published matcher on the query and
///         show a wrong mapping. Clients must show the `canonical` record and re-resolve that name
///         before paying.
contract SearchResolver is Ownable, ERC165, IExtendedResolver, IERC7996 {
    /// @dev Index entry statuses are ordered: listed (0) < live (1) < routable (2).
    uint8 public constant STATUS_LIVE = 1;

    /// @notice A gateway answer. An empty `canonical` means no match; nothing else is read then.
    struct Match {
        bytes canonical; // DNS-encoded `<qualifier>.<intent>.<root>`
        uint64 epoch; // index epoch the proof is against
        string intent; // leaf fields
        string endpoint;
        uint8 status;
        bytes32 entryHash;
        bytes32[] proof;
        bytes32 dictionary; // sha256 of the dictionary the match was made with
        uint64 expires; // unix seconds
        bytes signature; // gateway signer over `matchDigest`
    }

    IPermissionedResolver public immutable RESOLVER;
    AliasManager public immutable ALIASES;
    IndexRoot public immutable INDEX;
    bytes32 public immutable ROOT_NODE;
    /// @notice How many commitments a proof may lag the latest one. Counted in commitments, not
    ///         epochs, because the index is committed once per crawl.
    uint256 public immutable COMMIT_WINDOW;

    address public signer;
    bytes32 public dictionary;
    string[] internal _gateways;

    event GatewaysSet(string[] urls);
    event SignerSet(address signer);
    event DictionarySet(bytes32 dictionary);
    event Materialised(bytes32 indexed node, bytes32 indexed canonicalNode, uint64 epoch, bytes32 entryHash);

    error NoMatch();
    error MatchExpired(uint64 expires);
    error DictionaryMismatch(bytes32 dictionary);
    error BadSignature();
    error InvalidCanonical(bytes canonical);
    error StaleEpoch(uint64 epoch, uint64 latest);
    error NotRoutable(uint8 status);
    error InvalidProof();
    error NotLive(bytes canonical);

    constructor(
        IPermissionedResolver resolver,
        AliasManager aliases,
        IndexRoot index,
        bytes memory rootName,
        uint256 commitWindow,
        address owner
    ) Ownable(owner) {
        RESOLVER = resolver;
        ALIASES = aliases;
        INDEX = index;
        ROOT_NODE = NameCoder.namehash(rootName, 0);
        COMMIT_WINDOW = commitWindow;
    }

    // Configuration. Search is off until gateways, a signer and a dictionary are all set.

    function setGateways(string[] memory urls) external onlyOwner {
        _gateways = urls;
        emit GatewaysSet(urls);
    }

    function setSigner(address account) external onlyOwner {
        signer = account;
        emit SignerSet(account);
    }

    function setDictionary(bytes32 hash) external onlyOwner {
        dictionary = hash;
        emit DictionarySet(hash);
    }

    function gateways() external view returns (string[] memory) {
        return _gateways;
    }

    // Resolution

    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(IExtendedResolver).interfaceId || interfaceId == type(IERC7996).interfaceId
            || super.supportsInterface(interfaceId);
    }

    /// @dev Calls are forwarded whole, so a multicall is answered like any other call.
    function supportsFeature(bytes4 feature) external pure returns (bool) {
        return feature == ResolverFeatures.RESOLVE_MULTICALL;
    }

    /// @inheritdoc IExtendedResolver
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        if (RESOLVER.getRecordId(NameCoder.namehash(name, 0)) != 0 || !_searchable(name)) {
            return _forward(name, data);
        }
        revert OffchainLookup(
            address(this),
            _gateways,
            abi.encodeCall(IExtendedResolver.resolve, (name, data)),
            this.resolveCallback.selector,
            abi.encode(name, data)
        );
    }

    /// @notice EIP-3668 callback. `response` is an ABI-encoded `Match`.
    function resolveCallback(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
        (bytes memory name, bytes memory data) = abi.decode(extraData, (bytes, bytes));
        Match memory m = abi.decode(response, (Match));
        if (m.canonical.length == 0) return _forward(name, data);
        _check(name, m);
        return _forward(m.canonical, data);
    }

    /// @notice Link `name` on chain to the canonical name a gateway matched it to. Anyone can submit
    ///         the gateway's answer; it is checked exactly as in `resolveCallback`.
    function materialise(bytes calldata name, bytes calldata response) external {
        Match memory m = abi.decode(response, (Match));
        if (m.canonical.length == 0) revert NoMatch();
        bytes32 canonicalNode = _check(name, m);
        ALIASES.materialise(name, canonicalNode);
        emit Materialised(NameCoder.namehash(name, 0), canonicalNode, m.epoch, m.entryHash);
    }

    /// @notice What the gateway signer signs: EIP-191 version 0x00 with this contract as validator.
    function matchDigest(bytes memory query, Match memory m) public view returns (bytes32) {
        bytes32 body = keccak256(
            abi.encode(
                block.chainid,
                keccak256(query),
                keccak256(m.canonical),
                m.epoch,
                leafOf(m.intent, m.endpoint, m.status, m.entryHash),
                m.dictionary,
                m.expires
            )
        );
        return keccak256(abi.encodePacked(hex"1900", address(this), body));
    }

    /// @notice The index leaf, as committed by `IndexRoot`.
    function leafOf(string memory intent, string memory endpoint, uint8 status, bytes32 entryHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(bytes.concat(keccak256(abi.encode(intent, endpoint, status, entryHash))));
    }

    // Internal

    /// @dev Checks a match for `query` and returns the canonical node.
    function _check(bytes memory query, Match memory m) internal view returns (bytes32 canonicalNode) {
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > m.expires) revert MatchExpired(m.expires);
        if (m.dictionary == bytes32(0) || m.dictionary != dictionary) revert DictionaryMismatch(m.dictionary);
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(matchDigest(query, m), m.signature);
        if (err != ECDSA.RecoverError.NoError || recovered == address(0) || recovered != signer) revert BadSignature();

        canonicalNode = _canonicalNode(m.canonical, m.intent);

        uint64 latest = INDEX.lastEpoch();
        uint64 epoch = latest;
        for (uint256 lag; epoch != m.epoch; ++lag) {
            if (lag == COMMIT_WINDOW || epoch == 0) revert StaleEpoch(m.epoch, latest);
            epoch = INDEX.previousOf(epoch);
        }
        if (m.status < STATUS_LIVE) revert NotRoutable(m.status);
        bytes32 root = INDEX.rootOf(m.epoch);
        bytes32 leaf = leafOf(m.intent, m.endpoint, m.status, m.entryHash);
        if (root == bytes32(0) || !MerkleProof.verify(m.proof, root, leaf)) revert InvalidProof();

        if (!ALIASES.isCanonical(canonicalNode) || !_isLive(m.canonical, canonicalNode)) revert NotLive(m.canonical);
    }

    /// @dev The canonical name must be `<qualifier>.<intent>.<root>`, with the proven intent.
    function _canonicalNode(bytes memory canonical, string memory intent) internal view returns (bytes32) {
        (bool matched,,, uint256 rootOffset) = NameCoder.matchSuffix(canonical, 0, ROOT_NODE);
        if (!matched || rootOffset == 0) revert InvalidCanonical(canonical);
        (string memory qualifier, uint256 next) = NameCoder.extractLabel(canonical, 0);
        (string memory label, uint256 end) = NameCoder.extractLabel(canonical, next);
        if (
            end != rootOffset || !Labels.isPlain(bytes(qualifier)) || !Labels.isPlain(bytes(label))
                || keccak256(bytes(label)) != keccak256(bytes(intent))
        ) revert InvalidCanonical(canonical);
        return NameCoder.namehash(canonical, 0);
    }

    /// @dev The same rule a client applies: `status` is live and `validUntil` is in the future.
    function _isLive(bytes memory canonical, bytes32 node) internal view returns (bool) {
        bytes memory status = _forward(canonical, abi.encodeCall(ITextResolver.text, (node, "status")));
        if (keccak256(abi.decode(status, (bytes))) != keccak256("live")) return false;
        bytes memory validUntil =
            abi.decode(_forward(canonical, abi.encodeCall(IDataResolver.data, (node, "validUntil"))), (bytes));
        // forge-lint: disable-next-line(block-timestamp)
        return validUntil.length == 32 && abi.decode(validUntil, (uint256)) > block.timestamp;
    }

    /// @dev One or two plain labels below the root; anything else is never sent to the gateway.
    function _searchable(bytes calldata name) internal view returns (bool) {
        if (_gateways.length == 0 || signer == address(0) || dictionary == bytes32(0)) return false;
        (bool matched,,, uint256 rootOffset) = NameCoder.matchSuffix(name, 0, ROOT_NODE);
        if (!matched || rootOffset == 0) return false;
        uint256 labels;
        for (uint256 offset; offset < rootOffset;) {
            string memory label;
            (label, offset) = NameCoder.extractLabel(name, offset);
            if (!Labels.isPlain(bytes(label)) || ++labels > 2) return false;
        }
        return true;
    }

    function _forward(bytes memory name, bytes memory data) internal view returns (bytes memory) {
        return IExtendedResolver(address(RESOLVER)).resolve(name, data);
    }
}
