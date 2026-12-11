// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Auth} from "./base/Auth.sol";
import {IAccountFactory} from "./interfaces/IStrike.sol";

/// @title Engine-fee escrow and fee collector (HyperEVM).
/// @notice Holds each position's prepaid engine fee. The fee accrues hourly once the position is open and
/// the unused part returns to the account at settlement. Accrued fees leave in 24 h batches (80% burn, 20% stakers on Elysium).
/// @dev Unaudited, testnet only.
contract FeeEscrowRef is Auth, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Escrow {
        address account;
        uint128 engineFee;
        bool opened;
        bool settled;
    }

    IERC20 public immutable usdc;
    IAccountFactory public factory;

    uint256 public accruedTotal;
    uint256 public batchedTotal;
    uint256 public batchCount;
    mapping(bytes32 => Escrow) public escrows;

    event EngineFeeEscrowed(bytes32 indexed positionId, address indexed account, uint256 engineFee);
    event Accrued(bytes32 indexed positionId, uint256 amount);
    event Refunded(bytes32 indexed positionId, uint256 amount);
    event BatchSent(bytes32 indexed batchId, uint256 amount, bytes32 messageId, uint256 index);

    error NotAccount();
    error WrongState();
    error OverAccrued();

    constructor(address owner_, IERC20 usdc_) Auth(owner_) {
        usdc = usdc_;
    }

    function setFactory(IAccountFactory f) external onlyOwner {
        factory = f;
    }

    modifier onlyPositionAccount(bytes32 positionId) {
        if (escrows[positionId].account != msg.sender) revert NotAccount();
        _;
    }

    function escrow(bytes32 positionId, uint256 engineFee) external nonReentrant {
        if (!factory.isAccount(msg.sender)) revert NotAccount();
        if (escrows[positionId].account != address(0)) revert WrongState();
        usdc.safeTransferFrom(msg.sender, address(this), engineFee);
        escrows[positionId] = Escrow(msg.sender, uint128(engineFee), false, false);
        emit EngineFeeEscrowed(positionId, msg.sender, engineFee);
    }

    function confirmOpen(bytes32 positionId) external nonReentrant onlyPositionAccount(positionId) {
        Escrow storage e = escrows[positionId];
        if (e.opened || e.settled) revert WrongState();
        e.opened = true;
    }

    function settleFee(bytes32 positionId, uint256 accrued) external nonReentrant onlyPositionAccount(positionId) returns (uint256 refund) {
        Escrow storage e = escrows[positionId];
        if (e.settled) revert WrongState();
        if (accrued > e.engineFee) revert OverAccrued();
        e.settled = true;
        accruedTotal += accrued;
        refund = uint256(e.engineFee) - accrued;
        if (refund > 0) usdc.safeTransfer(msg.sender, refund);
        emit Accrued(positionId, accrued);
        emit Refunded(positionId, refund);
    }

    function refundFailedOpen(bytes32 positionId) external nonReentrant onlyPositionAccount(positionId) returns (uint256 refund) {
        Escrow storage e = escrows[positionId];
        if (e.settled || e.opened) revert WrongState();
        e.settled = true;
        refund = e.engineFee;
        if (refund > 0) usdc.safeTransfer(msg.sender, refund);
        emit Refunded(positionId, refund);
    }

    /// @notice Sends accrued fees to the collector (the operator bridges them to Elysium on testnet).
    function batch(bytes32 batchId) external nonReentrant onlyOperator returns (uint256 amount) {
        amount = accruedTotal - batchedTotal;
        batchedTotal = accruedTotal;
        batchCount += 1;
        if (amount > 0) usdc.safeTransfer(msg.sender, amount);
        emit BatchSent(batchId, amount, keccak256(abi.encode(block.chainid, address(this), batchId)), batchCount);
    }
}
