// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HyperAccount} from "../src/HyperAccount.sol";
import {HyperAccountFactory} from "../src/HyperAccountFactory.sol";
import {FeeEscrowRef} from "../src/FeeEscrowRef.sol";
import {IAccountFactory} from "../src/interfaces/IStrike.sol";

/// @notice Deploys the real-execution trading contracts: HyperAccount implementation and factory, plus a fee
/// escrow wired to that factory. USDC is Circle's USDC on HyperEVM (the only USDC that moves to
/// Hyperliquid). On testnet (998) a funding recipient may be set; on mainnet (999) the factory is deployed
/// paused (unless START_PAUSED=false) and can never take a funding recipient. With SAFE_ADDRESS set, the factory and escrow are handed to
/// that multisig in the same run (after the operator and wiring are set).
contract DeployHyperAccounts is Script {
    function run() external {
        require(block.chainid == 998 || block.chainid == 999, "HyperEVM only");
        bool mainnet = block.chainid == 999;
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        address owner = vm.addr(pk);
        address usdc = vm.envAddress("USDC_ADDRESS");
        address cdw = vm.envAddress("CORE_DEPOSIT_WALLET");
        address operator = vm.envAddress("OPERATOR_ADDRESS");
        address quoteSigner = vm.envAddress("QUOTE_SIGNER_ADDRESS");
        address funding = vm.envOr("FUNDING_RECIPIENT", address(0));
        address safe = vm.envOr("SAFE_ADDRESS", address(0));
        bool startPaused = vm.envOr("START_PAUSED", mainnet);
        require(!mainnet || funding == address(0), "no funding recipient on mainnet");

        vm.startBroadcast(pk);
        HyperAccount impl = new HyperAccount();
        HyperAccountFactory factory = new HyperAccountFactory(owner, usdc, cdw, quoteSigner, address(impl), !mainnet);
        FeeEscrowRef escrow = new FeeEscrowRef(owner, IERC20(usdc));

        factory.setEscrow(address(escrow));
        factory.setOperator(operator, true);
        escrow.setFactory(IAccountFactory(address(factory)));
        escrow.setOperator(operator, true);
        if (funding != address(0)) factory.setFundingRecipient(funding);
        if (startPaused) factory.setPaused(true);
        if (safe != address(0)) {
            factory.setOwner(safe);
            escrow.setOwner(safe);
        }
        vm.stopBroadcast();

        string memory o = "hyper";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "owner", safe == address(0) ? owner : safe);
        vm.serializeAddress(o, "usdcHyperEvm", usdc);
        vm.serializeAddress(o, "coreDepositWallet", cdw);
        vm.serializeAddress(o, "accountImplementation", address(impl));
        vm.serializeAddress(o, "accountFactory", address(factory));
        vm.serializeAddress(o, "feeEscrow", address(escrow));
        string memory json = vm.serializeAddress(o, "fundingRecipient", funding);
        vm.writeJson(json, string.concat("./deployments/hyperaccount-", vm.toString(block.chainid), ".json"));
        console2.log("factory", address(factory));
    }
}
