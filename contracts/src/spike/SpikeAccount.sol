// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Throwaway contract for the real-execution spike on HyperEVM testnet (chain 998).
/// It exercises each HyperEVM <-> HyperCore step the production position account will need.
/// Not for production: every function is owner-only and there are no safety checks.
interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

interface ICoreDepositWallet {
    function deposit(uint256 amount, uint32 destinationDex) external;
}

interface IERC20Min {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

contract SpikeAccount {
    ICoreWriter internal constant CORE_WRITER = ICoreWriter(0x3333333333333333333333333333333333333333);
    address internal constant HYPE_SYSTEM = 0x2222222222222222222222222222222222222222;
    address internal constant CORE_USER_EXISTS = 0x0000000000000000000000000000000000000810;

    address public immutable owner;
    IERC20Min public immutable usdc;
    ICoreDepositWallet public immutable coreDepositWallet;

    event ActionSent(uint24 indexed action, bytes data);

    error NotOwner();
    error CallFailed();

    constructor(address usdc_, address coreDepositWallet_) {
        owner = msg.sender;
        usdc = IERC20Min(usdc_);
        coreDepositWallet = ICoreDepositWallet(coreDepositWallet_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    receive() external payable {}

    /// @param dex 0 = default perp dex (perp margin), type(uint32).max = spot.
    function depositToCore(uint256 amount, uint32 dex) external onlyOwner {
        usdc.approve(address(coreDepositWallet), amount);
        coreDepositWallet.deposit(amount, dex);
    }

    function sendHypeToCore(uint256 amount) external onlyOwner {
        (bool ok,) = HYPE_SYSTEM.call{value: amount}("");
        if (!ok) revert CallFailed();
    }

    function approveAgent(address agent, string calldata name) external onlyOwner {
        _send(9, abi.encode(agent, name));
    }

    function limitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint8 tif, uint128 cloid)
        external
        onlyOwner
    {
        _send(1, abi.encode(asset, isBuy, limitPx, sz, reduceOnly, tif, cloid));
    }

    /// @param ntl USD with 6 decimals.
    function classTransfer(uint64 ntl, bool toPerp) external onlyOwner {
        _send(7, abi.encode(ntl, toPerp));
    }

    function spotSend(address destination, uint64 token, uint64 amountWei) external onlyOwner {
        _send(6, abi.encode(destination, token, amountWei));
    }

    function sendAsset(address destination, address subAccount, uint32 sourceDex, uint32 destinationDex, uint64 token, uint64 amountWei)
        external
        onlyOwner
    {
        _send(13, abi.encode(destination, subAccount, sourceDex, destinationDex, token, amountWei));
    }

    function withdrawToken(address token) external onlyOwner {
        IERC20Min t = IERC20Min(token);
        t.transfer(owner, t.balanceOf(address(this)));
    }

    function withdrawHype() external onlyOwner {
        (bool ok,) = owner.call{value: address(this).balance}("");
        if (!ok) revert CallFailed();
    }

    function coreUserExists() external view returns (bool) {
        (bool ok, bytes memory out) = CORE_USER_EXISTS.staticcall(abi.encode(address(this)));
        if (!ok) revert CallFailed();
        return abi.decode(out, (bool));
    }

    function _send(uint24 action, bytes memory encoded) internal {
        bytes memory data = abi.encodePacked(uint8(1), action, encoded);
        CORE_WRITER.sendRawAction(data);
        emit ActionSent(action, data);
    }
}
