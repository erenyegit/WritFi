// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {WritTestUSDC} from "../../src/orderbook/WritTestUSDC.sol";
import {OrderbookBase} from "./OrderbookBase.t.sol";

/// @notice Chain guard, supply, faucet and sponsored session actions (C19, C26-C32).
contract ClearingSupplyTest is OrderbookBase {
    address U;
    address relayer = makeAddr("relayer");
    address relayer2 = makeAddr("relayer2");
    address sk;
    uint256 skKey;
    uint256 actionNonce = 1;

    function setUp() public override {
        super.setUp();
        U = actor("user");
        (sk, skKey) = makeAddrAndKey("sessionKey");
        keyOf[sk] = skKey;
    }

    function _grant(address account, address key, bool claim, uint256 signerKey)
        internal
        returns (WritClearing.SessionGrant memory g, bytes memory sig)
    {
        g = WritClearing.SessionGrant({
            account: account,
            sessionKey: key,
            sessionExpiry: uint64(block.timestamp + 1 days),
            claimFaucet: claim,
            deadline: uint64(block.timestamp + 30 minutes),
            nonce: actionNonce++
        });
        sig = _signStruct(keccak256(abi.encode(clearing.SESSION_GRANT_TYPEHASH(), g)), signerKey);
    }

    function _revoke(address account, address key, bool bump, uint256 signerKey)
        internal
        returns (WritClearing.AccountRevoke memory r, bytes memory sig)
    {
        r = WritClearing.AccountRevoke({
            account: account,
            sessionKey: key,
            bumpEpoch: bump,
            deadline: uint64(block.timestamp + 30 minutes),
            nonce: actionNonce++
        });
        sig = _signStruct(keccak256(abi.encode(clearing.ACCOUNT_REVOKE_TYPEHASH(), r)), signerKey);
    }

    function _signStruct(bytes32 structHash, uint256 key) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Writ Orderbook"),
                keccak256("1"),
                block.chainid,
                address(clearing)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    // C19: deployment outside chain 91342 reverts.
    function test_C19_chainGuard() public {
        vm.chainId(1);
        vm.expectRevert(WritTestUSDC.WrongChain.selector);
        new WritTestUSDC(address(this));
        vm.expectRevert(WritClearing.WrongChain.selector);
        new WritClearing(token, oracle, address(this), fillerAddr);
    }

    // C26: faucet amount and the 24 h quota.
    function test_C26_faucet() public {
        vm.expectEmit(true, true, false, true, address(token));
        emit WritTestUSDC.FaucetMint(U, U, 25_000 * USDC);
        vm.prank(U);
        token.faucet();
        assertEq(token.balanceOf(U), 25_000 * USDC);
        vm.warp(block.timestamp + 24 hours - 1);
        vm.prank(U);
        vm.expectRevert();
        token.faucet();
        vm.warp(block.timestamp + 1);
        vm.prank(U);
        token.faucet();
        assertEq(token.balanceOf(U), 50_000 * USDC);
    }

    // C27: supply = genesis + faucet + deficit mints; nobody else can mint.
    function test_C27_supply() public {
        vm.prank(U);
        token.faucet();
        assertEq(token.totalSupply(), 5_000_000 * USDC + 25_000 * USDC);
        vm.expectRevert(WritTestUSDC.OnlyClearing.selector);
        token.mintDeficit(1);
        vm.expectRevert(WritTestUSDC.OnlyClearing.selector);
        token.faucetFor(U);
        vm.expectRevert(WritTestUSDC.AlreadyBound.selector);
        token.bindClearing(address(this));
    }

    // C28: a zero-ETH account onboards through a relayer.
    function test_C28_sponsoredOnboarding() public {
        assertEq(U.balance, 0);
        (WritClearing.SessionGrant memory g, bytes memory sig) = _grant(U, sk, true, keyOf[U]);
        uint256 relayerTokens = token.balanceOf(relayer);
        vm.expectEmit(true, true, false, true, address(token));
        emit WritTestUSDC.FaucetMint(U, address(clearing), 25_000 * USDC);
        vm.prank(relayer);
        clearing.authorizeSessionBySig(g, sig);
        assertEq(clearing.balance(U), 25_000 * USDC);
        (uint64 exp,) = clearing.sessions(U, sk);
        assertEq(exp, g.sessionExpiry);
        assertEq(token.balanceOf(relayer), relayerTokens);
        assertEq(clearing.balance(relayer), 0);
        assertEq(clearing.sessionKeysOf(relayer).length, 0);
        assertEq(token.balanceOf(address(clearing)), 25_000 * USDC);
    }

    // C29: replay, nonce reuse, deadlines, domain and signer checks.
    function test_C29_replayAndNonce() public {
        (WritClearing.SessionGrant memory g, bytes memory sig) = _grant(U, sk, false, keyOf[U]);
        vm.prank(relayer);
        clearing.authorizeSessionBySig(g, sig);
        vm.prank(relayer2);
        vm.expectRevert(WritClearing.ActionNonceUsed.selector);
        clearing.authorizeSessionBySig(g, sig);
        WritClearing.SessionGrant memory g2 = g;
        g2.sessionKey = makeAddr("otherKey");
        bytes memory sig2 = _signStruct(keccak256(abi.encode(clearing.SESSION_GRANT_TYPEHASH(), g2)), keyOf[U]);
        vm.expectRevert(WritClearing.ActionNonceUsed.selector);
        clearing.authorizeSessionBySig(g2, sig2);
    }

    function test_C29_deadlines() public {
        address other = makeAddr("otherKey");
        (WritClearing.SessionGrant memory g3, bytes memory sig3) = _grant(U, other, false, keyOf[U]);
        vm.warp(g3.deadline + 1);
        vm.expectRevert(WritClearing.BadDeadline.selector);
        clearing.authorizeSessionBySig(g3, sig3);
        (WritClearing.SessionGrant memory g4,) = _grant(U, other, false, keyOf[U]);
        g4.deadline = uint64(block.timestamp + 2 hours);
        bytes memory sig4 = _signStruct(keccak256(abi.encode(clearing.SESSION_GRANT_TYPEHASH(), g4)), keyOf[U]);
        vm.expectRevert(WritClearing.BadDeadline.selector);
        clearing.authorizeSessionBySig(g4, sig4);
    }

    function test_C29_domainAndSigner() public {
        address other = makeAddr("otherKey");
        (WritClearing.SessionGrant memory g5,) = _grant(U, other, false, keyOf[U]);
        uint256 here = block.chainid;
        vm.chainId(1);
        bytes memory sig5 = _signStruct(keccak256(abi.encode(clearing.SESSION_GRANT_TYPEHASH(), g5)), keyOf[U]);
        vm.chainId(here);
        vm.expectRevert(WritClearing.BadSignature.selector);
        clearing.authorizeSessionBySig(g5, sig5);
        (WritClearing.SessionGrant memory g6, bytes memory sig6) =
            _grant(U, other, false, uint256(keccak256("stranger")));
        vm.expectRevert(WritClearing.BadSignature.selector);
        clearing.authorizeSessionBySig(g6, sig6);
        (WritClearing.SessionGrant memory g7, bytes memory sig7) = _grant(U, other, false, skKey);
        vm.expectRevert(WritClearing.BadSignature.selector);
        clearing.authorizeSessionBySig(g7, sig7);
        (uint64 exp,) = clearing.sessions(U, other);
        assertEq(exp, 0);
    }

    // C30: direct and sponsored faucet share one quota per beneficiary.
    function test_C30_sharedQuota() public {
        vm.prank(U);
        token.faucet();
        (WritClearing.SessionGrant memory g, bytes memory sig) = _grant(U, sk, true, keyOf[U]);
        vm.prank(relayer);
        vm.expectRevert();
        clearing.authorizeSessionBySig(g, sig);
        (uint64 exp,) = clearing.sessions(U, sk);
        assertEq(exp, 0); // nothing registered either

        address V = actor("v");
        (WritClearing.SessionGrant memory a, bytes memory sa) = _grant(V, sk, true, keyOf[V]);
        (WritClearing.SessionGrant memory b, bytes memory sb) = _grant(V, sk, true, keyOf[V]);
        vm.prank(relayer);
        clearing.authorizeSessionBySig(a, sa);
        vm.prank(relayer2);
        vm.expectRevert();
        clearing.authorizeSessionBySig(b, sb);
        vm.prank(V);
        vm.expectRevert();
        token.faucet();
        assertEq(clearing.balance(V), 25_000 * USDC);
    }

    // C31: only the clearing contract reaches faucetFor; credit goes to the signer only.
    function test_C31_faucetForScope() public {
        vm.prank(relayer);
        vm.expectRevert(WritTestUSDC.OnlyClearing.selector);
        token.faucetFor(relayer);
        (WritClearing.SessionGrant memory g, bytes memory sig) = _grant(U, sk, true, keyOf[U]);
        vm.prank(relayer);
        clearing.authorizeSessionBySig(g, sig);
        assertEq(token.balanceOf(U), 0);
        assertEq(token.balanceOf(address(clearing)), 25_000 * USDC);
        assertEq(clearing.balance(U), 25_000 * USDC);
        assertEq(clearing.balance(relayer), 0);
    }

    // C32: signed revoke and epoch bump; limits hold on the signed path.
    function test_C32_signedRevoke() public {
        uint256 id = listCall(60_000);
        address B = actor("B");
        fund(B, 1_000 * USDC);
        (WritClearing.SessionGrant memory g, bytes memory sig) = _grant(U, sk, true, keyOf[U]);
        vm.prank(relayer);
        clearing.authorizeSessionBySig(g, sig);

        WritClearing.Order memory viaKey = order(U, id, false, 1, 100, 0);
        viaKey.signer = sk;
        WritClearing.Order memory direct = order(U, id, false, 1, 100, 0);

        (WritClearing.AccountRevoke memory r, bytes memory rs) = _revoke(U, sk, false, keyOf[U]);
        vm.prank(relayer2);
        clearing.revokeBySig(r, rs);
        expectFill1Revert(order(B, id, true, 1, 100, 2), viaKey, 1, abi.encodeWithSelector(WritClearing.SignerNotAuthorized.selector));

        (WritClearing.AccountRevoke memory r2, bytes memory rs2) = _revoke(U, address(0), true, keyOf[U]);
        clearing.revokeBySig(r2, rs2);
        assertEq(clearing.epoch(U), 1);
        expectFill1Revert(order(B, id, true, 1, 100, 2), direct, 1, abi.encodeWithSelector(WritClearing.StaleEpoch.selector));

        // A revoked key cannot come back through the signed path.
        (WritClearing.SessionGrant memory again, bytes memory againSig) = _grant(U, sk, false, keyOf[U]);
        vm.expectRevert(WritClearing.KeyRevokedForever.selector);
        clearing.authorizeSessionBySig(again, againSig);

        // Five active keys at most; seven days at most.
        for (uint256 i; i < 5; ++i) {
            (WritClearing.SessionGrant memory gi, bytes memory si) =
                _grant(U, makeAddr(string(abi.encodePacked("k", vm.toString(i)))), false, keyOf[U]);
            clearing.authorizeSessionBySig(gi, si);
        }
        (WritClearing.SessionGrant memory g6, bytes memory s6) = _grant(U, makeAddr("k6"), false, keyOf[U]);
        vm.expectRevert(WritClearing.SessionLimit.selector);
        clearing.authorizeSessionBySig(g6, s6);
        (WritClearing.SessionGrant memory g8,) = _grant(U, makeAddr("k8"), false, keyOf[U]);
        g8.sessionExpiry = uint64(block.timestamp + 8 days);
        bytes memory s8 = _signStruct(keccak256(abi.encode(clearing.SESSION_GRANT_TYPEHASH(), g8)), keyOf[U]);
        vm.expectRevert(WritClearing.BadSession.selector);
        clearing.authorizeSessionBySig(g8, s8);
    }
}
