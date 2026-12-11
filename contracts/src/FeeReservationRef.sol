// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Auth} from "./base/Auth.sol";
import {IStakingRewards} from "./interfaces/IStrike.sol";

/// @title STRIKE engine-fee reservation (Elysium).
/// @notice A trader who pays the engine fee in STRIKE reserves tokens here under the quote's nonce.
/// At settlement the accrued part is consumed exactly once (80% burned, 20% to stakers) and the rest
/// is returned; a failed or expired intent releases the whole reservation.
/// @dev Unaudited, testnet only. On testnet the operator stands in for the verified cross-chain proof.
contract FeeReservationRef is Auth, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Reserved,
        Consumed,
        Released
    }

    struct Reservation {
        address owner;
        uint128 amount;
        uint128 maxSpend;
        uint128 rate; // USD per STRIKE × 1e18 at quote time
        uint64 rateTime;
        Status status;
        bytes32 source;
    }

    ERC20Burnable public immutable strike;
    IStakingRewards public staking;
    uint256 public stakerShareBps = 2_000;
    uint256 public stakerStreamDuration = 7 days;
    uint256 public totalBurned;

    mapping(bytes32 => Reservation) public reservations;

    event Reserved(bytes32 indexed nonce, address indexed owner, uint256 amount, uint256 maxSpend, uint256 rate, uint64 rateTime, bytes32 source);
    event Consumed(bytes32 indexed nonce, uint256 used, uint256 burned, uint256 toStakers, uint256 refunded);
    event Released(bytes32 indexed nonce, uint256 amount);

    error AlreadyUsed();
    error NotReserved();
    error OverMaxSpend();
    error OverReserved();

    constructor(address owner_, ERC20Burnable strike_, IStakingRewards staking_) Auth(owner_) {
        strike = strike_;
        staking = staking_;
    }

    function reserve(bytes32 nonce, uint256 amount, uint256 maxSpend, uint256 rate, uint64 rateTime, bytes32 source) external nonReentrant whenNotPaused {
        if (reservations[nonce].status != Status.None) revert AlreadyUsed();
        if (amount > maxSpend) revert OverMaxSpend();
        IERC20(address(strike)).safeTransferFrom(msg.sender, address(this), amount);
        reservations[nonce] = Reservation(msg.sender, uint128(amount), uint128(maxSpend), uint128(rate), rateTime, Status.Reserved, source);
        emit Reserved(nonce, msg.sender, amount, maxSpend, rate, rateTime, source);
    }

    function consume(bytes32 nonce, uint256 used) external nonReentrant onlyOperator {
        Reservation storage r = reservations[nonce];
        if (r.status != Status.Reserved) revert NotReserved();
        if (used > r.amount) revert OverReserved();
        r.status = Status.Consumed;
        uint256 toStakers = (used * stakerShareBps) / 10_000;
        uint256 burned = used - toStakers;
        uint256 refund = uint256(r.amount) - used;
        if (burned > 0) {
            strike.burn(burned);
            totalBurned += burned;
        }
        if (toStakers > 0) {
            IERC20(address(strike)).forceApprove(address(staking), toStakers);
            staking.notifyRewards(2, toStakers, stakerStreamDuration);
        }
        if (refund > 0) IERC20(address(strike)).safeTransfer(r.owner, refund);
        emit Consumed(nonce, used, burned, toStakers, refund);
    }

    function release(bytes32 nonce) external nonReentrant onlyOperator {
        Reservation storage r = reservations[nonce];
        if (r.status != Status.Reserved) revert NotReserved();
        r.status = Status.Released;
        IERC20(address(strike)).safeTransfer(r.owner, r.amount);
        emit Released(nonce, r.amount);
    }

    function setStaking(IStakingRewards s) external onlyOwner {
        staking = s;
    }
}
