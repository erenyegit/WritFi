// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";

import {IOracleAdapter} from "../src/interfaces/IOracleAdapter.sol";
import {PythAccumulatorAdapter} from "../src/adapters/PythAccumulatorAdapter.sol";
import {WritClearing} from "../src/orderbook/WritClearing.sol";
import {WritTestUSDC} from "../src/orderbook/WritTestUSDC.sol";

/// @notice Deploys the isolated orderbook prototype: a new test token, a new
/// PythAccumulatorAdapter instance (same guardian keys as the live desk, 60 s
/// settlement window, 1% max confidence) and the clearing contract. Nothing of
/// the existing desk is touched or reused.
///
/// Env (all prefixed ORDERBOOK_: forge also loads contracts/.env, which holds
/// the desk's own deploy settings, and none of those names may leak in):
///   ORDERBOOK_DEPLOYER_PRIVATE_KEY  deployer; becomes owner and treasury unless given
///   ORDERBOOK_FILLER_ADDRESS        the only address allowed to call fill()
///   ORDERBOOK_TREASURY              optional, receives the 5,000,000 genesis mint
///   ORDERBOOK_BTC_USD_FEED_ID       optional, Pyth BTC/USD feed id (default below)
///   ORDERBOOK_REUSE_ADAPTER         optional, reuse an orderbook adapter deployed earlier
///   ORDERBOOK_VAULT_FUNDING         optional, whole USDC moved from the treasury into
///                                   the vault (only when the treasury is the deployer)
///
/// Run (GIWA Sepolia, by the owner); the dry run (without --broadcast) prints
/// the deployer, filler, treasury and vault settings first:
///   forge script script/DeployOrderbook.s.sol --rpc-url giwa_sepolia --broadcast
contract DeployOrderbook is Script {
    uint32 constant GUARDIAN_SET_INDEX = 1;
    uint16 constant PYTHNET_CHAIN_ID = 26;
    bytes32 constant PYTHNET_EMITTER = 0x507974686e6574507974686e6574507974686e6574507974686e657450797468;
    bytes32 constant DEFAULT_FEED = 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;

    function _guardians() internal pure returns (address[] memory g) {
        g = new address[](5);
        g[0] = 0x41534bB176E461A3fb30479400f210549eCCE638;
        g[1] = 0x6502987B62F21Cab7eb5cCd8f0173084b60d5B41;
        g[2] = 0x44A3e8F6a382412CF6BB90A3F8106e68977476C9;
        g[3] = 0x13Edc776d3063549fdB0702Af182Edc905A539d4;
        g[4] = 0x3af088854bB768065f4929e5BbdfA4Cbb04C9aF9;
    }

    function run() external {
        require(block.chainid == 91342, "not GIWA Sepolia");
        uint256 deployerKey = vm.envUint("ORDERBOOK_DEPLOYER_PRIVATE_KEY");
        address filler = vm.envAddress("ORDERBOOK_FILLER_ADDRESS");
        address deployer = vm.addr(deployerKey);
        address treasury = vm.envOr("ORDERBOOK_TREASURY", deployer);
        bytes32 feedId = vm.envOr("ORDERBOOK_BTC_USD_FEED_ID", DEFAULT_FEED);
        address adapterAddr = vm.envOr("ORDERBOOK_REUSE_ADAPTER", address(0));
        uint256 vaultFunding = vm.envOr("ORDERBOOK_VAULT_FUNDING", uint256(0));
        require(filler != address(0) && filler != deployer, "filler must be its own key");

        // Check these in the dry run before adding --broadcast.
        console2.log("deployer (owner)", deployer);
        console2.log("filler", filler);
        console2.log("treasury", treasury);
        console2.log("adapter", adapterAddr == address(0) ? "new instance" : "reused");
        if (vaultFunding > 0 && treasury != deployer) console2.log("vault NOT funded: the treasury is not the deployer");
        else console2.log("vault funding (tUSDC)", vaultFunding);

        vm.startBroadcast(deployerKey);
        if (adapterAddr == address(0)) {
            adapterAddr = address(
                new PythAccumulatorAdapter(
                    feedId, GUARDIAN_SET_INDEX, _guardians(), PYTHNET_CHAIN_ID, PYTHNET_EMITTER, 60, 100, deployer
                )
            );
        }
        WritTestUSDC token = new WritTestUSDC(treasury);
        WritClearing clearing = new WritClearing(token, IOracleAdapter(adapterAddr), deployer, filler);
        token.bindClearing(address(clearing));
        if (vaultFunding > 0 && treasury == deployer) {
            token.approve(address(clearing), vaultFunding * 1e6);
            clearing.fundVault(vaultFunding * 1e6);
        }
        vm.stopBroadcast();

        console2.log("ORDERBOOK_TOKEN", address(token));
        console2.log("ORDERBOOK_CLEARING", address(clearing));
        console2.log("ORDERBOOK_ADAPTER", adapterAddr);
        console2.log("ORDERBOOK_DEPLOY_BLOCK", block.number);
    }
}
