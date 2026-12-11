// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Minimal owner / operator / pause roles for the STRIKE testnet reference contracts.
/// @dev Unaudited, testnet only. The owner is a team multisig or hardware key; operators are Worker keys.
abstract contract Auth {
    address public owner;
    mapping(address => bool) public isOperator;
    bool public paused;

    event OwnerChanged(address indexed owner);
    event OperatorSet(address indexed operator, bool enabled);
    event PausedSet(bool paused);

    error NotOwner();
    error NotOperator();
    error IsPaused();
    error ZeroAddress();

    constructor(address owner_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnerChanged(owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (!isOperator[msg.sender] && msg.sender != owner) revert NotOperator();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    function setOwner(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        owner = newOwner;
        emit OwnerChanged(newOwner);
    }

    function setOperator(address operator, bool enabled) external onlyOwner {
        isOperator[operator] = enabled;
        emit OperatorSet(operator, enabled);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    function canOperate(address who) public view returns (bool) {
        return isOperator[who] || who == owner;
    }
}
