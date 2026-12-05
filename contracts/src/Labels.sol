// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

/// @notice The label rule of the name tree: `[a-z0-9-]` only, and no `--` in the third and fourth
///         places, which excludes punycode lookalikes.
library Labels {
    function isPlain(bytes memory label) internal pure returns (bool) {
        if (label.length == 0) return false;
        for (uint256 i; i < label.length; ++i) {
            bytes1 c = label[i];
            if (!((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "-")) return false;
        }
        return label.length < 4 || label[2] != "-" || label[3] != "-";
    }
}
