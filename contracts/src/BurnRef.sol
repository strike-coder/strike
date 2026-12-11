// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Auth} from "./base/Auth.sol";

/// @title Buy-and-burn stand-in (Elysium testnet).
/// @notice Receives the 80% burn share of each engine-fee batch in test USDC, "buys" tSTRIKE from its
/// pre-funded balance at an admin-set mock price and burns it. When the mock market is marked stale
/// or the balance is short, the batch waits in a visible queue instead of buying at any price.
/// @dev Unaudited, testnet only. Production replaces this with time-weighted buys in the LaunchCraft pool.
contract BurnRef is Auth {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    ERC20Burnable public immutable strike;

    /// @dev USD per STRIKE × 1e18.
    uint256 public mockPrice;
    bool public marketOk = true;
    uint256 public queuedUsdc;
    uint256 public totalUsdcIn;
    uint256 public totalUsdcSpent;
    uint256 public totalBurned;

    event BatchReceived(bytes32 indexed batchId, uint256 usdcAmount);
    event Purchased(bytes32 indexed batchId, uint256 usdcIn, uint256 strikeOut, uint256 price);
    event Burned(bytes32 indexed batchId, uint256 amount);
    event Queued(bytes32 indexed batchId, uint256 usdcAmount, string reason);
    event MockPriceSet(uint256 price, bool marketOk);

    constructor(address owner_, IERC20 usdc_, ERC20Burnable strike_, uint256 price) Auth(owner_) {
        usdc = usdc_;
        strike = strike_;
        mockPrice = price;
        emit MockPriceSet(price, true);
    }

    function setMockPrice(uint256 price, bool ok) external onlyOperator {
        mockPrice = price;
        marketOk = ok;
        emit MockPriceSet(price, ok);
    }

    function receiveBatch(bytes32 batchId, uint256 usdcAmount) external onlyOperator {
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);
        totalUsdcIn += usdcAmount;
        emit BatchReceived(batchId, usdcAmount);
        _buyAndBurn(batchId, usdcAmount + queuedUsdc);
    }

    function processQueue(bytes32 batchId) external onlyOperator {
        _buyAndBurn(batchId, queuedUsdc);
    }

    function quoteStrikeOut(uint256 usdcAmount) public view returns (uint256) {
        if (mockPrice == 0) return 0;
        return (usdcAmount * 1e12 * 1e18) / mockPrice;
    }

    function _buyAndBurn(bytes32 batchId, uint256 usdcAmount) internal {
        if (usdcAmount == 0) return;
        uint256 out = quoteStrikeOut(usdcAmount);
        if (!marketOk || out == 0) {
            queuedUsdc = usdcAmount;
            emit Queued(batchId, usdcAmount, "market-stale");
            return;
        }
        if (IERC20(address(strike)).balanceOf(address(this)) < out) {
            queuedUsdc = usdcAmount;
            emit Queued(batchId, usdcAmount, "insufficient-liquidity");
            return;
        }
        queuedUsdc = 0;
        totalUsdcSpent += usdcAmount;
        emit Purchased(batchId, usdcAmount, out, mockPrice);
        strike.burn(out);
        totalBurned += out;
        emit Burned(batchId, out);
    }
}
