// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

/// @notice What the router reads from the sponsored market.
interface IFeatured {
    /// @notice The last epoch `featured.<intent>` was written for.
    function awardedEpoch(bytes32 intent) external view returns (uint64);

    /// @notice What the current epoch's `featured.<intent>` was written from: the unit holders'
    ///         weights if `sold`, otherwise the score ranking.
    function featured(string calldata intent)
        external
        view
        returns (bool sold, address[] memory providers, uint32[] memory weights);
}
