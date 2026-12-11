// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Auth} from "./base/Auth.sol";

/// @title Test USDC — 6-decimal mock USDC for STRIKE testnets.
/// @notice Minted by the faucet and by the operator key; holds no value.
/// @dev Unaudited, testnet only.
contract TestUSDC is ERC20, Auth {
    mapping(address => bool) public isMinter;

    event MinterSet(address indexed minter, bool enabled);

    error NotMinter();

    constructor(address owner_) ERC20("Test USDC", "tUSDC") Auth(owner_) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function setMinter(address minter, bool enabled) external onlyOwner {
        isMinter[minter] = enabled;
        emit MinterSet(minter, enabled);
    }

    function mint(address to, uint256 amount) external {
        if (!isMinter[msg.sender] && msg.sender != owner) revert NotMinter();
        _mint(to, amount);
    }
}
