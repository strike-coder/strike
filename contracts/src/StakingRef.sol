// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Auth} from "./base/Auth.sol";

/// @title STRIKE staking reference contract (Elysium).
/// @notice Stake STRIKE for a fee-discount tier and a time-weighted share of rewards. Stake in cooldown
/// earns nothing and gives no tier. Three reward streams:
///   0 — USDC from the 20% staker share of engine fees,
///   1 — STRIKE launch incentive (pre-allocated, never minted),
///   2 — STRIKE from the 20% staker share of STRIKE-paid engine fees.
/// @dev Unaudited, testnet only. Streams use the Synthetix accumulator with 1e36 precision.
contract StakingRef is Auth, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 private constant PRECISION = 1e36;
    uint8 public constant STREAMS = 3;

    struct Stream {
        IERC20 token;
        uint256 rate; // tokens per second × 1e18
        uint64 finish;
        uint64 last;
        uint256 perToken; // × 1e36
    }

    IERC20 public immutable stakingToken;
    Stream[3] public streams;

    uint256 public totalStaked;
    uint256 public cooldownPeriod;
    uint256[3] public tierThresholds;

    mapping(address => uint256) public staked;
    mapping(address => uint256) public cooldownAmount;
    mapping(address => uint256) public cooldownEnd;
    mapping(address => uint256[3]) private _paid;
    mapping(address => uint256[3]) private _earned;

    event Staked(address indexed user, uint256 amount);
    event UnstakeRequested(address indexed user, uint256 amount, uint256 readyAt);
    event Withdrawn(address indexed user, uint256 amount);
    event Claimed(address indexed user, uint8 indexed stream, address token, uint256 amount);
    event RewardsAdded(uint8 indexed stream, address token, uint256 amount, uint256 duration, uint256 finish);
    event TierSnapshotSent(uint64 indexed epoch, bytes32 snapshotHash, uint256 stakers);
    event TiersSet(uint256 t1, uint256 t2, uint256 t3);
    event CooldownSet(uint256 seconds_);

    error ZeroAmount();
    error NotReady(uint256 readyAt);
    error BadStream();
    error RateTooLow();

    constructor(address owner_, IERC20 strike, IERC20 usdc, uint256 cooldown_, uint256[3] memory thresholds) Auth(owner_) {
        stakingToken = strike;
        streams[0].token = usdc;
        streams[1].token = strike;
        streams[2].token = strike;
        cooldownPeriod = cooldown_;
        tierThresholds = thresholds;
        emit CooldownSet(cooldown_);
        emit TiersSet(thresholds[0], thresholds[1], thresholds[2]);
    }

    // ---------------------------------------------------------------- views

    function lastApplicable(uint8 i) public view returns (uint256) {
        uint256 f = streams[i].finish;
        return block.timestamp < f ? block.timestamp : f;
    }

    function rewardPerToken(uint8 i) public view returns (uint256) {
        Stream storage s = streams[i];
        if (totalStaked == 0) return s.perToken;
        uint256 to = lastApplicable(i);
        if (to <= s.last) return s.perToken;
        return s.perToken + ((to - s.last) * s.rate * 1e18) / totalStaked;
    }

    function earned(address user, uint8 i) public view returns (uint256) {
        return _earned[user][i] + (staked[user] * (rewardPerToken(i) - _paid[user][i])) / PRECISION;
    }

    function tierOf(address user) public view returns (uint8) {
        uint256 s = staked[user];
        if (s >= tierThresholds[2] && tierThresholds[2] > 0) return 3;
        if (s >= tierThresholds[1] && tierThresholds[1] > 0) return 2;
        if (s >= tierThresholds[0] && tierThresholds[0] > 0) return 1;
        return 0;
    }

    function account(address user)
        external
        view
        returns (uint256 stakedAmount, uint256 cooling, uint256 readyAt, uint8 tier, uint256 usdcClaimable, uint256 incentiveClaimable, uint256 feeStrikeClaimable)
    {
        return (staked[user], cooldownAmount[user], cooldownEnd[user], tierOf(user), earned(user, 0), earned(user, 1), earned(user, 2));
    }

    function streamInfo(uint8 i) external view returns (address token, uint256 ratePerSecond, uint64 finish, uint256 remaining) {
        Stream storage s = streams[i];
        uint256 left = block.timestamp < s.finish ? ((s.finish - block.timestamp) * s.rate) / 1e18 : 0;
        return (address(s.token), s.rate / 1e18, s.finish, left);
    }

    // ---------------------------------------------------------------- user actions

    modifier update(address user) {
        for (uint8 i = 0; i < STREAMS; i++) {
            uint256 rpt = rewardPerToken(i);
            streams[i].perToken = rpt;
            streams[i].last = uint64(lastApplicable(i));
            if (user != address(0)) {
                _earned[user][i] = _earned[user][i] + (staked[user] * (rpt - _paid[user][i])) / PRECISION;
                _paid[user][i] = rpt;
            }
        }
        _;
    }

    function stake(uint256 amount) external nonReentrant whenNotPaused update(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        stakingToken.safeTransferFrom(msg.sender, address(this), amount);
        staked[msg.sender] += amount;
        totalStaked += amount;
        emit Staked(msg.sender, amount);
    }

    /// @notice Moves stake into cooldown. A new request restarts the cooldown for the whole cooling amount.
    function requestUnstake(uint256 amount) external nonReentrant update(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        staked[msg.sender] -= amount;
        totalStaked -= amount;
        cooldownAmount[msg.sender] += amount;
        uint256 readyAt = block.timestamp + cooldownPeriod;
        cooldownEnd[msg.sender] = readyAt;
        emit UnstakeRequested(msg.sender, amount, readyAt);
    }

    function withdraw() external nonReentrant {
        uint256 amount = cooldownAmount[msg.sender];
        if (amount == 0) revert ZeroAmount();
        uint256 readyAt = cooldownEnd[msg.sender];
        if (block.timestamp < readyAt) revert NotReady(readyAt);
        cooldownAmount[msg.sender] = 0;
        stakingToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function claim() external nonReentrant update(msg.sender) {
        for (uint8 i = 0; i < STREAMS; i++) {
            uint256 r = _earned[msg.sender][i];
            if (r > 0) {
                _earned[msg.sender][i] = 0;
                streams[i].token.safeTransfer(msg.sender, r);
                emit Claimed(msg.sender, i, address(streams[i].token), r);
            }
        }
    }

    // ---------------------------------------------------------------- operator

    /// @notice Adds rewards to a stream, spread over `duration` seconds (time-weighted distribution).
    function notifyRewards(uint8 i, uint256 amount, uint256 duration) external onlyOperator update(address(0)) {
        if (i >= STREAMS) revert BadStream();
        if (amount == 0 || duration == 0) revert ZeroAmount();
        Stream storage s = streams[i];
        s.token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 leftover = block.timestamp < s.finish ? (s.finish - block.timestamp) * s.rate : 0;
        uint256 newRate = (amount * 1e18 + leftover) / duration;
        if (newRate == 0) revert RateTooLow();
        s.rate = newRate;
        s.last = uint64(block.timestamp);
        s.finish = uint64(block.timestamp + duration);
        emit RewardsAdded(i, address(s.token), amount, duration, s.finish);
    }

    /// @notice Records a daily tier snapshot sent to HyperEVM (simulated cross-chain message on testnet).
    function sendTierSnapshot(uint64 epoch, bytes32 snapshotHash, uint256 stakers) external onlyOperator {
        emit TierSnapshotSent(epoch, snapshotHash, stakers);
    }

    // ---------------------------------------------------------------- owner

    function setTiers(uint256[3] calldata t) external onlyOwner {
        tierThresholds = t;
        emit TiersSet(t[0], t[1], t[2]);
    }

    function setCooldown(uint256 c) external onlyOwner {
        cooldownPeriod = c;
        emit CooldownSet(c);
    }
}
