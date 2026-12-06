// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Compiles the v4 PoolManager (pragma 0.8.26) so tests can deploy it with `deployCode`. It is
// imported, never copied: v4-core is BUSL-1.1 and only ever deployed inside tests.
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
