// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title tSTRIKE — test token standing in for STRIKE on Elysium testnet.
/// @notice Fixed supply of 1,000,000,000 tokens (18 decimals), mirroring a LaunchCraft launch. No mint function.
/// @dev Unaudited, testnet only.
contract TestStrike is ERC20, ERC20Burnable {
    constructor(address recipient) ERC20("Test STRIKE", "tSTRIKE") {
        _mint(recipient, 1_000_000_000 ether);
    }
}
