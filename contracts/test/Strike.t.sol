// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestStrike} from "../src/TestStrike.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Faucet} from "../src/Faucet.sol";
import {StakingRef} from "../src/StakingRef.sol";
import {FeeReservationRef} from "../src/FeeReservationRef.sol";
import {BurnRef} from "../src/BurnRef.sol";
import {SimAccount} from "../src/SimAccount.sol";
import {SimAccountFactory} from "../src/SimAccountFactory.sol";
import {FeeEscrowRef} from "../src/FeeEscrowRef.sol";
import {SimLiquidity} from "../src/SimLiquidity.sol";
import {Quote, IStakingRewards, IAccountFactory} from "../src/interfaces/IStrike.sol";

contract StrikeTest is Test {
    address owner = address(0xA11CE);
    address operator = address(0x0B0B);
    address alice = address(0xA1);
    address bob = address(0xB0);
    uint256 signerPk = 0xBEEF;
    address signer;

    TestStrike strike;
    TestUSDC usdcE;
    TestUSDC usdc;
    Faucet faucet;
    StakingRef staking;
    FeeReservationRef reservation;
    BurnRef burner;
    SimAccountFactory factory;
    FeeEscrowRef escrow;
    SimLiquidity liq;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerPk);
        vm.startPrank(owner);
        strike = new TestStrike(owner);
        usdcE = new TestUSDC(owner);
        usdc = new TestUSDC(owner);
        staking = new StakingRef(owner, strike, usdcE, 7 days, [uint256(10_000e18), 50_000e18, 250_000e18]);
        reservation = new FeeReservationRef(owner, strike, IStakingRewards(address(staking)));
        staking.setOperator(address(reservation), true);
        staking.setOperator(operator, true);
        reservation.setOperator(operator, true);
        burner = new BurnRef(owner, usdcE, strike, 0.05e18);
        burner.setOperator(operator, true);
        faucet = new Faucet(owner, signer);
        faucet.setMintable(address(usdc), true);
        usdc.setMinter(address(faucet), true);
        strike.transfer(address(faucet), 100_000_000e18);
        strike.transfer(address(burner), 100_000_000e18);
        strike.transfer(operator, 1_000_000e18);

        SimAccount impl = new SimAccount();
        factory = new SimAccountFactory(owner, address(usdc), signer, address(impl));
        escrow = new FeeEscrowRef(owner, usdc);
        liq = new SimLiquidity(owner, usdc);
        factory.setWiring(address(escrow), address(liq));
        factory.setOperator(operator, true);
        escrow.setFactory(IAccountFactory(address(factory)));
        escrow.setOperator(operator, true);
        liq.setFactory(IAccountFactory(address(factory)));
        usdc.mint(address(liq), 1_000_000e6);
        usdc.mint(alice, 10_000e6);
        usdcE.mint(operator, 1_000_000e6);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _open(address user, bytes32 pid, uint256 deposit, uint256 fee) internal returns (SimAccount acct, Quote memory q, bytes memory sig) {
        vm.prank(user);
        acct = SimAccount(factory.createAccount(pid, 0));
        (q, sig) = _quote(user, pid, address(acct), deposit, fee, uint64(block.timestamp + 90));
        vm.prank(user);
        usdc.transfer(address(acct), deposit + fee);
    }

    function _quote(address user, bytes32 pid, address acct, uint256 deposit, uint256 fee, uint64 deadline)
        internal
        view
        returns (Quote memory q, bytes memory sig)
    {
        q = Quote({
            positionId: pid,
            owner: user,
            account: acct,
            market: 0,
            isCall: true,
            strike: 100e8,
            expiry: uint64(block.timestamp + 7 days),
            budget: 100e6,
            deposit: deposit,
            engineFee: fee,
            reservationNonce: bytes32(0),
            deadline: deadline,
            quoteDigest: keccak256("quote-document")
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, factory.quoteHash(q));
        sig = abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------ position lifecycle

    /// T09: E0 $220, budget $100, final equity $114 after a floor close: the loss past the budget stays the
    /// trader's; the withdrawal is the equity plus the unused engine fee.
    function test_T09_FloorClose() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p1"), 220e6, 3_170_000);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        assertEq(uint8(acct.state()), uint8(SimAccount.State.Opening));
        assertEq(usdc.balanceOf(address(acct)), 220e6);

        vm.prank(operator);
        acct.markOpened(220e6);
        vm.prank(operator);
        acct.settle(-106e6, 3, 1_000_000);
        assertEq(acct.finalEquity(), 114e6);
        assertEq(usdc.balanceOf(address(acct)), 114e6 + 2_170_000, "equity plus unused engine fee");

        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        acct.withdraw();
        assertEq(usdc.balanceOf(alice), before + 114e6 + 2_170_000);
        assertEq(escrow.accruedTotal(), 1_000_000);
    }

    /// T05: authorizing after the deadline is blocked.
    function test_T05_RevertWhen_QuoteExpired() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p2"), 220e6, 3e6);
        vm.warp(block.timestamp + 91);
        vm.prank(alice);
        vm.expectRevert(SimAccountFactory.QuoteExpired.selector);
        acct.authorizeQuote(q, sig);
    }

    /// T06: an account funded below the required deposit cannot open.
    function test_T06_RevertWhen_Underfunded() public {
        vm.prank(alice);
        SimAccount acct = SimAccount(factory.createAccount(keccak256("p3"), 0));
        (Quote memory q, bytes memory sig) = _quote(alice, keccak256("p3"), address(acct), 220e6, 3e6, uint64(block.timestamp + 90));
        vm.prank(alice);
        usdc.transfer(address(acct), 100e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SimAccount.Underfunded.selector, 100e6, 223e6));
        acct.authorizeQuote(q, sig);
        // Funds are not stuck: the owner withdraws before authorizing.
        vm.prank(alice);
        acct.withdraw();
        assertEq(usdc.balanceOf(address(acct)), 0);
    }

    function test_RevertWhen_WrongSignerOrReuse() public {
        (SimAccount acct, Quote memory q,) = _open(alice, keccak256("p4"), 220e6, 3e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xDEAD, factory.quoteHash(q));
        vm.prank(alice);
        vm.expectRevert(SimAccountFactory.BadSignature.selector);
        acct.authorizeQuote(q, abi.encodePacked(r, s, v));
    }

    function test_RevertWhen_NotOwner() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p5"), 220e6, 3e6);
        vm.prank(bob);
        vm.expectRevert(SimAccount.NotOwner.selector);
        acct.authorizeQuote(q, sig);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(bob);
        vm.expectRevert(SimAccount.NotOwner.selector);
        acct.requestClose();
        vm.prank(bob);
        vm.expectRevert(SimAccount.NotOperator.selector);
        acct.settle(0, 1, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SimAccount.WrongState.selector, SimAccount.State.Opening));
        acct.withdraw();
    }

    /// T12: early close on day 2 of 7 refunds the unused 120 of 168 hours.
    function test_T12_EarlyCloseRefund() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p6"), 220e6, 3_170_000);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.markOpened(220e6);
        vm.warp(block.timestamp + 2 days);
        vm.prank(alice);
        acct.requestClose();
        uint256 accrued = (uint256(3_170_000) * 48) / 168;
        vm.prank(operator);
        acct.settle(0, 1, accrued);
        assertEq(usdc.balanceOf(address(acct)), 220e6 + (3_170_000 - accrued));
        assertApproxEqAbs(3_170_000 - accrued, 2_264_286, 1);
    }

    /// Engine fee paid in STRIKE: there is no USDC escrow, and the account still opens, settles and fails open.
    function test_StrikeFeeOpensAndSettles() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p-strike"), 220e6, 0);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.markOpened(220e6);
        assertEq(uint8(acct.state()), uint8(SimAccount.State.Active));
        vm.prank(operator);
        acct.settle(-10e6, 1, 0);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        acct.withdraw();
        assertEq(usdc.balanceOf(alice), before + 210e6);
    }

    function test_StrikeFeeFailOpen() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p-strike-2"), 220e6, 0);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.failOpen();
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        acct.withdraw();
        assertEq(usdc.balanceOf(alice), before + 220e6);
    }

    /// Owner closes before the open is confirmed: the operator can settle straight from Closing.
    function test_CloseBeforeOpenSettlesFromClosing() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p-early"), 220e6, 0);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(alice);
        acct.requestClose();
        vm.prank(operator);
        acct.settle(0, 1, 0);
        vm.prank(alice);
        acct.withdraw();
        assertEq(uint8(acct.state()), uint8(SimAccount.State.Withdrawn));
    }

    /// T13: expiry settles the engine fee in full.
    function test_T13_ExpirySettles() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p7"), 220e6, 3e6);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.markOpened(220e6);
        vm.prank(operator);
        acct.settle(-120e6, 2, 3e6);
        assertEq(usdc.balanceOf(address(acct)), 100e6);
        assertEq(escrow.accruedTotal(), 3e6);
    }

    /// T14: a failed open refunds the escrowed engine fee.
    function test_T14_FailedOpenRefunds() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p8"), 220e6, 3e6);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.failOpen();
        assertEq(usdc.balanceOf(address(acct)), 223e6);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        acct.withdraw();
        assertEq(usdc.balanceOf(alice), before + 223e6);
    }

    function test_ProfitPaidFromSimLiquidity() public {
        (SimAccount acct, Quote memory q, bytes memory sig) = _open(alice, keccak256("p9"), 220e6, 3e6);
        vm.prank(alice);
        acct.authorizeQuote(q, sig);
        vm.prank(operator);
        acct.markOpened(220e6);
        vm.prank(operator);
        acct.settle(55e6, 2, 3e6);
        assertEq(acct.finalEquity(), 275e6);
    }

