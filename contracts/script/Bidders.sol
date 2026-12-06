// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

/// @dev A provider's bidding account is the account of the agent mnemonic this far past the
///      provider's own index. It sends the provider's bids and bond actions, so that nothing else
///      sends from the key the provider's agent settles with.
uint32 constant BIDDER_BASE = 1000;
