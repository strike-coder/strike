// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Auth} from "./base/Auth.sol";
import {IMintable} from "./interfaces/IStrike.sol";

/// @title STRIKE testnet faucet.
/// @notice The Worker checks Turnstile and its own per-wallet and per-IP limits, then signs a voucher;
/// the wallet submits the voucher and pays its own gas. One claim per wallet per token per cooldown.
/// @dev Unaudited, testnet only.
contract Faucet is EIP712, Auth {
    using SafeERC20 for IERC20;

    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address to,address token,uint256 amount,uint256 deadline)");

    address public signer;
    uint256 public cooldown = 24 hours;
    mapping(address => bool) public mintable;
    mapping(address => mapping(address => uint256)) public lastClaim;

    event Dripped(address indexed to, address indexed token, uint256 amount);
    event SignerSet(address indexed signer);

    error Expired();
    error CoolingDown(uint256 readyAt);
    error BadSignature();

    constructor(address owner_, address signer_) EIP712("STRIKE Faucet", "1") Auth(owner_) {
        signer = signer_;
        emit SignerSet(signer_);
    }

    function setSigner(address s) external onlyOwner {
        signer = s;
        emit SignerSet(s);
    }

    function setMintable(address token, bool m) external onlyOwner {
        mintable[token] = m;
    }

    function setCooldown(uint256 c) external onlyOwner {
        cooldown = c;
    }

    function claimDigest(address to, address token, uint256 amount, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, to, token, amount, deadline)));
    }

    function claim(address token, uint256 amount, uint256 deadline, bytes calldata sig) external whenNotPaused {
        if (block.timestamp > deadline) revert Expired();
        uint256 last = lastClaim[msg.sender][token];
        if (last != 0 && block.timestamp < last + cooldown) revert CoolingDown(last + cooldown);
        if (ECDSA.recover(claimDigest(msg.sender, token, amount, deadline), sig) != signer) revert BadSignature();
        lastClaim[msg.sender][token] = block.timestamp;
        if (mintable[token]) IMintable(token).mint(msg.sender, amount);
        else IERC20(token).safeTransfer(msg.sender, amount);
        emit Dripped(msg.sender, token, amount);
    }

    /// @notice Owner can recover non-mintable balances (testnet housekeeping).
    function sweep(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).safeTransfer(to, amount);
    }
}
