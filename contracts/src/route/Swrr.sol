// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice Smooth weighted round-robin over a routing set of at most 16 members, exactly as
///         `Ether8.Swrr.step` and `pick` in `lean/Ether8/Swrr.lean` define it.
///
/// A member with weight 0 is not live: it neither accrues nor wins, and its credit stays as it
/// is. The hook passes a frozen member (DC14) as weight 0, which is how the Lean traces model a
/// removed member. On each order every member gains its weight; the live member allowed by the
/// order with the largest `credit + weight` wins, the lowest index on a tie, and loses the total
/// weight. An order that allows nobody changes nothing.
///
/// @dev Weights are packed 16 bits per member into one word and credits 64 bits per member into
///      four words, member `i` in the lowest bits first.
library Swrr {
    uint256 internal constant MAX_MEMBERS = 16;
    /// @dev Allows every member: M5 orders carry no buyer-side constraint (DC27-k).
    uint256 internal constant ALL = type(uint256).max;

    /// @notice Lean `pick`: the live, allowed member with the largest `credit + weight`, the
    ///         lowest index on a tie.
    /// @dev Unchecked: weights are below 2^16 and credits within 64 bits (`storeCredits`), so
    ///      no sum here comes near 2^255.
    function pick(uint256[] memory w, int256[] memory c, uint256 allowed)
        internal
        pure
        returns (bool found, uint256 winner)
    {
        unchecked {
            int256 best;
            uint256 n = w.length;
            for (uint256 k; k < n; ++k) {
                uint256 wk = w[k];
                if (wk == 0 || (allowed >> k) & 1 == 0) continue;
                // forge-lint: disable-next-line(unsafe-typecast)
                int256 key = c[k] + int256(wk);
                // a later member replaces the leader only with a strictly larger key
                if (!found || best < key) {
                    found = true;
                    winner = k;
                    best = key;
                }
            }
        }
    }

    /// @notice Lean `step`, in place on `c`. Returns whether anyone won, and who.
    function step(uint256[] memory w, int256[] memory c, uint256 allowed)
        internal
        pure
        returns (bool found, uint256 winner)
    {
        (found, winner) = pick(w, c, allowed);
        if (!found) return (false, 0);
        unchecked {
            int256 total;
            uint256 n = w.length;
            for (uint256 i; i < n; ++i) {
                // forge-lint: disable-next-line(unsafe-typecast)
                int256 wi = int256(w[i]);
                total += wi;
                c[i] += wi;
            }
            c[winner] -= total;
        }
    }

    /// @notice The weights of the first `n` members, with the members in `inactive` set to 0.
    function weights(uint256 packed, uint256 n, uint256 inactive) internal pure returns (uint256[] memory w) {
        w = new uint256[](n);
        unchecked {
            for (uint256 i; i < n; ++i) {
                if ((inactive >> i) & 1 == 0) w[i] = (packed >> (16 * i)) & 0xffff;
            }
        }
    }

    function loadCredits(uint256[4] storage packed, uint256 n) internal view returns (int256[] memory c) {
        c = new int256[](n);
        unchecked {
            uint256 word;
            for (uint256 i; i < n; ++i) {
                if (i & 3 == 0) word = packed[i >> 2];
                // forge-lint: disable-next-line(unsafe-typecast)
                c[i] = int64(uint64(word >> (64 * (i & 3))));
            }
        }
    }

    /// @dev Reverts if a credit leaves the 64-bit range, which takes about 2^49 orders.
    function storeCredits(uint256[4] storage packed, int256[] memory c) internal {
        unchecked {
            uint256 word;
            uint256 n = c.length;
            for (uint256 i; i < n; ++i) {
                word |= uint256(uint64(SafeCast.toInt64(c[i]))) << (64 * (i & 3));
                if (i & 3 == 3 || i == n - 1) {
                    packed[i >> 2] = word;
                    word = 0;
                }
            }
        }
    }

    /// @notice The selection proof of an order: the hash of the credits before it.
    function proof(int256[] memory c) internal pure returns (bytes32 h) {
        // the same bytes as `keccak256(abi.encodePacked(c))`, without the copy
        assembly ("memory-safe") {
            h := keccak256(add(c, 0x20), mul(mload(c), 0x20))
        }
    }
}
