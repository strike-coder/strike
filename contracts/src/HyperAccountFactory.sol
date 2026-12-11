// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Auth} from "./base/Auth.sol";
import {Quote} from "./interfaces/IStrike.sol";
import {HyperAccount} from "./HyperAccount.sol";

/// @title Factory and event hub for position accounts that hedge on Hyperliquid.
/// @notice Creates one account clone per owner and position (reusable by the same owner), verifies signed
/// quotes (signature, deadline, single use), keeps the engine heartbeat the accounts use to detect a
/// silent engine, and emits every position event from one address so the indexer watches one contract.
/// Event shapes match SimAccountFactory, so the indexer and app read both.
/// @dev Unaudited. `fundingAllowed` is fixed at deployment: false on mainnet, where deposits go straight
/// to Hyperliquid through Circle's CoreDepositWallet and no funding recipient can ever be set.
contract HyperAccountFactory is EIP712, Auth {
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 positionId,address owner,address account,uint32 market,bool isCall,uint256 strike,uint64 expiry,uint256 budget,uint256 deposit,uint256 engineFee,bytes32 reservationNonce,uint64 deadline,bytes32 quoteDigest)"
    );
    uint16 public constant VERSION = 3;

    address public immutable implementation;
    bool public immutable fundingAllowed;
    address public usdc;
    address public coreDepositWallet;
    address public escrow;
    address public quoteSigner;
    /// @notice Testnet only: STRIKE's funding account that credits positions on Hyperliquid.
    address public fundingRecipient;
    uint64 public lastHeartbeat;
    uint64 public silencePeriod = 30 minutes;
    uint64 public expiryGrace = 2 hours;

    mapping(address => bool) public isAccount;
    mapping(address => bytes32) public positionOf;
    mapping(bytes32 => address) public accountOf;
    mapping(bytes32 => bool) public quoteUsed;
    uint256 public accountCount;

    event AccountCreated(address indexed owner, address indexed account, bytes32 indexed positionId, uint32 market, uint16 version);
    event QuoteAuthorized(
        bytes32 indexed positionId,
        address indexed account,
        address indexed owner,
        bytes32 digest,
        bytes32 quoteDigest,
        uint256 deposit,
        uint256 engineFee,
        bytes32 reservationNonce
    );
    event Opened(bytes32 indexed positionId, address indexed account, uint256 e0);
    event CloseRequested(bytes32 indexed positionId, address indexed account);
    event Settled(bytes32 indexed positionId, address indexed account, uint256 finalEquity, uint8 reason, uint256 feeRefund);
    event OpenFailed(bytes32 indexed positionId, address indexed account);
    event Withdrawn(bytes32 indexed positionId, address indexed account, uint256 amount);
    event CoreAction(bytes32 indexed positionId, address indexed account, uint24 indexed action, bytes data);
    event QuoteSignerSet(address indexed signer);
    event FundingRecipientSet(address indexed recipient);
    event SilenceSet(uint64 silencePeriod, uint64 expiryGrace);
    event Heartbeat(uint64 at);

    error PositionExists();
    error NotAccount();
    error NotAccountOwner();
    error QuoteExpired();
    error QuoteReused();
    error BadSignature();
    error FundingNotAllowed();
    error BadSilence();

    constructor(address owner_, address usdc_, address coreDepositWallet_, address signer_, address implementation_, bool fundingAllowed_)
        EIP712("STRIKE", "3")
        Auth(owner_)
    {
        implementation = implementation_;
        fundingAllowed = fundingAllowed_;
        usdc = usdc_;
        coreDepositWallet = coreDepositWallet_;
        quoteSigner = signer_;
        lastHeartbeat = uint64(block.timestamp);
        emit QuoteSignerSet(signer_);
    }

    // ------------------------------------------------------------------ owner settings

    function setEscrow(address escrow_) external onlyOwner {
        escrow = escrow_;
    }

    function setQuoteSigner(address s) external onlyOwner {
        quoteSigner = s;
        emit QuoteSignerSet(s);
    }

    function setFundingRecipient(address r) external onlyOwner {
        if (!fundingAllowed) revert FundingNotAllowed();
        fundingRecipient = r;
        emit FundingRecipientSet(r);
    }

    /// @notice Bounds keep the owner's escape hatch usable: silence at most a day, grace at most two days.
    function setSilence(uint64 silence, uint64 grace) external onlyOwner {
        if (silence < 5 minutes || silence > 1 days || grace > 2 days) revert BadSilence();
        silencePeriod = silence;
        expiryGrace = grace;
        emit SilenceSet(silence, grace);
    }

    /// @notice The engine proves it is alive; accounts let owners act alone after `silencePeriod` without one.
    function heartbeat() external onlyOperator {
        lastHeartbeat = uint64(block.timestamp);
        emit Heartbeat(uint64(block.timestamp));
    }

    // ------------------------------------------------------------------ accounts

    function predictAccount(address owner_, bytes32 positionId) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(owner_, positionId)));
    }

    function createAccount(bytes32 positionId, uint32 market) external whenNotPaused returns (address account) {
        if (accountOf[positionId] != address(0)) revert PositionExists();
        account = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, positionId)));
        HyperAccount(account).initialize(msg.sender, positionId, market);
        isAccount[account] = true;
        _bind(account, positionId);
        accountCount += 1;
        emit AccountCreated(msg.sender, account, positionId, market, VERSION);
    }

    /// @notice The owner starts a new position in an account they already withdrew from.
    function reuseAccount(address account, bytes32 positionId, uint32 market) external whenNotPaused {
        if (!isAccount[account]) revert NotAccount();
        if (HyperAccount(account).owner() != msg.sender) revert NotAccountOwner();
        if (accountOf[positionId] != address(0)) revert PositionExists();
        HyperAccount(account).reinitialize(positionId, market);
        _bind(account, positionId);
        emit AccountCreated(msg.sender, account, positionId, market, VERSION);
    }

    function _bind(address account, bytes32 positionId) internal {
        positionOf[account] = positionId;
        accountOf[positionId] = account;
    }

    // ------------------------------------------------------------------ quotes

    function quoteHash(Quote calldata q) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                QUOTE_TYPEHASH,
                q.positionId,
                q.owner,
                q.account,
                q.market,
                q.isCall,
                q.strike,
                q.expiry,
                q.budget,
                q.deposit,
                q.engineFee,
                q.reservationNonce,
                q.deadline,
                q.quoteDigest
            )
        );
        return _hashTypedDataV4(structHash);
    }

    modifier onlyAccount() {
        if (!isAccount[msg.sender]) revert NotAccount();
        _;
    }

    function consumeQuote(Quote calldata q, bytes calldata sig) external onlyAccount whenNotPaused returns (bytes32 digest) {
        if (block.timestamp > q.deadline) revert QuoteExpired();
        digest = quoteHash(q);
        if (quoteUsed[digest]) revert QuoteReused();
        if (ECDSA.recover(digest, sig) != quoteSigner) revert BadSignature();
        quoteUsed[digest] = true;
    }

    // ------------------------------------------------------------------ events from accounts

    function recordAuthorized(Quote calldata q, bytes32 digest) external onlyAccount {
        emit QuoteAuthorized(q.positionId, msg.sender, q.owner, digest, q.quoteDigest, q.deposit, q.engineFee, q.reservationNonce);
    }

    function recordOpened(uint256 e0) external onlyAccount {
        emit Opened(positionOf[msg.sender], msg.sender, e0);
    }

    function recordCloseRequested() external onlyAccount {
        emit CloseRequested(positionOf[msg.sender], msg.sender);
    }

    function recordSettled(uint256 finalEquity, uint8 reason, uint256 feeRefund) external onlyAccount {
        emit Settled(positionOf[msg.sender], msg.sender, finalEquity, reason, feeRefund);
    }

    function recordOpenFailed() external onlyAccount {
        emit OpenFailed(positionOf[msg.sender], msg.sender);
    }

    function recordWithdrawn(uint256 amount) external onlyAccount {
        emit Withdrawn(positionOf[msg.sender], msg.sender, amount);
    }

    function recordCore(uint24 action, bytes calldata data) external onlyAccount {
        emit CoreAction(positionOf[msg.sender], msg.sender, action, data);
    }
}
