// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {MockTickAdapter, OrderbookBase} from "./OrderbookBase.t.sol";

/// @notice Payoff, deficit, oracle paths, pending items and gas (C2-C4, C14-C16, C18, C22-C25).
contract ClearingSettlementTest is OrderbookBase {
    address L;
    address S;

    function setUp() public override {
        super.setUp();
        L = actor("long");
        S = actor("short");
    }

    function _c2(uint256 vault) internal returns (uint256 id) {
        if (vault > 0) {
            token.approve(address(clearing), vault);
            clearing.fundVault(vault);
        }
        id = listCall(100_000);
        fund(S, 20_000 * USDC);
        fund(L, 1 * USDC);
        open(id, S, L, 10, 1); // premium 0.1 USDC
        settleAt(id, 400_000);
    }

    // C2: K = 100,000, 10 lots, S = 400,000; vault 10,000 then 4,000.
    function test_C2_vaultCovers() public {
        uint256 id = _c2(10_000 * USDC);
        WritClearing.Series memory s = clearing.getSeries(id);
        assertEq(s.payoffPerLot, 3_000 * USDC);
        assertEq(s.deficit, 10_000 * USDC);
        assertEq(s.vaultDraw, 10_000 * USDC);
        assertEq(s.minted, 0);
        settleAll(id, addrs(L, S));
        assertEq(clearing.balance(L), 30_000 * USDC + 0.9e6);
        assertEq(clearing.balance(S), 0.1e6);
        assertEq(clearing.locked(S), 0);
        vm.prank(L);
        clearing.withdraw(30_000 * USDC);
        // Repeats change nothing.
        vm.expectRevert(WritClearing.SeriesNotOpen.selector);
        clearing.recordNormal(id, tick(s.expiry, 400_000e8));
        settleAll(id, addrs(L, S));
        assertEq(clearing.getSeries(id).minted, 0);
        assertEq(clearing.balance(S), 0.1e6);
    }

    function test_C2_vaultShort() public {
        uint256 supplyBefore = token.totalSupply();
        uint256 id = _c2(4_000 * USDC);
        WritClearing.Series memory s = clearing.getSeries(id);
        assertEq(s.vaultDraw, 4_000 * USDC);
        assertEq(s.minted, 6_000 * USDC);
        assertEq(token.totalSupply(), supplyBefore + 6_000 * USDC);
        settleAll(id, addrs(S, L)); // reverse order
        assertEq(clearing.balance(L), 30_000 * USDC + 0.9e6);
        vm.prank(L);
        clearing.withdraw(30_000 * USDC);
        assertEq(token.balanceOf(address(clearing)), clearing.balance(L) + clearing.balance(S) + clearing.vaultBalance());
    }

    // C3: many longs and shorts, a partial transfer, reverse settlement order, 1-lot series.
    function test_C3_manyAccounts() public {
        address[] memory longs = new address[](3);
        longs[0] = actor("l1");
        longs[1] = actor("l2");
        longs[2] = actor("l3");
        address s1 = actor("s1");
        address s2 = actor("s2");
        address s3 = actor("s3");
        uint256 id = listCall(100_000);
        fund(s1, 12_000 * USDC);
        fund(s2, 8_000 * USDC);
        fund(s3, 4_000 * USDC);
        for (uint256 i; i < 3; ++i) fund(longs[i], 100 * USDC);
        // s1 writes 6 (5 to l1, 1 to l2), s2 writes 4 (2 to l2, 2 to l3).
        open(id, s1, longs[0], 5, 10);
        open(id, s1, longs[1], 1, 10);
        open(id, s2, longs[1], 2, 10);
        open(id, s2, longs[2], 2, 10);
        // Partial transfer: s1 buys back 2 from new writer s3.
        WritClearing.Order memory back = order(s1, id, true, 2, 10, 2);
        back.reduceOnly = true;
        fill1(back, order(s3, id, false, 2, 10, 0), 2);
        assertEq(clearing.position(id, s1), -4);
        assertEq(clearing.getSeries(id).openInterest, 10);

        settleAt(id, 400_000);
        address[] memory all = new address[](6);
        all[0] = s3;
        all[1] = s2;
        all[2] = s1;
        all[3] = longs[2];
        all[4] = longs[1];
        all[5] = longs[0];
        uint256 before = _sum(all);
        settleAll(id, all);
        WritClearing.Series memory s = clearing.getSeries(id);
        uint256 longCredit = 10 * uint256(s.payoffPerLot);
        uint256 shortDebit = 10 * 2_000 * USDC;
        assertEq(_sum(all), before + longCredit - shortDebit);
        assertEq(longCredit - shortDebit, s.deficit);
        assertEq(token.balanceOf(address(clearing)), _sum(all) + clearing.vaultBalance());

        // 1-lot series.
        fund(s3, 2_000 * USDC);
        uint256 one = listCall(100_000);
        open(one, s3, longs[0], 1, 10);
        settleAt(one, 400_000);
        settleAll(one, addrs(longs[0], s3));
        assertEq(clearing.getSeries(one).deficit, 1_000 * USDC);
    }

    function _sum(address[] memory a) internal view returns (uint256 t) {
        for (uint256 i; i < a.length; ++i) t += clearing.balance(a[i]);
    }

    // C4: S = 3K gives no deficit; S = K pays nothing; calls and puts follow the formula.
    function test_C4_payoffFormula() public {
        uint256 c = listCall(50_000);
        fund(S, 1_000_000 * USDC);
        fund(L, 1_000 * USDC);
        open(c, S, L, 1, 1);
        settleAt(c, 150_000);
        assertEq(clearing.getSeries(c).payoffPerLot, 1_000 * USDC);
        assertEq(clearing.getSeries(c).deficit, 0);

        uint256 atm = listCall(50_000);
        open(atm, S, L, 1, 1);
        settleAt(atm, 50_000);
        assertEq(clearing.getSeries(atm).payoffPerLot, 0);

        uint256 otmCall = listCall(50_000);
        open(otmCall, S, L, 1, 1);
        settleAt(otmCall, 40_000);
        assertEq(clearing.getSeries(otmCall).payoffPerLot, 0);

        uint256 itmPut = listPut(50_000);
        open(itmPut, S, L, 1, 1);
        settleAt(itmPut, 40_000);
        assertEq(clearing.getSeries(itmPut).payoffPerLot, 100 * USDC);

        uint256 otmPut = listPut(50_000);
        open(otmPut, S, L, 1, 1);
        settleAt(otmPut, 60_000);
        assertEq(clearing.getSeries(otmPut).payoffPerLot, 0);

        // Fractional USD is floored once per series: (50,123.456 - 50,000) * 0.01 = 1.23456 -> 1.234560
        uint256 frac = listCall(50_000);
        open(frac, S, L, 1, 1);
        WritClearing.Series memory f = clearing.getSeries(frac);
        vm.warp(f.expiry);
        clearing.recordNormal(frac, tick(f.expiry, 5_012_345_600_000));
        assertEq(clearing.getSeries(frac).payoffPerLot, 1_234_560);
    }

    // C14: normal, fallback and cancel paths with the time machine.
    function test_C14_oraclePaths() public {
        fund(S, 100_000 * USDC);
        fund(L, 1_000 * USDC);

        // Fallback recorded first does not finalize; a later normal price wins.
        uint256 a = listCall(60_000);
        open(a, S, L, 1, 10);
        WritClearing.Series memory sa = clearing.getSeries(a);
        vm.warp(sa.expiry + 300);
        clearing.recordFallback(a, tick(sa.expiry + 300, 61_000e8));
        assertEq(clearing.getSeries(a).state, 0);
        clearing.recordNormal(a, tick(sa.expiry, 62_000e8));
        assertEq(clearing.getSeries(a).price1e8, 62_000e8);

        // At D with a fallback: finalize with it.
        uint256 b = listCall(60_000);
        open(b, S, L, 1, 10);
        WritClearing.Series memory sb = clearing.getSeries(b);
        vm.warp(sb.expiry + 300);
        clearing.recordFallback(b, tick(sb.expiry + 300, 61_000e8));
        vm.warp(sb.expiry + 7 days);
        vm.expectRevert(WritClearing.OutsideWindow.selector);
        clearing.recordNormal(b, tick(sb.expiry, 62_000e8));
        clearing.finalizeAfterDeadline(b);
        assertEq(clearing.getSeries(b).price1e8, 61_000e8);
        assertEq(clearing.getSeries(b).state, 1);

        // At D without a fallback: cancel. Collateral released, long gets 0, premiums stay.
        uint256 c = listCall(60_000);
        uint256 lBefore = clearing.balance(L);
        uint256 sBefore = clearing.balance(S);
        open(c, S, L, 1, 10);
        WritClearing.Series memory sc = clearing.getSeries(c);
        vm.warp(sc.expiry + 7 days);
        clearing.finalizeAfterDeadline(c);
        assertEq(clearing.getSeries(c).state, 2);
        uint256 supply = token.totalSupply();
        settleAll(c, addrs(L, S));
        assertEq(clearing.balance(L), lBefore - 100_000);
        assertEq(clearing.balance(S), sBefore + 100_000);
        assertEq(token.totalSupply(), supply);

        // Window edges on a fresh series: T + 61 s and > 1% confidence are rejected;
        // a later tick whose previous publish is already past T cannot stand in.
        uint256 d = listCall(60_000);
        WritClearing.Series memory sd = clearing.getSeries(d);
        vm.warp(sd.expiry + 120);
        vm.expectRevert(MockTickAdapter.PriceNotInWindow.selector);
        clearing.recordNormal(d, abi.encode(sd.expiry + 61, sd.expiry - 1, uint64(60_000e8), uint64(1e8)));
        vm.expectRevert(MockTickAdapter.ConfidenceTooWide.selector);
        clearing.recordNormal(d, abi.encode(sd.expiry + 1, sd.expiry - 1, uint64(60_000e8), uint64(601e8)));
        vm.expectRevert(MockTickAdapter.PriceNotInWindow.selector);
        clearing.recordNormal(d, abi.encode(sd.expiry + 5, sd.expiry + 2, uint64(60_000e8), uint64(1e8)));
        // Before T nothing is accepted.
        uint256 e = listCall(60_000);
        bytes memory early = tick(clearing.getSeries(e).expiry, 60_000e8);
        vm.expectRevert(WritClearing.OutsideWindow.selector);
        clearing.recordNormal(e, early);
    }

    // C15: only the series with a deficit draws from the vault or mints.
    function test_C15_isolation() public {
        token.approve(address(clearing), 2_000 * USDC);
        clearing.fundVault(2_000 * USDC);
        address L2 = actor("long2");
        address S2 = actor("short2");
        fund(S, 2_000 * USDC);
        fund(L, 10 * USDC);
        fund(S2, 2_000 * USDC);
        fund(L2, 10 * USDC);
        uint256 hot = listCall(100_000);
        uint256 calm = listCall(100_000);
        open(hot, S, L, 1, 1);
        open(calm, S2, L2, 1, 1);
        settleAt(hot, 400_000);
        settleAt(calm, 101_000);
        assertEq(clearing.getSeries(hot).vaultDraw, 1_000 * USDC);
        assertEq(clearing.getSeries(calm).vaultDraw, 0);
        assertEq(clearing.getSeries(calm).minted, 0);
        settleAll(calm, addrs(L2, S2));
        assertEq(clearing.balance(L2), 10 * USDC - 10_000 + 10 * USDC);
        assertEq(clearing.balance(S2), 2_000 * USDC + 10_000 - 10 * USDC);
    }

    // C16: settling twice changes nothing; order does not matter.
    function test_C16_idempotentSettle() public {
        fund(S, 2_000 * USDC);
        fund(L, 10 * USDC);
        uint256 id = listCall(60_000);
        open(id, S, L, 1, 10);
        settleAt(id, 61_000);
        settleAll(id, addrs(S, L));
        uint256 bl = clearing.balance(L);
        uint256 bs = clearing.balance(S);
        settleAll(id, addrs(L, S));
        assertEq(clearing.balance(L), bl);
        assertEq(clearing.balance(S), bs);
    }

    // C18: mint only at finalization, at most deficit - vault draw, once per series.
    function test_C18_mintBounds() public {
        uint256 supply0 = token.totalSupply();
        uint256 id = _c2(0);
        assertEq(token.totalSupply(), supply0 + 10_000 * USDC);
        vm.expectRevert(WritClearing.SeriesNotOpen.selector);
        clearing.finalizeAfterDeadline(id);
        assertEq(token.totalSupply(), supply0 + 10_000 * USDC);
    }

    // C22: a finalized but unprocessed short keeps its lock until processed.
    function test_C22_pendingShort() public {
        fund(S, 1_300 * USDC);
        fund(L, 10 * USDC);
        uint256 id = listCall(60_000);
        open(id, S, L, 1, 10);
        settleAt(id, 60_500); // payoff 5
        assertEq(clearing.locked(S), 1_200 * USDC);
        uint256 free0 = freeOf(S);
        vm.prank(S);
        vm.expectRevert(abi.encodeWithSelector(WritClearing.InsufficientFree.selector, S));
        clearing.withdraw(free0 + 1);
        settleAll(id, addrs(S, S));
        assertEq(freeOf(S), free0 + (1_200 - 5) * USDC);
    }

    // C23: a long's credit is not spendable until processed.
    function test_C23_pendingLong() public {
        fund(S, 2_000 * USDC);
        fund(L, 10 * USDC);
        uint256 id = listCall(60_000);
        open(id, S, L, 1, 10);
        settleAt(id, 61_000); // payoff 10
        uint256 b0 = clearing.balance(L);
        vm.prank(L);
        vm.expectRevert(abi.encodeWithSelector(WritClearing.InsufficientFree.selector, L));
        clearing.withdraw(b0 + 1);
        settleAll(id, addrs(L, L));
        assertEq(clearing.balance(L), b0 + 10 * USDC);
    }

    // C24: while one series waits, the account trades another and withdraws free.
    function test_C24_workWhilePending() public {
        address M = actor("maker");
        fund(S, 5_000 * USDC);
        fund(L, 10 * USDC);
        fund(M, 5_000 * USDC);
        uint256 a = listCall(60_000);
        open(a, S, L, 1, 10);
        uint256 b = clearing.listSeries(uint64(block.timestamp + 14 days), 60_000, true);
        settleAt(a, 61_000);
        open(b, S, M, 1, 10);
        uint256 free0 = freeOf(S);
        vm.prank(S);
        clearing.withdraw(free0);
        assertEq(freeOf(S), 0);
        assertEq(clearing.locked(S), 2_400 * USDC);
    }

    // C25: withdraw and fill cost the same with 0 or 50 pending series (within 2%).
    function test_C25_gasFlat() public {
        address X = actor("x");
        address Y = actor("y");
        address MX = actor("mx");
        address MY = actor("my");
        fund(X, 100_000 * USDC);
        fund(Y, 100_000 * USDC);
        fund(MX, 1_000 * USDC);
        fund(MY, 1_000 * USDC);
        uint64 t = uint64(block.timestamp + 1 days);
        // X also carries collateral, but in a live series: same storage shape, no pending history.
        uint256 live = clearing.listSeries(t + 30 days, 60_000, true);
        open(live, X, MX, 1, 1);
        for (uint256 i; i < 50; ++i) {
            uint256 sid = clearing.listSeries(t, 60_000, true);
            open(sid, Y, MY, 1, 1);
        }
        vm.warp(t);
        for (uint256 i = 1; i <= 50; ++i) clearing.recordNormal(i, tick(t, 59_000e8));
        // One fresh series per measurement, so open interest starts from zero in both.
        uint256 freshX = clearing.listSeries(t + 7 days, 60_000, true);
        uint256 freshY = clearing.listSeries(t + 7 days, 60_000, true);

        // Measure each call from cold storage so warm slots do not skew the comparison.
        vm.cool(address(clearing));
        vm.cool(address(token));
        uint256 g0 = gasleft();
        vm.prank(X);
        clearing.withdraw(1 * USDC);
        uint256 wx = g0 - gasleft();
        vm.cool(address(clearing));
        vm.cool(address(token));
        g0 = gasleft();
        vm.prank(Y);
        clearing.withdraw(1 * USDC);
        uint256 wy = g0 - gasleft();
        assertApproxEqRel(wx, wy, 0.02e18);

        WritClearing.Order memory mkx = order(X, freshX, false, 1, 10, 0);
        WritClearing.Order memory tkx = order(MX, freshX, true, 1, 10, 2);
        WritClearing.Order memory mky = order(Y, freshY, false, 1, 10, 0);
        WritClearing.Order memory tky = order(MY, freshY, true, 1, 10, 2);
        WritClearing.Leg[] memory lx = new WritClearing.Leg[](1);
        lx[0] = leg(mkx, 1);
        WritClearing.Leg[] memory ly = new WritClearing.Leg[](1);
        ly[0] = leg(mky, 1);
        bytes memory sx = sign(tkx);
        bytes memory sy = sign(tky);
        vm.startPrank(fillerAddr);
        vm.cool(address(clearing));
        g0 = gasleft();
        clearing.fill(tkx, sx, lx);
        uint256 fx = g0 - gasleft();
        vm.cool(address(clearing));
        g0 = gasleft();
        clearing.fill(tky, sy, ly);
        uint256 fy = g0 - gasleft();
        vm.stopPrank();
        assertApproxEqRel(fx, fy, 0.02e18);
    }
}
