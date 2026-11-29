// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console2} from "forge-std/Test.sol";

import {IOracleAdapter} from "../../src/interfaces/IOracleAdapter.sol";
import {PythAccumulatorAdapter} from "../../src/adapters/PythAccumulatorAdapter.sol";
import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {WritTestUSDC} from "../../src/orderbook/WritTestUSDC.sol";

/// @notice O1 on a GIWA Sepolia fork, with real signed Pyth BTC/USD updates.
///
/// Hermes was not reachable for this run (no PYTH_API_KEY in the environment),
/// so the signed updates come from the calldata of the live desk's own
/// settlement transactions on GIWA Sepolia (public chain data, not mocks):
///   A 0x58f8636e42aff0fa41f065f72c7aca8cc4841c07601a0af70edc3b76447da36c (block 42605013), anchor 1795950000
///   B 0xb7c67570123ae4a5113b693405f07489c451f01519d7b29465f4ca733faaea94 (block 42607654), anchor 1795952700
///   C 0xe2aab7ce265cf244d7d560b5e35fbae99908692398ed4ec4dd01663017d068c4 (block 42608612), anchor 1795953600
/// A new PythAccumulatorAdapter instance with the pilot's parameters
/// (settlementWindow 60 s, maxConfBps 100) verifies them; the clearing contract
/// then runs the normal path on B and the fallback path on C (F = T + 300 s).
///
/// Run: forge test --match-contract OracleProofForkTest --fork-url https://sepolia-rpc.giwa.io -vv
contract OracleProofForkTest is Test {
    bytes constant PROOF_A = hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000277504e4155010000000124010000000103016c332f4fa347d2bae4979c0e13602ed38c8f0ad89141ff6d9056b3b120e72d6f0fcaff3824062bab38b3caac584f4747812875b880f9442669f0b2f01b6e503001021562f93a279952f8ca24628c6996853b149d8f638a00c2b868bb87932c74ee084157cc9201d4042aa053a047f72c820e4d4ab49704da4138f9da345ddca24e560004002412d9a72d3ec5769ff0a4b049ecbc100266b0824da6115bace97e55d1b70c6d7ed8a8f57f41bccf3f0f74b90b781c6a8ab5f4338269856786f53a5a00a1f2016b0c05b000000000001a507974686e6574507974686e6574507974686e6574507974686e657450797468000000085cf071c0004155575600000000085cf071c0000000000d7f00d35b226df6283c107f6d1b2c4f119e20b101005500e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43000005512ac27109000000008dcca6defffffff8000000006b0c05b0000000006b0c05af0000055330cfa8e0000000009ddffdac0c2e1d21ecf1248deff0542b8c3aab48ff4cd3324823cbb53964d5756fefcd5ea1670353a4ccf546521c4515e7fbfe2cf27bf93592d2a63114e4c66513482e88d7ca1d891718156ad4ed1e9428b2e4206b17726a2fc5f0858d846ffd369d4dccd89baffff7df4e814c6f54c6fc347261ff08f1e8fd2597021bb4e5658343d7e82c055d14969527ac0baeb21fb3a39e0ea117d8a72fa0e9a6d3e9a37c249f761ed3911118583fed664af2b9cb110f3afeb57851662c794d23af444d6b4cbfcbda975d34112855c439cba5d6c434bc3710987150c08c81b0283bc5886b9e80842f462f1dc3453f09c4749998d127776547c6000000000000000000";
    bytes constant PROOF_B = hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000277504e4155010000000124010000000103002bd4a9c1ef419cfc0e05527e3aa371e0affd2d08420c9d962724dd9e0161edf60cab165819025e27b0320f2df590b993986b0faef7fb0dda69b85bf36c5051d700013e7f2fc26c0048510d6cbe41e622dc2fe385959d4cfdb5a2804bcea21751f574772990c85330dabb2f7018805294b16f930b523ad4419d6e9370c73a7486fab80004771ac0d7d743517d73941153cc8e9601ee81156689bf00275fefd1668b320e862367c3eec70915c3981cc3bfe733847d2fddec6d45726e918f49a00475e50080006b0c103c00000000001a507974686e6574507974686e6574507974686e6574507974686e657450797468000000085cf144b0004155575600000000085cf144b00000000041e11ddd7287a07da395426fee5a542fbe8e808401005500e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b430000055ca79f7a8b00000000bb509ff5fffffff8000000006b0c103c000000006b0c103b000005563987d6d0000000009f9009340c789720008f75d44e34bb8023b5a5d53108f43b545edc53a7f0ba059994b1647ab830e7d0e723a4963b5c749d8eeb925cf31bcfe164e778c84f90e9465290505efb96dcced3250d4fd93008aef37910ce96547b9999a4a91baf039a0dbe8ae7444edd5690ef843e27be67edb7d02d662f1af5d82f9ed0e82a208311b10cf1fe1da0fccc4129dfacadcd349e9204a2695c4e13c4e60ee08c0ee247737a62531eb3a970ea4e76449cd118dd73fb25aee42f72fe1400b368605cebfb91434788033ddace7aa9ca213817767ec3e9b65c125069474d8e759b3c832d17aadc89ed7291111b8d7b3ca5478f339d623d54a4d885000000000000000000";
    bytes constant PROOF_C = hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000277504e41550100000001240100000001030152dcb048ef3e05900271dda2bd66d95a1413e32d2d7dca049e6e3f3448291c1b086f53ccaad6c633733bae5c11aac7d875d85ca5a2d7ed62f1b0042232d168d10102f25d76eb8ca800fd490bd312fed7015fd8920a513fa02277cf2f037f95d2a16e413d0ef73e0fb4521a7ef0b2ce5667df613b9fa733f1f1eff1cc629d9d806b110004edb63317deaa11666c5007264a287da37e3684875261ac9a2ca97aaa4e85d8f47716473c8cff64ffa387d1deb9a5eed579fb969c7eab5613667892c0871dfdf4006b0c13c000000000001a507974686e6574507974686e6574507974686e6574507974686e657450797468000000085cf18b00004155575600000000085cf18b0000000000ab4d4f7f5fff3f981d2ba70b30297c91db71116f01005500e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b430000055e9353226900000000cb71da17fffffff8000000006b0c13c0000000006b0c13bf00000557d057841000000000a2d744c80c77292321705e1d316b8c64ac59354e57b9902060841967be9ba7994d09cd7fb6f45d19f43dab23cd08bd55180c3ad52ee6a39b026c3356af215547945ab826ab30c515396ecc5dd688803a3cdaadafa2a73ed3694f4bbc4780b5fcdae8d75c83273b24c7d9f682a395d2cdba0e2c0a629f1fdda9f0897c75e3b3809f1b4e048188b16a5bcb4b55269d5a60c827696c54f67c6c77e9aa0c635696cd090e871bdbff1d9da50632f23b3328aaf0f40f577770f03aa11d6815915de124c83d845e073be9c5e4df1daef74eff9aad746b76796e6d8d5a544bab324ac3f6c6cc8b7cb940d09ec21a93c125dec3923074ea2c82000000000000000000";
    uint64 constant ANCHOR_A = 1795950000;
    uint64 constant ANCHOR_B = 1795952700;
    uint64 constant ANCHOR_C = 1795953600;

    bytes32 constant FEED = 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;
    bytes32 constant PYTHNET_EMITTER = 0x507974686e6574507974686e6574507974686e6574507974686e657450797468;

    PythAccumulatorAdapter adapter;

    function setUp() public {
        if (block.chainid != 91342) vm.skip(true);
        address[] memory g = new address[](5);
        g[0] = 0x41534bB176E461A3fb30479400f210549eCCE638;
        g[1] = 0x6502987B62F21Cab7eb5cCd8f0173084b60d5B41;
        g[2] = 0x44A3e8F6a382412CF6BB90A3F8106e68977476C9;
        g[3] = 0x13Edc776d3063549fdB0702Af182Edc905A539d4;
        g[4] = 0x3af088854bB768065f4929e5BbdfA4Cbb04C9aF9;
        adapter = new PythAccumulatorAdapter(FEED, 1, g, 26, PYTHNET_EMITTER, 60, 100, address(this));
    }

    function test_O1_adapterAcceptsRealUpdates() public {
        console2.log("fork block", block.number);
        uint64 a = adapter.getSettlementPrice(ANCHOR_A, PROOF_A);
        uint64 b = adapter.getSettlementPrice(ANCHOR_B, PROOF_B);
        uint64 c = adapter.getSettlementPrice(ANCHOR_C, PROOF_C);
        console2.log("price A (1e8)", a);
        console2.log("price B (1e8)", b);
        console2.log("price C (1e8)", c);
        assertEq(a, 5846167875849);
        assertEq(b, 5895507376779);
        assertEq(c, 5903756763753);
    }

    function test_O1_windowRejectsLateTick() public {
        // The tick at ANCHOR_B is 100 s after this anchor: outside the 60 s window.
        vm.expectRevert();
        adapter.getSettlementPrice(ANCHOR_B - 100, PROOF_B);
        // A later anchor cannot reuse a tick whose previous publish is not before it.
        vm.expectRevert();
        adapter.getSettlementPrice(ANCHOR_B + 1, PROOF_B);
    }

    function test_O1_clearingNormalAndFallback() public {
        vm.warp(ANCHOR_B - 2 hours);
        WritTestUSDC token = new WritTestUSDC(address(this));
        WritClearing clearing = new WritClearing(token, IOracleAdapter(address(adapter)), address(this), address(0xF111));
        token.bindClearing(address(clearing));

        // Normal path: series expiring at ANCHOR_B, proof B.
        uint256 normal = clearing.listSeries(ANCHOR_B, 58_000, true);
        // Fallback path: series whose F = T + 300 s is ANCHOR_C, proof C; no normal price.
        uint256 fb = clearing.listSeries(ANCHOR_C - 300, 58_000, true);

        vm.warp(ANCHOR_C + 10);
        clearing.recordNormal(normal, PROOF_B);
        WritClearing.Series memory n = clearing.getSeries(normal);
        assertEq(n.state, 1);
        assertEq(n.price1e8, 5895507376779);

        clearing.recordFallback(fb, PROOF_C);
        assertEq(clearing.getSeries(fb).state, 0); // recorded, not final
        vm.warp(ANCHOR_C - 300 + 7 days);
        clearing.finalizeAfterDeadline(fb);
        WritClearing.Series memory f = clearing.getSeries(fb);
        assertEq(f.state, 1);
        assertEq(f.price1e8, 5903756763753);
        console2.log("normal payoff/lot (1e6)", n.payoffPerLot);
        console2.log("fallback payoff/lot (1e6)", f.payoffPerLot);
    }
}