// ------------------------------------------------------------------ staking

    /// T15: unstaking waits 7 days, earns nothing and gives no tier while cooling.
    function test_T15_StakingCooldown() public {
        vm.prank(owner);
        strike.transfer(alice, 100_000e18);
        vm.startPrank(alice);
        strike.approve(address(staking), type(uint256).max);
        staking.stake(60_000e18);
        vm.stopPrank();
        assertEq(staking.tierOf(alice), 2);

        vm.startPrank(operator);
        usdcE.approve(address(staking), type(uint256).max);
        staking.notifyRewards(0, 1_000e6, 1 days);
        vm.stopPrank();
        vm.warp(block.timestamp + 12 hours);
        assertApproxEqRel(staking.earned(alice, 0), 500e6, 1e15);

        vm.prank(alice);
        staking.requestUnstake(60_000e18);
        assertEq(staking.tierOf(alice), 0);
        uint256 earnedAtUnstake = staking.earned(alice, 0);
        vm.warp(block.timestamp + 6 hours);
        assertEq(staking.earned(alice, 0), earnedAtUnstake, "no rewards while cooling");

        vm.prank(alice);
        vm.expectRevert();
        staking.withdraw();
        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        staking.withdraw();
        assertEq(strike.balanceOf(alice), 100_000e18);
        vm.prank(alice);
        staking.claim();
        assertApproxEqRel(usdcE.balanceOf(alice), 500e6, 1e15);
    }

    function test_RewardsSplitProRata() public {
        vm.startPrank(owner);
        strike.transfer(alice, 30_000e18);
        strike.transfer(bob, 10_000e18);
        vm.stopPrank();
        vm.startPrank(alice);
        strike.approve(address(staking), type(uint256).max);
        staking.stake(30_000e18);
        vm.stopPrank();
        vm.startPrank(bob);
        strike.approve(address(staking), type(uint256).max);
        staking.stake(10_000e18);
        vm.stopPrank();
        vm.startPrank(operator);
        usdcE.approve(address(staking), type(uint256).max);
        staking.notifyRewards(0, 400e6, 1 days);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 days);
        assertApproxEqRel(staking.earned(alice, 0), 300e6, 1e14);
        assertApproxEqRel(staking.earned(bob, 0), 100e6, 1e14);
    }

    // ------------------------------------------------------------------ reservation, burn, faucet

    function test_ReservationConsumeBurnsAndRewards() public {
        vm.prank(owner);
        strike.transfer(alice, 1_000e18);
        vm.startPrank(alice);
        strike.approve(address(reservation), 100e18);
        reservation.reserve(keccak256("n1"), 100e18, 102e18, 0.05e18, uint64(block.timestamp), bytes32("mock"));
        vm.stopPrank();
        uint256 supplyBefore = strike.totalSupply();
        vm.prank(operator);
        reservation.consume(keccak256("n1"), 60e18);
        assertEq(strike.totalSupply(), supplyBefore - 48e18, "80% burned");
        assertEq(strike.balanceOf(alice), 940e18, "unused 40 returned");
        (,, uint64 finish,) = staking.streamInfo(2);
        assertGt(finish, block.timestamp, "20% streams to stakers");
        vm.prank(operator);
        vm.expectRevert(FeeReservationRef.NotReserved.selector);
        reservation.consume(keccak256("n1"), 1);
    }

    function test_ReservationRelease() public {
        vm.prank(owner);
        strike.transfer(alice, 100e18);
        vm.startPrank(alice);
        strike.approve(address(reservation), 100e18);
        reservation.reserve(keccak256("n2"), 100e18, 100e18, 0.05e18, uint64(block.timestamp), bytes32("mock"));
        vm.stopPrank();
        vm.prank(operator);
        reservation.release(keccak256("n2"));
        assertEq(strike.balanceOf(alice), 100e18);
    }

    function test_BurnAndQueue() public {
        vm.startPrank(operator);
        usdcE.approve(address(burner), type(uint256).max);
        uint256 supplyBefore = strike.totalSupply();
        burner.receiveBatch(keccak256("b1"), 80e6);
        assertEq(strike.totalSupply(), supplyBefore - 1_600e18, "$80 at $0.05 = 1,600 tSTRIKE");
        burner.setMockPrice(0.05e18, false);
        burner.receiveBatch(keccak256("b2"), 40e6);
        assertEq(burner.queuedUsdc(), 40e6);
        burner.setMockPrice(0.05e18, true);
        burner.processQueue(keccak256("b3"));
        assertEq(burner.queuedUsdc(), 0);
        assertEq(burner.totalBurned(), 2_400e18);
        vm.stopPrank();
    }

    function test_FaucetVoucher() public {
        uint256 deadline = block.timestamp + 300;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, faucet.claimDigest(alice, address(usdc), 1_000e6, deadline));
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        faucet.claim(address(usdc), 1_000e6, deadline, abi.encodePacked(r, s, v));
        assertEq(usdc.balanceOf(alice), before + 1_000e6);
        vm.prank(alice);
        vm.expectRevert();
        faucet.claim(address(usdc), 1_000e6, deadline, abi.encodePacked(r, s, v));
        (v, r, s) = vm.sign(signerPk, faucet.claimDigest(bob, address(strike), 5_000e18, deadline));
        vm.prank(bob);
        faucet.claim(address(strike), 5_000e18, deadline, abi.encodePacked(r, s, v));
        assertEq(strike.balanceOf(bob), 5_000e18);
        vm.prank(alice);
        vm.expectRevert(Faucet.BadSignature.selector);
        faucet.claim(address(strike), 5_000e18, deadline, abi.encodePacked(r, s, v));
    }
}
