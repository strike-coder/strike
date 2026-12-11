// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {HyperAccount} from "../src/HyperAccount.sol";
import {HyperAccountFactory} from "../src/HyperAccountFactory.sol";
import {FeeEscrowRef} from "../src/FeeEscrowRef.sol";
import {Quote, IAccountFactory} from "../src/interfaces/IStrike.sol";

/// @dev Stand-ins for Hyperliquid's system contracts, planted at their real addresses with vm.etch.
contract MockCoreWriter {
    bytes[] public actions;

    function sendRawAction(bytes calldata data) external {
        actions.push(data);
    }

    function count() external view returns (uint256) {
        return actions.length;
    }

    function last() external view returns (bytes memory) {
        return actions[actions.length - 1];
    }
}

/// @dev Spot balance precompile (0x801): (user, token) -> (total, hold, entryNtl).
contract MockSpotBalance {
    mapping(address => uint64) public total;

    function set(address user, uint64 v) external {
        total[user] = v;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        (address user,) = abi.decode(input, (address, uint64));
        return abi.encode(total[user], uint64(0), uint64(0));
    }
}

/// @dev Account margin summary precompile (0x80F): (perpDex, user) -> (accountValue, marginUsed, ntlPos, rawUsd).
contract MockMargin {
    mapping(address => int64) public value;

    function set(address user, int64 v) external {
        value[user] = v;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        (, address user) = abi.decode(input, (uint32, address));
        return abi.encode(value[user], uint64(0), uint64(0), int64(0));
    }
}

/// @dev Circle's CoreDepositWallet: pulls USDC from the caller.
contract MockCoreDepositWallet {
    IERC20 public immutable usdc;
    mapping(address => uint256) public deposited;
    uint32 public lastDex;

    constructor(IERC20 usdc_) {
        usdc = usdc_;
    }

    function deposit(uint256 amount, uint32 dex) external {
        usdc.transferFrom(msg.sender, address(this), amount);
        deposited[msg.sender] += amount;
        lastDex = dex;
    }
}

