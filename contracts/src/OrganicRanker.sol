// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {ProviderBook} from "./ProviderBook.sol";
import {ScoreBook} from "./ScoreBook.sol";
import {TitleAwarder} from "./TitleAwarder.sol";

/// @notice Turns the scores of the last closed epoch into the organic answers of an intent for the
///         current epoch: `best`, `cheapest` and `second`.
/// @dev It owns the `TitleAwarder` and has no owner itself, so scores alone decide organic titles.
///      It reads no auction state.
contract OrganicRanker {
    uint256 internal constant TOTAL_WEIGHT = 10_000;

    TitleAwarder public immutable AWARDER;
    ScoreBook public immutable SCORES;
    ProviderBook public immutable PROVIDERS;
    /// @dev The exponent applied to scores: higher favours the best provider more.
    uint256 public immutable SHARPNESS;

    string public ruleVersion;
    mapping(bytes32 intent => uint64) public publishedEpoch;

    /// @notice The weights now in force. Routing state that depends on them starts over here.
    event Published(bytes32 indexed intent, uint64 indexed epoch, address[] providers, uint32[] weights);

    error AlreadyPublished();
    error ScoresNotReady();
    error InvalidSharpness();

    constructor(TitleAwarder awarder, ScoreBook scores, uint256 sharpness, string memory version) {
        if (sharpness == 0 || sharpness > 8) revert InvalidSharpness();
        AWARDER = awarder;
        SCORES = scores;
        PROVIDERS = scores.PROVIDERS();
        SHARPNESS = sharpness;
        ruleVersion = version;
    }

    /// @notice Publish the answers of `intent` for the current epoch. Anyone may call it, once per
    ///         epoch, after the previous epoch was closed in the score book.
    function close(string calldata intent) external {
        uint64 epoch = SCORES.currentEpoch();
        bytes32 key = keccak256(bytes(intent));
        if (publishedEpoch[key] == epoch) revert AlreadyPublished();
        if (SCORES.lastClosed() < epoch - 1) revert ScoresNotReady();
        publishedEpoch[key] = epoch;

        (address[] memory providers, uint32[] memory weights) = rank(intent, epoch - 1);
        emit Published(key, epoch, providers, weights);

        if (providers.length == 0) {
            AWARDER.clear(intent, "best");
            AWARDER.clear(intent, "cheapest");
            AWARDER.clear(intent, "second");
            return;
        }

        bool claimed = true;
        for (uint256 i; i < providers.length; ++i) {
            claimed = claimed && _isClaimed(providers[i]);
        }
        AWARDER.award(intent, "best", providers, weights, ruleVersion, claimed);
        // Every routed provider serves at one price, so the cheapest ranking is the same pool.
        AWARDER.award(intent, "cheapest", providers, weights, string.concat(ruleVersion, ";uniform-price"), claimed);

        if (providers.length < 2) {
            AWARDER.clear(intent, "second");
            return;
        }
        address[] memory runnerUp = new address[](1);
        uint32[] memory all = new uint32[](1);
        runnerUp[0] = providers[1];
        // forge-lint: disable-next-line(unsafe-typecast)
        all[0] = uint32(TOTAL_WEIGHT);
        AWARDER.award(intent, "second", runnerUp, all, ruleVersion, _isClaimed(providers[1]));
    }

    /// @notice The weights, in basis points and best first, that the scores of `scoreEpoch` give.
    ///         Each provider gets the rounded-down share of `score ^ SHARPNESS`, and the remainder
    ///         goes to the highest, the earliest member on a tie. A cluster counts as its best
    ///         member alone.
    function rank(string calldata intent, uint64 scoreEpoch)
        public
        view
        returns (address[] memory providers, uint32[] memory weights)
    {
        address[] memory members = PROVIDERS.membersOf(intent);
        uint256[] memory power = _power(members, scoreEpoch);

        uint256 total;
        uint256 top;
        for (uint256 i; i < members.length; ++i) {
            total += power[i];
            if (power[i] > power[top]) top = i;
        }
        if (total == 0) return (new address[](0), new uint32[](0));

        uint256[] memory share = new uint256[](members.length);
        uint256 remainder = TOTAL_WEIGHT;
        for (uint256 i; i < members.length; ++i) {
            share[i] = TOTAL_WEIGHT * power[i] / total;
            remainder -= share[i];
        }
        share[top] += remainder;

        providers = new address[](members.length);
        weights = new uint32[](members.length);
        uint256 n;
        // Insertion by weight keeps earlier members ahead of equal later ones.
        for (uint256 i; i < members.length; ++i) {
            if (share[i] == 0) continue;
            uint256 j = n++;
            for (; j > 0 && weights[j - 1] < share[i]; --j) {
                providers[j] = providers[j - 1];
                weights[j] = weights[j - 1];
            }
            providers[j] = members[i];
            // a share is at most 10,000
            // forge-lint: disable-next-line(unsafe-typecast)
            weights[j] = uint32(share[i]);
        }
        assembly ("memory-safe") {
            mstore(providers, n)
            mstore(weights, n)
        }
    }

    function _power(address[] memory members, uint64 scoreEpoch) internal view returns (uint256[] memory power) {
        power = new uint256[](members.length);
        uint256[] memory cluster = new uint256[](members.length);
        uint16 floor = SCORES.FLOOR();
        for (uint256 i; i < members.length; ++i) {
            (uint16 score, bool known) = SCORES.scoreOf(members[i], scoreEpoch);
            if (!known || score < floor) continue;
            power[i] = uint256(score) ** SHARPNESS;
            cluster[i] = PROVIDERS.clusterOf(members[i]);
            if (cluster[i] == 0) continue;
            for (uint256 j; j < i; ++j) {
                if (cluster[j] != cluster[i] || power[j] == 0) continue;
                if (power[i] > power[j]) power[j] = 0;
                else power[i] = 0;
            }
        }
    }

    function _isClaimed(address provider) internal view returns (bool) {
        (ProviderBook.Status status,,) = PROVIDERS.providerOf(provider);
        return status == ProviderBook.Status.Claimed;
    }
}
