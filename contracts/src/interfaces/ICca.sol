// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

// The parts of the continuous clearing auction and its eligibility hook used here. Declared rather
// than imported: the auction needs another compiler version than the ENSv2 contracts.

struct AuctionParameters {
    address currency;
    address tokensRecipient;
    address fundsRecipient;
    uint64 startBlock;
    uint64 endBlock;
    uint64 claimBlock;
    uint256 tickSpacing;
    address validationHook;
    uint256 floorPrice;
    uint128 requiredCurrencyRaised;
    bytes auctionStepsData;
}

interface IAuctionFactory {
    function create(address token, uint256 amount, bytes calldata configData, bytes32 salt) external returns (address);
}

interface IAuction {
    function onTokensReceived() external;
    function checkpoint() external;
    function isGraduated() external view returns (bool);
    function claimBlock() external view returns (uint64);
    function sweepCurrency() external;
    function sweepUnsoldTokens() external;
    function sweepUnsoldTokensBlock() external view returns (uint256);
    function totalCleared() external view returns (uint256);
}

interface IEligibilityHook {
    struct Rules {
        string intent;
        uint64 scoreEpoch;
        uint64 probationEpochs;
        uint128 cap;
        uint128 minBid;
    }

    function register(address auction, Rules calldata rules) external;
    function committedBy(address auction, address provider) external view returns (uint128 amount, uint128 firstBid);
}
