// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TestStrike} from "../src/TestStrike.sol";
import {TestUSDC} from "../src/TestUSDC.sol";
import {Faucet} from "../src/Faucet.sol";
import {StakingRef} from "../src/StakingRef.sol";
import {FeeReservationRef} from "../src/FeeReservationRef.sol";
import {BurnRef} from "../src/BurnRef.sol";
import {IStakingRewards} from "../src/interfaces/IStrike.sol";

/// @notice Deploys the Elysium-side testnet reference contracts. Testnet only: refuses other chains.
contract DeployElysium is Script {
    function run() external {
        require(block.chainid == 99801, "Elysium testnet only");
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        address owner = vm.addr(pk);
        address operator = vm.envAddress("SIM_OPERATOR_ADDRESS");
        address faucetSigner = vm.envAddress("FAUCET_SIGNER_ADDRESS");
        uint256 cooldown = vm.envOr("COOLDOWN_SECONDS", uint256(1 hours));

        vm.startBroadcast(pk);
        TestStrike strike = new TestStrike(owner);
        TestUSDC usdcE = new TestUSDC(owner);
        StakingRef staking = new StakingRef(owner, strike, usdcE, cooldown, [uint256(10_000e18), 50_000e18, 250_000e18]);
        FeeReservationRef reservation = new FeeReservationRef(owner, strike, IStakingRewards(address(staking)));
        BurnRef burner = new BurnRef(owner, usdcE, strike, 0.05e18);
        Faucet faucet = new Faucet(owner, faucetSigner);

        staking.setOperator(address(reservation), true);
        staking.setOperator(operator, true);
        reservation.setOperator(operator, true);
        burner.setOperator(operator, true);
        usdcE.setMinter(operator, true);

        strike.transfer(address(faucet), 200_000_000e18);
        strike.transfer(address(burner), 100_000_000e18);
        // Launch incentive (test value, DEC-07): 50,000,000 tSTRIKE over 26 weeks from existing supply.
        IERC20(address(strike)).approve(address(staking), 50_000_000e18);
        staking.notifyRewards(1, 50_000_000e18, 26 weeks);
        vm.stopBroadcast();

        string memory o = "elysium";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "owner", owner);
        vm.serializeAddress(o, "strikeToken", address(strike));
        vm.serializeAddress(o, "usdcElysium", address(usdcE));
        vm.serializeAddress(o, "staking", address(staking));
        vm.serializeAddress(o, "feeReservation", address(reservation));
        vm.serializeAddress(o, "burn", address(burner));
        string memory json = vm.serializeAddress(o, "faucetElysium", address(faucet));
        vm.writeJson(json, "./deployments/elysium-99801.json");
        console2.log("tSTRIKE", address(strike));
        console2.log("staking", address(staking));
    }
}