contract HyperAccountTest is Test {
    address constant CORE_WRITER = 0x3333333333333333333333333333333333333333;
    address constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801;
    address constant MARGIN = 0x000000000000000000000000000000000000080F;
    address constant HYPE_SYSTEM = 0x2222222222222222222222222222222222222222;
    address constant USDC_SYSTEM = 0x2000000000000000000000000000000000000000;

    address owner = address(0xA11CE);
    address operator = address(0x0B0B);
    address alice = address(0xA1);
    address mallory = address(0xBAD);
    address agentWallet = address(0xA6E7);
    address fundingAcct = address(0xF00D);
    uint256 signerPk = 0xBEEF;
    address signer;

    TestUSDC usdc;
    HyperAccountFactory factory;
    HyperAccountFactory testnetFactory;
    FeeEscrowRef escrow;
    MockCoreDepositWallet cdw;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerPk);
        vm.etch(CORE_WRITER, address(new MockCoreWriter()).code);
        vm.etch(SPOT_BALANCE, address(new MockSpotBalance()).code);
        vm.etch(MARGIN, address(new MockMargin()).code);

        vm.startPrank(owner);
        usdc = new TestUSDC(owner);
        cdw = new MockCoreDepositWallet(IERC20(address(usdc)));
        HyperAccount impl = new HyperAccount();
        factory = new HyperAccountFactory(owner, address(usdc), address(cdw), signer, address(impl), false);
        testnetFactory = new HyperAccountFactory(owner, address(usdc), address(cdw), signer, address(impl), true);
        escrow = new FeeEscrowRef(owner, usdc);
        factory.setEscrow(address(escrow));
        factory.setOperator(operator, true);
        escrow.setFactory(IAccountFactory(address(factory)));
        escrow.setOperator(operator, true);
        testnetFactory.setOperator(operator, true);
        usdc.mint(alice, 10_000e6);
        vm.stopPrank();
        vm.deal(operator, 10 ether);
    }

    // ------------------------------------------------------------------ helpers

    function _quote(HyperAccountFactory f, address user, bytes32 pid, address acct, uint256 deposit, uint256 fee)
        internal
        view
        returns (Quote memory q, bytes memory sig)
    {
        q = Quote({
            positionId: pid,
            owner: user,
            account: acct,
            market: 1,
            isCall: true,
            strike: 1500e8,
            expiry: uint64(block.timestamp + 7 days),
            budget: 100e6,
            deposit: deposit,
            engineFee: fee,
            reservationNonce: bytes32(0),
            deadline: uint64(block.timestamp + 90),
            quoteDigest: keccak256("quote-document")
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, f.quoteHash(q));
        sig = abi.encodePacked(r, s, v);
    }

    /// Alice creates, funds and authorizes a position: 200 deposit, 3 engine fee.
    function _authorized(bytes32 pid) internal returns (HyperAccount a) {
        vm.prank(alice);
        a = HyperAccount(factory.createAccount(pid, 1));
        (Quote memory q, bytes memory sig) = _quote(factory, alice, pid, address(a), 200e6, 3e6);
        vm.prank(alice);
        usdc.transfer(address(a), 203e6);
        vm.prank(alice);
        a.authorizeQuote(q, sig);
    }

    /// Operator activates, funds Hyperliquid, approves the agent and confirms the open.
    function _opened(bytes32 pid) internal returns (HyperAccount a) {
        a = _authorized(pid);
        vm.startPrank(operator);
        a.activate{value: 0.02 ether}();
        a.fundCore(200e6);
        a.approveAgent(agentWallet);
        a.markOpened(200e6);
        vm.stopPrank();
        // Hyperliquid now holds the equity for this address.
        MockMargin(MARGIN).set(address(a), 200e6);
    }

    /// Simulates Hyperliquid returning `amount` to the account on HyperEVM and emptying its Core balances.
    function _returned(HyperAccount a, uint256 amount) internal {
        MockMargin(MARGIN).set(address(a), 0);
        MockSpotBalance(SPOT_BALANCE).set(address(a), 0);
        vm.prank(owner);
        usdc.mint(address(a), amount);
    }

    // ------------------------------------------------------------------ lifecycle

    function test_FullLifecycleMainnetMode() public {
        HyperAccount a = _opened("p1");
        assertEq(uint8(a.state()), uint8(HyperAccount.State.Active));
        assertEq(cdw.deposited(address(a)), 200e6, "deposit went through CoreDepositWallet, credited to the account itself");
        assertEq(cdw.lastDex(), type(uint32).max, "deposits land in spot");
        assertEq(HYPE_SYSTEM.balance, 0.02 ether, "activation HYPE forwarded to Hyperliquid");
        assertEq(a.agent(), agentWallet);

        bytes memory approve = MockCoreWriter(CORE_WRITER).last();
        assertEq(approve, abi.encodePacked(uint8(1), uint24(9), abi.encode(agentWallet, "")));

        vm.prank(alice);
        a.requestClose();
        vm.startPrank(operator);
        a.classTransfer(214e6, false);
        a.returnToEvm(214e8);
        vm.stopPrank();
        assertEq(
            MockCoreWriter(CORE_WRITER).last(),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(USDC_SYSTEM, address(0), type(uint32).max, type(uint32).max, uint64(0), uint64(214e8)))
        );

        _returned(a, 214e6);
        vm.prank(operator);
        a.settle(1, 1e6);
        assertEq(a.finalEquity(), 214e6, "settlement records what actually came back");
        assertEq(usdc.balanceOf(address(a)), 214e6 + 2e6, "engine fee refund (3 - 1 accrued) lands in the account");

        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        a.withdraw();
        assertEq(usdc.balanceOf(alice) - before, 216e6);
        assertEq(uint8(a.state()), uint8(HyperAccount.State.Withdrawn));
    }

    function test_RevertWhen_SettleWhileFundsOnHyperliquid() public {
        HyperAccount a = _opened("p2");
        vm.prank(alice);
        a.requestClose();
        // Perp margin still there.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(HyperAccount.FundsOnCore.selector, uint64(0), int64(200e6)));
        a.settle(1, 0);
        // Moved to spot but not yet sent back.
        MockMargin(MARGIN).set(address(a), 0);
        MockSpotBalance(SPOT_BALANCE).set(address(a), 200e8);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(HyperAccount.FundsOnCore.selector, uint64(200e8), int64(0)));
        a.settle(1, 0);
        // Dust is tolerated.
        MockSpotBalance(SPOT_BALANCE).set(address(a), 100);
        MockMargin(MARGIN).set(address(a), 1);
        vm.prank(operator);
        a.settle(1, 0);
    }

    function test_FailOpenRefundsAfterFundsReturn() public {
        HyperAccount a = _authorized("p3");
        vm.prank(operator);
        a.fundCore(200e6);
        MockSpotBalance(SPOT_BALANCE).set(address(a), 200e8);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(HyperAccount.FundsOnCore.selector, uint64(200e8), int64(0)));
        a.failOpen();
        _returned(a, 200e6);
        vm.prank(operator);
        a.failOpen();
        vm.prank(alice);
        a.withdraw();
        assertEq(usdc.balanceOf(alice), 10_000e6, "deposit and engine fee both come back");
    }

    // ------------------------------------------------------------------ custody

    function test_RevertWhen_StrangersOrOwnerCallOperatorSteps() public {
        HyperAccount a = _authorized("p4");
        vm.deal(mallory, 1 ether);
        vm.startPrank(mallory);
        vm.expectRevert(HyperAccount.NotOperator.selector);
        a.fundCore(1e6);
        vm.expectRevert(HyperAccount.NotOperator.selector);
        a.approveAgent(mallory);
        vm.expectRevert(HyperAccount.NotOperator.selector);
        a.activate{value: 0.02 ether}();
        vm.expectRevert(HyperAccount.NotOperator.selector);
        a.returnToEvm(1);
        vm.expectRevert(HyperAccount.NotOwner.selector);
        a.withdraw();
        vm.stopPrank();
        // The owner can't skip the engine while it is alive.
        vm.startPrank(alice);
        vm.expectRevert(HyperAccount.NotOperator.selector);
        a.fundCore(1e6);
        vm.expectRevert(HyperAccount.EngineNotSilent.selector);
        a.returnToEvm(1);
        vm.expectRevert(HyperAccount.EngineNotSilent.selector);
        a.emergencySettle();
        vm.stopPrank();
    }

    function test_RevertWhen_OperatorWithdrawsOrFundsMoreThanHeld() public {
        HyperAccount a = _authorized("p5");
        vm.startPrank(operator);
        vm.expectRevert(HyperAccount.NotOwner.selector);
        a.withdraw();
        vm.expectRevert(abi.encodeWithSelector(HyperAccount.TooMuch.selector, 201e6, 200e6));
        a.fundCore(201e6);
        vm.stopPrank();
    }

    /// Whatever the operator does, USDC only ever sits in the account, CoreDepositWallet (credited to this
    /// same address on Hyperliquid), the escrow, or with the owner.
    function testFuzz_OperatorCannotMoveUsdcElsewhere(uint96 a1, uint96 a2, uint64 ntl, uint64 wei_) public {
        HyperAccount a = _authorized("p6");
        uint256 first = bound(a1, 0, 200e6);
        uint256 second = bound(a2, 0, 200e6 - first);
        vm.startPrank(operator);
        a.fundCore(first);
        a.classTransfer(ntl, true);
        a.fundCore(second);
        a.returnToEvm(wei_);
        a.approveAgent(mallory);
        vm.stopPrank();
        uint256 inAccount = usdc.balanceOf(address(a));
        uint256 inCdw = usdc.balanceOf(address(cdw));
        uint256 inEscrow = usdc.balanceOf(address(escrow));
        assertEq(inAccount + inCdw + inEscrow, 203e6, "every dollar is accounted for");
        assertEq(cdw.deposited(address(a)), inCdw, "everything in CoreDepositWallet is credited to the account");
        assertEq(usdc.balanceOf(mallory), 0);
        assertEq(usdc.balanceOf(operator), 0);
    }

    // ------------------------------------------------------------------ testnet funding path

    function test_TestnetFundingRecipient() public {
        vm.prank(owner);
        vm.expectRevert(HyperAccountFactory.FundingNotAllowed.selector);
        factory.setFundingRecipient(fundingAcct);

        vm.startPrank(owner);
        testnetFactory.setFundingRecipient(fundingAcct);
        FeeEscrowRef esc2 = new FeeEscrowRef(owner, usdc);
        testnetFactory.setEscrow(address(esc2));
        esc2.setFactory(IAccountFactory(address(testnetFactory)));
        vm.stopPrank();

        vm.prank(alice);
        HyperAccount a = HyperAccount(testnetFactory.createAccount("t1", 1));
        (Quote memory q, bytes memory sig) = _quote(testnetFactory, alice, "t1", address(a), 100e6, 0);
        vm.startPrank(alice);
        usdc.transfer(address(a), 100e6);
        a.authorizeQuote(q, sig);
        vm.stopPrank();
        vm.prank(operator);
        a.fundCore(100e6);
        assertEq(usdc.balanceOf(fundingAcct), 100e6, "testnet: USDC goes to the funding account");
        assertEq(cdw.deposited(address(a)), 0);
    }

    // ------------------------------------------------------------------ silent engine

    function test_OwnerEscapesWhenEngineSilent() public {
        HyperAccount a = _opened("p7");
        vm.warp(block.timestamp + 31 minutes);
        assertTrue(a.engineSilent());

        vm.startPrank(alice);
        a.emergencyOrder(1, false, 1400e8, 0.13e8);
        assertEq(uint8(a.state()), uint8(HyperAccount.State.Closing));
        assertEq(
            MockCoreWriter(CORE_WRITER).last(),
            abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(1), false, uint64(1400e8), uint64(0.13e8), true, uint8(3), uint128(0))),
            "a reduce-only IOC: the owner can only close, never add risk"
        );
        a.classTransfer(199e6, false);
        a.returnToEvm(199e8);
        vm.stopPrank();

        _returned(a, 199e6);
        uint256 before = usdc.balanceOf(alice);
        vm.startPrank(alice);
        a.emergencySettle();
        a.withdraw();
        vm.stopPrank();
        assertEq(usdc.balanceOf(alice) - before, 199e6 + 3e6, "the engine fee is refunded in full");
    }

    function test_HeartbeatKeepsOwnerFromSkippingEngine() public {
        HyperAccount a = _opened("p8");
        vm.warp(block.timestamp + 25 minutes);
        vm.prank(operator);
        factory.heartbeat();
        vm.warp(block.timestamp + 25 minutes);
        assertFalse(a.engineSilent());
        vm.prank(alice);
        vm.expectRevert(HyperAccount.EngineNotSilent.selector);
        a.emergencyOrder(1, false, 1400e8, 0.13e8);
    }

    function test_SilentAfterExpiryEvenWithHeartbeat() public {
        HyperAccount a = _opened("p9");
        vm.warp(block.timestamp + 7 days + 2 hours + 1);
        vm.prank(operator);
        factory.heartbeat();
        assertTrue(a.engineSilent(), "a position left open past expiry plus grace counts as abandoned");
    }

    function test_RevertWhen_SilenceOutOfBounds() public {
        vm.startPrank(owner);
        vm.expectRevert(HyperAccountFactory.BadSilence.selector);
        factory.setSilence(1 minutes, 1 hours);
        vm.expectRevert(HyperAccountFactory.BadSilence.selector);
        factory.setSilence(2 days, 1 hours);
        factory.setSilence(1 hours, 1 days);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ reuse

    function test_ReuseAccountForNextPosition() public {
        HyperAccount a = _opened("r1");
        vm.prank(alice);
        a.requestClose();
        _returned(a, 200e6);
        vm.prank(operator);
        a.settle(1, 0);
        vm.prank(alice);
        a.withdraw();

        vm.prank(mallory);
        vm.expectRevert(HyperAccountFactory.NotAccountOwner.selector);
        factory.reuseAccount(address(a), "r2", 1);

        vm.prank(alice);
        factory.reuseAccount(address(a), "r2", 1);
        assertEq(a.positionId(), bytes32("r2"));
        assertEq(uint8(a.state()), uint8(HyperAccount.State.Created));
        assertEq(a.sentToCore(), 0);
        assertEq(factory.accountOf("r2"), address(a));

        (Quote memory q, bytes memory sig) = _quote(factory, alice, "r2", address(a), 100e6, 1e6);
        vm.startPrank(alice);
        usdc.transfer(address(a), 101e6);
        a.authorizeQuote(q, sig);
        vm.stopPrank();
        assertEq(uint8(a.state()), uint8(HyperAccount.State.Opening));
    }

    function test_RevertWhen_ReuseBeforeWithdraw() public {
        HyperAccount a = _opened("r3");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperAccount.WrongState.selector, HyperAccount.State.Active));
        factory.reuseAccount(address(a), "r4", 1);
    }
}
