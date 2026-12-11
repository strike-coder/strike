// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Auth} from "./base/Auth.sol";
import {IAccountFactory} from "./interfaces/IStrike.sol";

/// @title Simulated counterparty pool (sim engine mode only).
/// @notice Pays simulated hedge profit to a position account at settlement and receives simulated losses.
/// @dev Unaudited, testnet only. Never deployed in protocol modes, where P&L comes from HyperCore.
contract SimLiquidity is Auth {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    IAccountFactory public factory;

    event Paid(address indexed account, uint256 amount);

    error NotAccount();

    constructor(address owner_, IERC20 usdc_) Auth(owner_) {
        usdc = usdc_;
    }

    function setFactory(IAccountFactory f) external onlyOwner {
        factory = f;
    }

    function pay(uint256 amount) external {
        if (!factory.isAccount(msg.sender)) revert NotAccount();
        usdc.safeTransfer(msg.sender, amount);
        emit Paid(msg.sender, amount);
    }

    function sweep(address to, uint256 amount) external onlyOwner {
        usdc.safeTransfer(to, amount);
    }
}
