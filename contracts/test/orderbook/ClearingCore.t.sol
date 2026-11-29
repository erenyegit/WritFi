// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {OrderbookBase} from "./OrderbookBase.t.sol";

/// @notice Fills, roles, signatures, nonces and terminal states (C1, C5-C13, C20, C21).
contract ClearingCoreTest is OrderbookBase {
    uint8 constant GTC = 0;
    uint8 constant POST = 1;
    uint8 constant IOC = 2;
    uint8 constant FOK = 3;

    address A;
    address B;
    address C;
    address D;
    uint256 id;

    function setUp() public override {
        super.setUp();
        A = actor("A");
        B = actor("B");
        C = actor("C");
        D = actor("D");
        id = listCall(60_000);
    }

    // C1: the proposal's A/B/C/D scenario, with balances at every step.
    function test_C1_scenario() public {
        fund(A, 7_200 * USDC);
        fund(B, 40 * USDC);
        fund(C, 30 * USDC);
        fund(D, 1_200 * USDC);

        // (1) A rests a 6-lot GTC sell at 1,000; B takes 4.
        WritClearing.Order memory aSell = order(A, id, false, 6, 1_000, GTC);
        fill1(order(B, id, true, 4, 1_000, IOC), aSell, 4);
        assertEq(clearing.position(id, A), -4);
        assertEq(clearing.position(id, B), 4);
        assertEq(clearing.locked(A), 4_800 * USDC);
        assertEq(freeOf(A), 2_440 * USDC); // chain view; the matcher also reserves 2 lots (2,400)
        assertEq(clearing.getSeries(id).openInterest, 4);

        // (2) A cancels the remaining 2 lots on-chain; they can no longer fill.
        uint256[] memory n = new uint256[](1);
        n[0] = aSell.nonce;
        vm.prank(A);
        clearing.cancelOrders(n);
        expectFill1Revert(
            order(C, id, true, 1, 1_000, IOC), aSell, 1, abi.encodeWithSelector(WritClearing.OrderClosedErr.selector)
        );

        // (3) B sells 2 at 1,500 (closing its long); C buys.
        fill1(order(C, id, true, 2, 1_500, IOC), order(B, id, false, 2, 1_500, GTC), 2);
        assertEq(clearing.getSeries(id).openInterest, 4);

        // (4) D writes 1 at 1,200; A buys it back with reduce-only IOC.
        WritClearing.Order memory a4 = order(A, id, true, 1, 1_200, IOC);
        a4.reduceOnly = true;
        fill1(a4, order(D, id, false, 1, 1_200, GTC), 1);
        assertEq(clearing.getSeries(id).openInterest, 4);
        assertEq(clearing.locked(A), 3_600 * USDC);
        assertEq(freeOf(A), 3_628 * USDC);

        // (5) C sells 1 at 1,100; A buys back with reduce-only IOC.
        WritClearing.Order memory a5 = order(A, id, true, 1, 1_100, IOC);
        a5.reduceOnly = true;
        fill1(a5, order(C, id, false, 1, 1_100, GTC), 1);

        assertEq(clearing.getSeries(id).openInterest, 3);
        assertEq(clearing.position(id, A), -2);
        assertEq(clearing.position(id, D), -1);
        assertEq(clearing.position(id, B), 2);
        assertEq(clearing.position(id, C), 1);
        assertEq(clearing.balance(A), 7_217 * USDC);
        assertEq(clearing.balance(B), 30 * USDC);
        assertEq(clearing.balance(C), 11 * USDC);
        assertEq(clearing.balance(D), 1_212 * USDC);
        assertEq(clearing.locked(A), 2_400 * USDC);
        assertEq(clearing.locked(D), 1_200 * USDC);
        assertEq(freeOf(A), 4_817 * USDC);
        uint256 total = clearing.balance(A) + clearing.balance(B) + clearing.balance(C) + clearing.balance(D);
        assertEq(total, 8_470 * USDC);
        assertEq(token.balanceOf(address(clearing)), 8_470 * USDC);
    }

    // S11's zero-free-cash example on-chain: collateral released first, premium after.
    function test_zeroFreeShortCanBuyBack() public {
        address E = actor("E");
        fund(E, 1_200 * USDC);
        fund(B, 100 * USDC);
        fill1(order(B, id, true, 1, 1_000, IOC), order(E, id, false, 1, 1_000, GTC), 1);
        vm.prank(E);
        clearing.withdraw(10 * USDC);
        assertEq(freeOf(E), 0);
        fund(C, 2_000 * USDC);
        WritClearing.Order memory back = order(E, id, true, 1, 1_500, IOC);
        back.reduceOnly = true;
        fill1(back, order(C, id, false, 1, 1_500, GTC), 1);
        assertEq(clearing.balance(E), 1_185 * USDC);
        assertEq(clearing.locked(E), 0);
    }

    // C5: two 3-lot reduce-only IOC sells against a 4-lot long close exactly 4.
    function test_C5_reduceOnlyIocClips() public {
        fund(A, 10_000 * USDC);
        fund(B, 1_000 * USDC);
        fund(C, 1_000 * USDC);
        fund(D, 1_000 * USDC);
        open(id, A, B, 4, 100);
        WritClearing.Order memory s1 = order(B, id, false, 3, 100, IOC);
        s1.reduceOnly = true;
        fill1(s1, order(C, id, true, 3, 100, GTC), 3);
        assertEq(clearing.position(id, B), 1);
        WritClearing.Order memory s2 = order(B, id, false, 3, 100, IOC);
        s2.reduceOnly = true;
        WritClearing.Order memory dBid = order(D, id, true, 3, 100, GTC);
        fill1(s2, dBid, 3);
        assertEq(clearing.position(id, B), 0);
        (, uint64 filled,) = clearing.orderState(D, dBid.nonce);
        assertEq(filled, 1);
    }

    // C6: reduce-only FOK larger than the position reverts and changes nothing.
    function test_C6_reduceOnlyFokReverts() public {
        fund(A, 10_000 * USDC);
        fund(B, 1_000 * USDC);
        fund(C, 1_000 * USDC);
        open(id, A, B, 2, 100);
        WritClearing.Order memory s = order(B, id, false, 3, 100, FOK);
        s.reduceOnly = true;
        expectFill1Revert(s, order(C, id, true, 3, 100, GTC), 3, abi.encodeWithSelector(WritClearing.ReduceOnlyExceeded.selector));
        assertEq(clearing.position(id, B), 2);
    }

    // C7: a FOK across two makers reverts whole when the second cannot fund.
    function test_C7_fokAtomic() public {
        fund(A, 1_200 * USDC);
        fund(B, 1_000 * USDC); // cannot collateralize a short lot (1,200)
        fund(C, 1_000 * USDC);
        WritClearing.Leg[] memory legs = new WritClearing.Leg[](2);
        legs[0] = leg(order(A, id, false, 1, 100, GTC), 1);
        legs[1] = leg(order(B, id, false, 1, 100, GTC), 1);
        WritClearing.Order memory tk = order(C, id, true, 2, 100, FOK);
        bytes memory sig = sign(tk);
        vm.prank(fillerAddr);
        vm.expectRevert(abi.encodeWithSelector(WritClearing.InsufficientBalance.selector, B));
        clearing.fill(tk, sig, legs);
        assertEq(clearing.position(id, A), 0);
        assertEq(clearing.balance(C), 1_000 * USDC);
    }

    // C8: role violations.
    function test_C8_roles() public {
        fund(A, 10_000 * USDC);
        fund(B, 10_000 * USDC);
        bytes memory role = abi.encodeWithSelector(WritClearing.RoleViolation.selector);
        // post-only taker
        expectFill1Revert(order(B, id, true, 1, 100, POST), order(A, id, false, 1, 100, GTC), 1, role);
        // IOC and FOK makers
        expectFill1Revert(order(B, id, true, 1, 100, IOC), order(A, id, false, 1, 100, IOC), 1, role);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), order(A, id, false, 1, 100, FOK), 1, role);
        // GTC taker with reduce-only
        WritClearing.Order memory t = order(B, id, true, 1, 100, GTC);
        t.reduceOnly = true;
        expectFill1Revert(t, order(A, id, false, 1, 100, GTC), 1, role);
        // reduce-only maker
        WritClearing.Order memory m = order(A, id, false, 1, 100, GTC);
        m.reduceOnly = true;
        expectFill1Revert(order(B, id, true, 1, 100, IOC), m, 1, role);
        // maker price beyond the taker's limit
        expectFill1Revert(
            order(B, id, true, 1, 99, IOC),
            order(A, id, false, 1, 100, GTC),
            1,
            abi.encodeWithSelector(WritClearing.PriceMismatch.selector)
        );
    }

    // C9: signatures, expiry, epoch, sessions, filler.
    function test_C9_rejections() public {
        fund(A, 10_000 * USDC);
        fund(B, 10_000 * USDC);
        WritClearing.Order memory mk = order(A, id, false, 1, 100, GTC);

        // Signed for another chain: the recovered signer does not match.
        uint256 here = block.chainid;
        vm.chainId(1);
        bytes memory foreign = sign(mk);
        vm.chainId(here);
        WritClearing.Leg[] memory legs = new WritClearing.Leg[](1);
        legs[0] = WritClearing.Leg({maker: mk, sig: foreign, lots: 1});
        WritClearing.Order memory tk = order(B, id, true, 1, 100, IOC);
        bytes memory tsig = sign(tk);
        vm.prank(fillerAddr);
        vm.expectRevert(WritClearing.BadSignature.selector);
        clearing.fill(tk, tsig, legs);

        // Expired order.
        WritClearing.Order memory old = order(A, id, false, 1, 100, GTC);
        old.expiry = uint64(block.timestamp);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), old, 1, abi.encodeWithSelector(WritClearing.OrderExpired.selector));

        // Stale epoch.
        WritClearing.Order memory pre = order(A, id, false, 1, 100, GTC);
        vm.prank(A);
        clearing.bumpEpoch();
        expectFill1Revert(order(B, id, true, 1, 100, IOC), pre, 1, abi.encodeWithSelector(WritClearing.StaleEpoch.selector));

        // Session key: valid, then revoked; expired; revoked key cannot return.
        (address sk, uint256 skKey) = makeAddrAndKey("session");
        keyOf[sk] = skKey;
        vm.prank(A);
        clearing.authorizeSession(sk, uint64(block.timestamp + 1 hours));
        WritClearing.Order memory viaSession = order(A, id, false, 1, 100, GTC);
        viaSession.signer = sk;
        fill1(order(B, id, true, 1, 100, IOC), viaSession, 1);
        vm.prank(A);
        clearing.revokeSession(sk);
        WritClearing.Order memory afterRevoke = order(A, id, false, 1, 100, GTC);
        afterRevoke.signer = sk;
        expectFill1Revert(
            order(B, id, true, 1, 100, IOC), afterRevoke, 1, abi.encodeWithSelector(WritClearing.SignerNotAuthorized.selector)
        );
        vm.prank(A);
        vm.expectRevert(WritClearing.KeyRevokedForever.selector);
        clearing.authorizeSession(sk, uint64(block.timestamp + 1 hours));

        (address sk2, uint256 sk2Key) = makeAddrAndKey("session2");
        keyOf[sk2] = sk2Key;
        vm.prank(A);
        clearing.authorizeSession(sk2, uint64(block.timestamp + 1 hours));
        WritClearing.Order memory lateSession = order(A, id, false, 1, 100, GTC);
        lateSession.signer = sk2;
        lateSession.expiry = uint64(block.timestamp + 3 days);
        vm.warp(block.timestamp + 2 hours);
        expectFill1Revert(
            order(B, id, true, 1, 100, IOC), lateSession, 1, abi.encodeWithSelector(WritClearing.SignerNotAuthorized.selector)
        );

        // Only the filler can call fill.
        WritClearing.Order memory m2 = order(A, id, false, 1, 100, GTC);
        WritClearing.Leg[] memory l2 = new WritClearing.Leg[](1);
        l2[0] = leg(m2, 1);
        WritClearing.Order memory t2 = order(B, id, true, 1, 100, IOC);
        bytes memory s2 = sign(t2);
        vm.expectRevert(WritClearing.NotFiller.selector);
        clearing.fill(t2, s2, l2);
    }

    // C10: a session key cannot withdraw the account's funds or add keys to it.
    function test_C10_sessionKeyCannotMoveFunds() public {
        fund(A, 1_000 * USDC);
        (address sk,) = makeAddrAndKey("session");
        vm.prank(A);
        clearing.authorizeSession(sk, uint64(block.timestamp + 1 hours));
        vm.prank(sk);
        vm.expectRevert(abi.encodeWithSelector(WritClearing.InsufficientFree.selector, sk));
        clearing.withdraw(1 * USDC);
        address other = makeAddr("other");
        vm.prank(sk);
        clearing.authorizeSession(other, uint64(block.timestamp + 1 hours));
        (uint64 exp,) = clearing.sessions(A, other);
        assertEq(exp, 0); // registered on the key's own empty account, not on A
        assertEq(clearing.balance(A), 1_000 * USDC);
    }

    // C11: withdrawal before the fill wins; an unfunded new writer reverts.
    function test_C11_withdrawRace() public {
        fund(A, 1_200 * USDC);
        fund(B, 1_000 * USDC);
        WritClearing.Order memory mk = order(A, id, false, 1, 100, GTC);
        vm.prank(A);
        clearing.withdraw(1_200 * USDC);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), mk, 1, abi.encodeWithSelector(WritClearing.InsufficientBalance.selector, A));
        assertEq(clearing.position(id, B), 0);
        assertEq(clearing.balance(B), 1_000 * USDC);
    }

    // C12: no overfill; IOC and FOK never fill twice.
    function test_C12_overfillAndSecondFill() public {
        fund(A, 10_000 * USDC);
        fund(B, 1_000 * USDC);
        WritClearing.Order memory mk = order(A, id, false, 2, 100, GTC);
        expectFill1Revert(order(B, id, true, 3, 100, IOC), mk, 3, abi.encodeWithSelector(WritClearing.Overfill.selector));
        WritClearing.Order memory tk = order(B, id, true, 1, 100, IOC);
        fill1(tk, mk, 1);
        expectFill1Revert(tk, mk, 1, abi.encodeWithSelector(WritClearing.OrderClosedErr.selector));
        (, uint64 filled, bool closed) = clearing.orderState(B, tk.nonce);
        assertEq(filled, 1);
        assertTrue(closed);
    }

    // C13: no fill at or after the cutoff C = T - 60 s.
    function test_C13_cutoff() public {
        fund(A, 10_000 * USDC);
        fund(B, 1_000 * USDC);
        WritClearing.Order memory mk = order(A, id, false, 1, 100, GTC);
        mk.expiry = uint64(block.timestamp + 30 days);
        WritClearing.Order memory tk = order(B, id, true, 1, 100, IOC);
        tk.expiry = uint64(block.timestamp + 30 days);
        vm.warp(clearing.getSeries(id).expiry - 60);
        expectFill1Revert(tk, mk, 1, abi.encodeWithSelector(WritClearing.TradingClosed.selector));
    }

    // C20: a nonce binds to the first order hash that fills under it.
    function test_C20_nonceBinding() public {
        fund(A, 10_000 * USDC);
        fund(B, 1_000 * USDC);
        WritClearing.Order memory first = order(A, id, false, 2, 100, GTC);
        WritClearing.Order memory twin = order(A, id, false, 5, 90, GTC);
        twin.nonce = first.nonce;
        fill1(order(B, id, true, 1, 100, IOC), first, 1);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), twin, 1, abi.encodeWithSelector(WritClearing.NonceBoundToOtherOrder.selector));
        fill1(order(B, id, true, 1, 100, IOC), first, 1);
        (, uint64 filled,) = clearing.orderState(A, first.nonce);
        assertEq(filled, 2);
    }

    // C21: terminal states.
    function test_C21_terminal() public {
        fund(A, 20_000 * USDC);
        fund(B, 5_000 * USDC);
        // Fully filled.
        WritClearing.Order memory full = order(A, id, false, 1, 100, GTC);
        fill1(order(B, id, true, 1, 100, IOC), full, 1);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), full, 1, abi.encodeWithSelector(WritClearing.Overfill.selector));
        // FOK done once.
        WritClearing.Order memory fok = order(B, id, true, 1, 100, FOK);
        fill1(fok, order(A, id, false, 1, 100, GTC), 1);
        expectFill1Revert(fok, order(A, id, false, 1, 100, GTC), 1, abi.encodeWithSelector(WritClearing.OrderClosedErr.selector));
        // Closed on-chain before any fill.
        WritClearing.Order memory never = order(A, id, false, 1, 100, GTC);
        uint256[] memory n = new uint256[](1);
        n[0] = never.nonce;
        vm.prank(A);
        clearing.cancelOrders(n);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), never, 1, abi.encodeWithSelector(WritClearing.OrderClosedErr.selector));
        // Signed before bumpEpoch.
        WritClearing.Order memory pre = order(A, id, false, 1, 100, GTC);
        vm.prank(A);
        clearing.bumpEpoch();
        expectFill1Revert(order(B, id, true, 1, 100, IOC), pre, 1, abi.encodeWithSelector(WritClearing.StaleEpoch.selector));
        // Expired.
        WritClearing.Order memory exp = order(A, id, false, 1, 100, GTC);
        vm.warp(exp.expiry);
        expectFill1Revert(order(B, id, true, 1, 100, IOC), exp, 1, abi.encodeWithSelector(WritClearing.OrderExpired.selector));
    }
}
