// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IFeeEscrow, Quote} from "./interfaces/IStrike.sol";

interface IHyperAccountFactory {
    function canOperate(address who) external view returns (bool);
    function usdc() external view returns (address);
    function escrow() external view returns (address);
    function coreDepositWallet() external view returns (address);
    function fundingRecipient() external view returns (address);
    function lastHeartbeat() external view returns (uint64);
    function silencePeriod() external view returns (uint64);
    function expiryGrace() external view returns (uint64);
    function consumeQuote(Quote calldata q, bytes calldata sig) external returns (bytes32 digest);
    function recordAuthorized(Quote calldata q, bytes32 digest) external;
    function recordOpened(uint256 e0) external;
    function recordCloseRequested() external;
    function recordSettled(uint256 finalEquity, uint8 reason, uint256 feeRefund) external;
    function recordOpenFailed() external;
    function recordWithdrawn(uint256 amount) external;
    function recordCore(uint24 action, bytes calldata data) external;
}

interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

interface ICoreDepositWallet {
    function deposit(uint256 amount, uint32 destinationDex) external;
}

/// @title Per-position account that hedges on Hyperliquid (HyperEVM, `testnet` and `mainnet` engine modes).
/// @notice One minimal clone per position, reusable by the same owner after withdrawal. The account is its
/// own Hyperliquid trading account: it activates itself with HYPE, moves its own USDC to Hyperliquid, approves
/// one API wallet that places the position's orders, and brings the USDC back to itself before settlement.
/// Funds only ever move between this account's two addresses (HyperEVM and Hyperliquid) and its owner;
/// the testnet funding path is the one exception (see `fundCore`).
/// Settlement takes no result from the operator: it records the USDC actually back on HyperEVM, and it is
/// refused while any USDC is still on Hyperliquid. If the engine goes silent (no factory heartbeat for
/// `silencePeriod`, or the position is past expiry plus `expiryGrace`), the owner can close the hedge,
/// bring the funds back and settle without the engine.
/// @dev Unaudited. Precompile and CoreWriter addresses are Hyperliquid system addresses on HyperEVM.
contract HyperAccount {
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

    ICoreWriter internal constant CORE_WRITER = ICoreWriter(0x3333333333333333333333333333333333333333);
    address internal constant HYPE_SYSTEM = 0x2222222222222222222222222222222222222222;
    address internal constant USDC_SYSTEM = 0x2000000000000000000000000000000000000000;
    address internal constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801;
    address internal constant ACCOUNT_MARGIN_SUMMARY = 0x000000000000000000000000000000000000080F;
    uint64 internal constant USDC_TOKEN = 0;
    uint32 internal constant PERP_DEX = 0;
    uint32 internal constant SPOT_DEX = type(uint32).max;
    /// @dev What may be left on Hyperliquid at settlement: 1e-6 USDC (spot is in 8 decimals, perp in 6).
    uint64 internal constant SPOT_DUST = 100;
    int64 internal constant PERP_DUST = 1;

    IHyperAccountFactory public factory;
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
    /// @notice The API wallet currently approved to trade this account on Hyperliquid.
    address public agent;
    /// @notice USDC sent to Hyperliquid for the current position (HyperEVM units, 6 decimals).
    uint256 public sentToCore;

    error AlreadyInitialized();
    error NotFactory();
    error NotOwner();
    error NotOperator();
    error WrongState(State state);
    error WrongQuote();
    error Underfunded(uint256 balance, uint256 required);
    error FundsOnCore(uint64 spot, int64 perp);
    error EngineNotSilent();
    error TooMuch(uint256 amount, uint256 available);
    error CallFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (!factory.canOperate(msg.sender)) revert NotOperator();
        _;
    }

    /// @dev The operator at any time, or the owner once the engine is silent.
    modifier onlyOperatorOrSilentOwner() {
        if (!factory.canOperate(msg.sender)) {
            if (msg.sender != owner) revert NotOperator();
            if (!engineSilent()) revert EngineNotSilent();
        }
        _;
    }

    modifier inState3(State a, State b, State c) {
        if (state != a && state != b && state != c) revert WrongState(state);
        _;
    }

    // ------------------------------------------------------------------ setup

    function initialize(address owner_, bytes32 positionId_, uint32 market_) external {
        if (address(factory) != address(0)) revert AlreadyInitialized();
        factory = IHyperAccountFactory(msg.sender);
        owner = owner_;
        positionId = positionId_;
        market = market_;
    }

    /// @notice Starts the owner's next position in this account, so Hyperliquid activation is paid once.
    function reinitialize(bytes32 positionId_, uint32 market_) external {
        if (msg.sender != address(factory)) revert NotFactory();
        if (state != State.Withdrawn) revert WrongState(state);
        positionId = positionId_;
        market = market_;
        state = State.Created;
        quoteDigest = bytes32(0);
        deposit = 0;
        engineFee = 0;
        expiry = 0;
        e0 = 0;
        finalEquity = 0;
        closeReason = 0;
        sentToCore = 0;
    }

    function _usdc() internal view returns (IERC20) {
        return IERC20(factory.usdc());
    }

    // ------------------------------------------------------------------ owner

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

    function requestClose() external onlyOwner {
        if (state != State.Opening && state != State.Active) revert WrongState(state);
        state = State.Closing;
        factory.recordCloseRequested();
    }

    /// @notice Withdraws everything to the owner: before authorization, after settlement or a failed open.
    function withdraw() external onlyOwner {
        if (state != State.Created && state != State.Settled && state != State.FailedOpen) revert WrongState(state);
        IERC20 usdc = _usdc();
        uint256 amount = usdc.balanceOf(address(this));
        if (state != State.Created) state = State.Withdrawn;
        usdc.safeTransfer(owner, amount);
        factory.recordWithdrawn(amount);
    }

    /// @notice When the engine is silent, the owner closes the hedge with a reduce-only IOC order.
    /// @param limitPx and sz are Hyperliquid units times 1e8, as CoreWriter expects.
    function emergencyOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz)
        external
        onlyOwner
        inState3(State.Opening, State.Active, State.Closing)
    {
        if (!engineSilent()) revert EngineNotSilent();
        if (state != State.Closing) {
            state = State.Closing;
            factory.recordCloseRequested();
        }
        _core(1, abi.encode(asset, isBuy, limitPx, sz, true, uint8(3), uint128(0)));
    }

    /// @notice When the engine is silent and every dollar is back on HyperEVM, the owner settles.
    /// The engine fee is refunded in full, since the engine failed to finish the position.
    function emergencySettle() external onlyOwner inState3(State.Opening, State.Active, State.Closing) {
        if (!engineSilent()) revert EngineNotSilent();
        _settle(4, 0);
    }

    // ------------------------------------------------------------------ operator: Hyperliquid steps

    /// @notice Activates this address on Hyperliquid: forwards the HYPE sent with the call to Hyperliquid.
    /// Hyperliquid takes about 1 USD of it once; the rest pays for returning funds later.
    function activate() external payable onlyOperator {
        (bool ok,) = HYPE_SYSTEM.call{value: msg.value}("");
        if (!ok) revert CallFailed();
        factory.recordCore(0, abi.encode(msg.value));
    }

    /// @notice Moves trading equity to this account's Hyperliquid spot balance.
    /// Mainnet: through Circle's CoreDepositWallet, crediting this same address.
    /// Testnet (a funding recipient is set): the USDC goes to STRIKE's funding account, which credits the
    /// same amount to this address on Hyperliquid, because testnet deposits don't reach new addresses.
    function fundCore(uint256 amount) external onlyOperator inState3(State.Opening, State.Active, State.Opening) {
        IERC20 usdc = _usdc();
        uint256 bal = usdc.balanceOf(address(this));
        if (amount > bal) revert TooMuch(amount, bal);
        address recipient = factory.fundingRecipient();
        if (recipient == address(0)) {
            address cdw = factory.coreDepositWallet();
            usdc.forceApprove(cdw, amount);
            ICoreDepositWallet(cdw).deposit(amount, SPOT_DEX);
        } else {
            usdc.safeTransfer(recipient, amount);
        }
        sentToCore += amount;
        factory.recordCore(13, abi.encode(amount, recipient));
    }

    /// @notice Moves USDC between spot and perp margin on Hyperliquid (6 decimals).
    function classTransfer(uint64 ntl, bool toPerp) external onlyOperatorOrSilentOwner {
        if (state == State.Settled || state == State.Withdrawn || state == State.Created) revert WrongState(state);
        _core(7, abi.encode(ntl, toPerp));
    }

    /// @notice Approves the position's API wallet (unnamed, so it replaces any earlier one).
    function approveAgent(address agent_) external onlyOperator inState3(State.Opening, State.Active, State.Opening) {
        agent = agent_;
        _core(9, abi.encode(agent_, ""));
    }

    /// @notice Sends USDC from Hyperliquid spot back to this account on HyperEVM (8 decimals).
    function returnToEvm(uint64 weiAmount) external onlyOperatorOrSilentOwner {
        if (state == State.Settled || state == State.Withdrawn || state == State.Created) revert WrongState(state);
        _core(13, abi.encode(USDC_SYSTEM, address(0), SPOT_DEX, SPOT_DEX, USDC_TOKEN, weiAmount));
    }

    /// @notice Cancels a resting order by its Hyperliquid order id, through CoreWriter.
    function cancelOrder(uint32 asset, uint64 oid) external onlyOperatorOrSilentOwner {
        _core(10, abi.encode(asset, oid));
    }

    // ------------------------------------------------------------------ operator: lifecycle

    /// @notice The first hedge fill is confirmed; records the starting equity read from Hyperliquid.
    function markOpened(uint256 e0_) external onlyOperator {
        if (state != State.Opening && state != State.Closing) revert WrongState(state);
        e0 = e0_;
        if (state == State.Opening) state = State.Active;
        if (engineFee > 0) IFeeEscrow(factory.escrow()).confirmOpen(positionId);
        factory.recordOpened(e0_);
    }

    /// @notice Settles once every dollar is back on HyperEVM. The result is the USDC actually here.
    /// @param reason 1 owner, 2 expiry, 3 floor, 4 margin stress, 5 liquidation.
    function settle(uint8 reason, uint256 feeAccrued) external onlyOperator inState3(State.Opening, State.Active, State.Closing) {
        _settle(reason, feeAccrued);
    }

    /// @notice Failed open: everything must already be back on HyperEVM; refunds the escrowed engine fee.
    function failOpen() external onlyOperator {
        if (state != State.Opening) revert WrongState(state);
        _requireCoreEmpty();
        if (engineFee > 0) IFeeEscrow(factory.escrow()).refundFailedOpen(positionId);
        state = State.FailedOpen;
        factory.recordOpenFailed();
    }

    // ------------------------------------------------------------------ views

    /// @notice True when the engine has missed its heartbeat or left the position past expiry.
    function engineSilent() public view returns (bool) {
        uint256 hb = factory.lastHeartbeat();
        if (block.timestamp > hb + factory.silencePeriod()) return true;
        return expiry != 0 && block.timestamp > uint256(expiry) + factory.expiryGrace();
    }

    /// @notice USDC this account still holds on Hyperliquid: spot (8 decimals) and perp account value (6).
    function coreBalances() public view returns (uint64 spot, int64 perp) {
        (bool ok1, bytes memory s) = SPOT_BALANCE.staticcall(abi.encode(address(this), USDC_TOKEN));
        (bool ok2, bytes memory m) = ACCOUNT_MARGIN_SUMMARY.staticcall(abi.encode(PERP_DEX, address(this)));
        if (!ok1 || !ok2) revert CallFailed();
        (spot,,) = abi.decode(s, (uint64, uint64, uint64));
        (perp,,,) = abi.decode(m, (int64, uint64, uint64, int64));
    }

    // ------------------------------------------------------------------ internal

    function _settle(uint8 reason, uint256 feeAccrued) internal {
        _requireCoreEmpty();
        uint256 equity = _usdc().balanceOf(address(this));
        uint256 refund;
        if (engineFee > 0) refund = IFeeEscrow(factory.escrow()).settleFee(positionId, feeAccrued);
        finalEquity = equity;
        closeReason = reason;
        state = State.Settled;
        factory.recordSettled(equity, reason, refund);
    }

    function _requireCoreEmpty() internal view {
        if (sentToCore == 0) return;
        (uint64 spot, int64 perp) = coreBalances();
        if (spot > SPOT_DUST || perp > PERP_DUST) revert FundsOnCore(spot, perp);
    }

    function _core(uint24 action, bytes memory encoded) internal {
        bytes memory data = abi.encodePacked(uint8(1), action, encoded);
        CORE_WRITER.sendRawAction(data);
        factory.recordCore(action, encoded);
    }
}
