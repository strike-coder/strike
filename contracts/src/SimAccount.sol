// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAccountFactory, IFeeEscrow, ISimLiquidity, Quote} from "./interfaces/IStrike.sol";

/// @title Per-position account for the simulated hedge engine (HyperEVM, `sim` mode).
/// @notice One minimal clone per position. Holds the trading deposit; only the bound owner can authorize,
/// request a close or withdraw, and withdrawals only ever go to the owner. The operator key settles the
/// simulated result. In protocol modes this is replaced by the protocol's account and risk engine.
/// @dev Unaudited, testnet only.
contract SimAccount {
    using SafeERC20 for IERC20;

    enum State {
        Created,
        Opening,
        Active,
        Closing,
        Settled,
        Withdrawn,
        FailedOpen
    }

    IAccountFactory public factory;
    address public owner;
    bytes32 public positionId;
    uint32 public market;
    State public state;

    bytes32 public quoteDigest;
    uint256 public deposit;
    uint256 public engineFee;
    uint64 public expiry;
    uint256 public e0;
    uint256 public finalEquity;
    uint8 public closeReason;

    error AlreadyInitialized();
    error NotOwner();
    error NotOperator();
    error WrongState(State state);
    error WrongQuote();
    error Underfunded(uint256 balance, uint256 required);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (!factory.canOperate(msg.sender)) revert NotOperator();
        _;
    }

    function initialize(address owner_, bytes32 positionId_, uint32 market_) external {
        if (address(factory) != address(0)) revert AlreadyInitialized();
        factory = IAccountFactory(msg.sender);
        owner = owner_;
        positionId = positionId_;
        market = market_;
    }

    function _usdc() internal view returns (IERC20) {
        return IERC20(factory.usdc());
    }

    /// @notice Checks the signed quote, collateral and escrow, then moves to Opening.
    function authorizeQuote(Quote calldata q, bytes calldata sig) external onlyOwner {
        if (state != State.Created) revert WrongState(state);
        if (q.owner != owner || q.account != address(this) || q.positionId != positionId || q.market != market) revert WrongQuote();
        bytes32 digest = factory.consumeQuote(q, sig);
        IERC20 usdc = _usdc();
        uint256 required = q.deposit + q.engineFee;
        uint256 bal = usdc.balanceOf(address(this));
        if (bal < required) revert Underfunded(bal, required);
        if (q.engineFee > 0) {
            address esc = factory.escrow();
            usdc.forceApprove(esc, q.engineFee);
            IFeeEscrow(esc).escrow(positionId, q.engineFee);
        }
        quoteDigest = q.quoteDigest;
        deposit = q.deposit;
        engineFee = q.engineFee;
        expiry = q.expiry;
        state = State.Opening;
        factory.recordAuthorized(q, digest);
    }

    /// @notice First (simulated) fill confirmed: records E₀ and starts the engine fee.
    function markOpened(uint256 e0_) external onlyOperator {
        if (state != State.Opening && state != State.Closing) revert WrongState(state);
        e0 = e0_;
        if (state == State.Opening) state = State.Active;
        // No USDC escrow exists when the engine fee was paid in STRIKE.
        if (engineFee > 0) IFeeEscrow(factory.escrow()).confirmOpen(positionId);
        factory.recordOpened(e0_);
    }

    function requestClose() external onlyOwner {
        if (state != State.Opening && state != State.Active) revert WrongState(state);
        state = State.Closing;
        factory.recordCloseRequested();
    }

    /// @notice Applies the simulated result and settles the engine fee.
    /// @param pnl Simulated trading result in USDC base units (fills, fees, funding).
    /// @param reason 1 owner, 2 expiry, 3 floor, 4 margin stress, 5 liquidation.
    /// @param feeAccrued Engine fee accrued in USDC (hourly), the rest is refunded to this account.
    function settle(int256 pnl, uint8 reason, uint256 feeAccrued) external onlyOperator {
        if (state != State.Active && state != State.Closing) revert WrongState(state);
        IERC20 usdc = _usdc();
        if (pnl > 0) {
            ISimLiquidity(factory.liquidity()).pay(uint256(pnl));
        } else if (pnl < 0) {
            uint256 loss = uint256(-pnl);
            uint256 bal = usdc.balanceOf(address(this));
            usdc.safeTransfer(factory.liquidity(), loss > bal ? bal : loss);
        }
        uint256 equity = usdc.balanceOf(address(this));
        uint256 refund;
        if (engineFee > 0) refund = IFeeEscrow(factory.escrow()).settleFee(positionId, feeAccrued);
        finalEquity = equity;
        closeReason = reason;
        state = State.Settled;
        factory.recordSettled(equity, reason, refund);
    }

    /// @notice Failed open: refunds the escrowed engine fee.
    function failOpen() external onlyOperator {
        if (state != State.Opening) revert WrongState(state);
        if (engineFee > 0) IFeeEscrow(factory.escrow()).refundFailedOpen(positionId);
        state = State.FailedOpen;
        factory.recordOpenFailed();
    }

    /// @notice Withdraws everything to the bound owner. Allowed before authorization, after settlement
    /// or after a failed open; never while exposure is open.
    function withdraw() external onlyOwner {
        if (state != State.Created && state != State.Settled && state != State.FailedOpen) revert WrongState(state);
        IERC20 usdc = _usdc();
        uint256 amount = usdc.balanceOf(address(this));
        if (state != State.Created) state = State.Withdrawn;
        usdc.safeTransfer(owner, amount);
        factory.recordWithdrawn(amount);
    }
}
