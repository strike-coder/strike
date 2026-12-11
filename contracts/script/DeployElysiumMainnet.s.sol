// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StakingRef} from "../src/StakingRef.sol";

interface IERC20Meta {
    function decimals() external view returns (uint8);
    function totalSupply() external view returns (uint256);
    function symbol() external view returns (string memory);
}

/// @notice Elysium MAINNET token-side deploy, run right after STRIKE launches on LaunchCraft.
/// Deploys only the staking contract (stream 0 = USDC fee share, streams 1-2 = STRIKE).
/// Buy-and-burn needs no contract: the keeper buys STRIKE on the LaunchCraft router and calls
/// STRIKE.burn() (LaunchCraft tokens are ERC20Burnable). See docs/MAINNET_TOKEN_RUNBOOK.md.
///
/// Env: DEPLOYER_KEY, STRIKE_ADDRESS, KEEPER_ADDRESS. Optional: SAFE_ADDRESS (ownership handed to it after
/// the keeper is set), USDC_ELYSIUM, COOLDOWN_SECONDS, OUT_FILE.
contract DeployElysiumMainnet is Script {
    /// @dev Canonical bridged USDC on Elysium mainnet (6 decimals).
    address constant USDC_ELYSIUM = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;

    function run() external {
        require(block.chainid == 99901, "Elysium mainnet only");
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        address owner = vm.addr(pk);
        address strike = vm.envAddress("STRIKE_ADDRESS");
        address keeper = vm.envAddress("KEEPER_ADDRESS");
        address usdc = vm.envOr("USDC_ELYSIUM", USDC_ELYSIUM);
        uint256 cooldown = vm.envOr("COOLDOWN_SECONDS", uint256(7 days));
        address safe = vm.envOr("SAFE_ADDRESS", address(0));
        if (safe != address(0)) require(safe.code.length > 0, "Safe has no code on Elysium");

        // Sanity checks on the token before spending gas.
        require(strike.code.length > 0, "STRIKE has no code");
        require(usdc.code.length > 0, "USDC has no code");
        require(IERC20Meta(strike).decimals() == 18, "STRIKE decimals != 18");
        require(IERC20Meta(usdc).decimals() == 6, "USDC decimals != 6");
        require(IERC20Meta(strike).totalSupply() > 0, "STRIKE supply is 0");
        console2.log("STRIKE", strike, IERC20Meta(strike).symbol());

        vm.startBroadcast(pk);
        StakingRef staking = new StakingRef(
            owner, IERC20(strike), IERC20(usdc), cooldown, [uint256(10_000e18), 50_000e18, 250_000e18]
        );
        staking.setOperator(keeper, true);
        if (safe != address(0)) staking.setOwner(safe);
        vm.stopBroadcast();

        string memory o = "elysium";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "owner", safe != address(0) ? safe : owner);
        vm.serializeAddress(o, "keeper", keeper);
        vm.serializeAddress(o, "strikeToken", strike);
        vm.serializeAddress(o, "usdcElysium", usdc);
        vm.serializeUint(o, "cooldownSeconds", cooldown);
        vm.serializeUint(o, "deployedBlock", block.number);
        string memory json = vm.serializeAddress(o, "staking", address(staking));
        vm.writeJson(json, vm.envOr("OUT_FILE", string("./deployments/elysium-99901.json")));
        console2.log("staking", address(staking));
    }
}
