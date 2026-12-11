// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Auth} from "./base/Auth.sol";
import {Quote} from "./interfaces/IStrike.sol";
import {SimAccount} from "./SimAccount.sol";

/// @title Position account factory and event hub (HyperEVM, `sim` mode).
/// @notice Creates one account clone per position, verifies signed quotes (signature, deadline, single
/// use) and emits every position event from one address so the indexer watches a single contract.
/// @dev Unaudited, testnet only.
contract SimAccountFactory is EIP712, Auth {
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 positionId,address owner,address account,uint32 market,bool isCall,uint256 strike,uint64 expiry,uint256 budget,uint256 deposit,uint256 engineFee,bytes32 reservationNonce,uint64 deadline,bytes32 quoteDigest)"
    );
    uint16 public constant VERSION = 2;

    address public immutable implementation;
    address public usdc;
    address public escrow;
    address public liquidity;
    address public quoteSigner;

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
    event QuoteSignerSet(address indexed signer);

    error PositionExists();
    error NotAccount();
    error QuoteExpired();
    error QuoteReused();
    error BadSignature();

    constructor(address owner_, address usdc_, address signer_, address implementation_) EIP712("STRIKE", "2") Auth(owner_) {
        implementation = implementation_;
        usdc = usdc_;
        quoteSigner = signer_;
        emit QuoteSignerSet(signer_);
    }

    function setWiring(address escrow_, address liquidity_) external onlyOwner {
        escrow = escrow_;
        liquidity = liquidity_;
    }

    function setQuoteSigner(address s) external onlyOwner {
        quoteSigner = s;
        emit QuoteSignerSet(s);
    }

    function predictAccount(address owner_, bytes32 positionId) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(owner_, positionId)));
    }

    function createAccount(bytes32 positionId, uint32 market) external whenNotPaused returns (address account) {
        if (accountOf[positionId] != address(0)) revert PositionExists();
        account = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, positionId)));
        SimAccount(account).initialize(msg.sender, positionId, market);
        isAccount[account] = true;
        positionOf[account] = positionId;
        accountOf[positionId] = account;
        accountCount += 1;
        emit AccountCreated(msg.sender, account, positionId, market, VERSION);
    }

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

    /// @notice Called by the account during authorization: signature, deadline and single use.
    function consumeQuote(Quote calldata q, bytes calldata sig) external onlyAccount whenNotPaused returns (bytes32 digest) {
        if (block.timestamp > q.deadline) revert QuoteExpired();
        digest = quoteHash(q);
        if (quoteUsed[digest]) revert QuoteReused();
        if (ECDSA.recover(digest, sig) != quoteSigner) revert BadSignature();
        quoteUsed[digest] = true;
    }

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
}
