// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Interfaces shared by the STRIKE testnet reference contracts (PRD section 13).

interface IMintable {
    function mint(address to, uint256 amount) external;
}

interface IStakingRewards {
    function notifyRewards(uint8 stream, uint256 amount, uint256 duration) external;
}

struct Quote {
    bytes32 positionId;
    address owner;
    address account;
    uint32 market;
    bool isCall;
    /// @dev USD price with 8 decimals.
    uint256 strike;
    uint64 expiry;
    /// @dev All USDC amounts in 6-decimal base units.
    uint256 budget;
    uint256 deposit;
    uint256 engineFee;
    bytes32 reservationNonce;
    uint64 deadline;
    /// @dev keccak256 of the full off-chain quote document (model detail, cost lines, versions).
    bytes32 quoteDigest;
}

interface IAccountFactory {
    function isAccount(address a) external view returns (bool);
    function canOperate(address who) external view returns (bool);
    function usdc() external view returns (address);
    function escrow() external view returns (address);
    function liquidity() external view returns (address);
    function consumeQuote(Quote calldata q, bytes calldata sig) external returns (bytes32 digest);
    function recordAuthorized(Quote calldata q, bytes32 digest) external;
    function recordOpened(uint256 e0) external;
    function recordCloseRequested() external;
    function recordSettled(uint256 finalEquity, uint8 reason, uint256 feeRefund) external;
    function recordOpenFailed() external;
    function recordWithdrawn(uint256 amount) external;
}

interface IFeeEscrow {
    function escrow(bytes32 positionId, uint256 engineFee) external;
    function confirmOpen(bytes32 positionId) external;
    function settleFee(bytes32 positionId, uint256 accrued) external returns (uint256 refund);
    function refundFailedOpen(bytes32 positionId) external returns (uint256 refund);
}

interface ISimLiquidity {
    function pay(uint256 amount) external;
}
