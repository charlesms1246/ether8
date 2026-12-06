// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

/// @notice Turns the strengths of providers into traffic weights in basis points.
library Weights {
    uint256 internal constant TOTAL = 10_000;

    /// @notice Each member gets the rounded-down share of its power, and the remainder goes to the
    ///         highest, the earliest member on a tie. The result is ordered by weight, earlier members
    ///         first among equals, and leaves out those with no share.
    function split(address[] memory members, uint256[] memory power)
        internal
        pure
        returns (address[] memory providers, uint32[] memory weights)
    {
        uint256 total;
        uint256 top;
        for (uint256 i; i < members.length; ++i) {
            total += power[i];
            if (power[i] > power[top]) top = i;
        }
        if (total == 0) return (new address[](0), new uint32[](0));

        uint256[] memory share = new uint256[](members.length);
        uint256 remainder = TOTAL;
        for (uint256 i; i < members.length; ++i) {
            share[i] = TOTAL * power[i] / total;
            remainder -= share[i];
        }
        share[top] += remainder;

        providers = new address[](members.length);
        weights = new uint32[](members.length);
        uint256 n;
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
}
