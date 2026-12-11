// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Faucet} from "../src/Faucet.sol";
import {SimAccount} from "../src/SimAccount.sol";
import {SimAccountFactory} from "../src/SimAccountFactory.sol";
import {FeeEscrowRef} from "../src/FeeEscrowRef.sol";
import {SimLiquidity} from "../src/SimLiquidity.sol";
import {IAccountFactory} from "../src/interfaces/IStrike.sol";

/// @notice Deploys the HyperEVM-side testnet reference contracts (accounts, escrow, simulated liquidity).
/// Testnet only: runs on HyperEVM testnet (998) or, as a temporary fallback, Elysium testnet (99801).
contract DeployHyperEvm is Script {
    function run() external {
        require(block.chainid == 998 || block.chainid == 99801, "testnet only");
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        address owner = vm.addr(pk);
        address operator = vm.envAddress("SIM_OPERATOR_ADDRESS");
        address quoteSigner = vm.envAddress("QUOTE_SIGNER_ADDRESS");
        address faucetSigner = vm.envAddress("FAUCET_SIGNER_ADDRESS");

        // Redeploys can keep the existing test USDC and faucet so testers' balances carry over.
        address usdcExisting = vm.envOr("USDC_ADDRESS", address(0));
        address faucetExisting = vm.envOr("FAUCET_ADDRESS", address(0));

        vm.startBroadcast(pk);
        TestUSDC usdc = usdcExisting == address(0) ? new TestUSDC(owner) : TestUSDC(usdcExisting);
        SimAccount impl = new SimAccount();
        SimAccountFactory factory = new SimAccountFactory(owner, address(usdc), quoteSigner, address(impl));
        FeeEscrowRef escrow = new FeeEscrowRef(owner, usdc);
        SimLiquidity liq = new SimLiquidity(owner, usdc);
        Faucet faucet = faucetExisting == address(0) ? new Faucet(owner, faucetSigner) : Faucet(faucetExisting);

        factory.setWiring(address(escrow), address(liq));
        factory.setOperator(operator, true);
        escrow.setFactory(IAccountFactory(address(factory)));
        escrow.setOperator(operator, true);
        liq.setFactory(IAccountFactory(address(factory)));
        if (faucetExisting == address(0) || usdcExisting == address(0)) {
            faucet.setMintable(address(usdc), true);
            usdc.setMinter(address(faucet), true);
            usdc.setMinter(operator, true);
        }

        usdc.mint(address(liq), 10_000_000e6);
        vm.stopBroadcast();

        string memory o = "hyperevm";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "owner", owner);
        vm.serializeAddress(o, "usdcHyperEvm", address(usdc));
        vm.serializeAddress(o, "accountImplementation", address(impl));
        vm.serializeAddress(o, "accountFactory", address(factory));
        vm.serializeAddress(o, "feeEscrow", address(escrow));
        vm.serializeAddress(o, "simLiquidity", address(liq));
        string memory json = vm.serializeAddress(o, "faucetHyperEvm", address(faucet));
        vm.writeJson(json, string.concat("./deployments/hyperevm-", vm.toString(block.chainid), ".json"));
        console2.log("factory", address(factory));
    }
}
