// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ScoreBook} from "./ScoreBook.sol";

/// @notice Shares of the routed traffic of one intent for one epoch, sold in an auction. A holder
///         weighs what it held, times how long it held it, up to the start of that epoch. Units
///         bought in the auction count as held from their issue, whenever they are claimed, so
///         claiming first buys nothing.
/// @dev Only providers that meet the score floor can receive units from another holder, so units
///      cannot leave the eligible set. What the auction sends out is not gated: a bidder that has
///      since fallen below the floor still claims, and scores keep it out of the routing.
contract RoutingUnits is ERC20 {
    struct Holding {
        uint192 weight;
        uint64 since;
    }

    ScoreBook public immutable SCORES;
    /// @notice The account that created the units and funds the auction.
    address public immutable ISSUER;
    /// @notice Holding counts from the issue of the units to here, the start of the epoch they are for.
    uint64 public immutable ISSUED;
    uint64 public immutable CUTOFF;

    address public auction;
    string public intent;

    mapping(address account => Holding) internal _holdings;

    error NotIssuer();
    error AlreadyFunded();
    error NotEligible(address account);

    constructor(ScoreBook scores, string memory intent_, uint64 cutoff, uint256 supply)
        ERC20("Ether8 routing units", "E8U")
    {
        SCORES = scores;
        ISSUER = msg.sender;
        ISSUED = uint64(block.timestamp);
        CUTOFF = cutoff;
        intent = intent_;
        _mint(msg.sender, supply);
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Send the whole supply to the auction that sells it.
    function fund(address auction_) external {
        if (msg.sender != ISSUER) revert NotIssuer();
        if (auction != address(0)) revert AlreadyFunded();
        auction = auction_;
        _transfer(msg.sender, auction_, totalSupply());
    }

    /// @notice The units `account` held, integrated over the seconds it held them before `CUTOFF`.
    function weightOf(address account) public view returns (uint256) {
        Holding storage holding = _holdings[account];
        return holding.weight + balanceOf(account) * _heldSince(holding.since);
    }

    function _heldSince(uint64 since) internal view returns (uint256) {
        // forge-lint: disable-next-line(block-timestamp)
        uint256 until = block.timestamp < CUTOFF ? block.timestamp : CUTOFF;
        return until > since ? until - since : 0;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (
            from != address(0) && from != auction && from != ISSUER && !SCORES.eligible(to, intent, SCORES.lastClosed())
        ) revert NotEligible(to);
        _checkpoint(from);
        _checkpoint(to);
        super._update(from, to, value);
        // what the auction sends out was the receiver's all along
        if (from == auction && from != address(0)) {
            // forge-lint: disable-next-line(unsafe-typecast)
            _holdings[to].weight += uint192(value * _heldSince(ISSUED));
        }
    }

    function _checkpoint(address account) internal {
        // a supply of 128 bits times a time of 32 bits fits
        // forge-lint: disable-next-line(unsafe-typecast)
        _holdings[account] = Holding(uint192(weightOf(account)), uint64(block.timestamp));
    }
}
