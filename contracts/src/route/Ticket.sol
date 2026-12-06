// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice The receipt a buyer gets for one order of an intent. One ticket is one call of the
///         intent's unit of service. Nothing depends on its balance and it is never burned: the
///         provider checks the order, not the ticket (DC27-f).
contract Ticket is ERC20 {
    /// @notice The only minter: the hook whose pool sells it.
    address public immutable HOOK;

    error NotHook();

    constructor(string memory name_, address hook) ERC20(name_, "E8T") {
        HOOK = hook;
    }

    function decimals() public pure override returns (uint8) {
        return 0;
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != HOOK) revert NotHook();
        _mint(to, amount);
    }
}

/// @notice Deploys tickets for `RouteHook`, which keeps its own code under the size limit.
///         A ticket's minter is whoever asked for it, so tickets made for anyone else are
///         worthless to the hook: it only sells the ones it asked for.
contract TicketFactory {
    function deploy(string calldata name) external returns (Ticket) {
        return new Ticket(name, msg.sender);
    }
}
