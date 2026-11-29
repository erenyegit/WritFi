// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {WritTestUSDC} from "../../src/orderbook/WritTestUSDC.sol";
import {MockTickAdapter} from "./OrderbookBase.t.sol";

/// @notice Random trades, withdrawals, finalization and settlement, acting as the filler.
contract ClearingHandler is Test {
    WritClearing public clearing;
    WritTestUSDC public token;
    address[] public actors;
    mapping(address => uint256) internal keys;
    uint256[] public seriesIds;
    uint256 internal nonce = 1;

    function init(WritClearing c, WritTestUSDC t, uint256[] memory ids) external {
        require(address(clearing) == address(0), "once");
        clearing = c;
        token = t;
        seriesIds = ids;
        for (uint256 i; i < 4; ++i) {
            (address a, uint256 k) = makeAddrAndKey(string(abi.encodePacked("inv", vm.toString(i))));
            actors.push(a);
            keys[a] = k;
        }
    }

    function actorList() external view returns (address[] memory) {
        return actors;
    }

    function deposit(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        amount = bound(amount, 1e6, 20_000e6);
        if (token.balanceOf(address(this)) < amount) return;
        require(token.transfer(a, amount));
        vm.startPrank(a);
        token.approve(address(clearing), amount);
        clearing.deposit(amount);
        vm.stopPrank();
    }

    function withdraw(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        uint256 free = clearing.balance(a) - clearing.locked(a);
        if (free == 0) return;
        vm.prank(a);
        clearing.withdraw(bound(amount, 1, free));
    }

    function trade(uint256 sid, uint256 s, uint256 b, uint256 lots, uint256 price, bool takerBuys, bool reduce)
        external
    {
        uint256 id = seriesIds[sid % seriesIds.length];
        address seller = actors[s % 4];
        address buyer = actors[b % 4];
        if (seller == buyer) return;
        WritClearing.Order memory mk;
        WritClearing.Order memory tk;
        uint64 l = uint64(bound(lots, 1, 5));
        uint64 p = uint64(bound(price, 1, 3_000));
        if (takerBuys) {
            mk = _order(seller, id, false, l, p, 0, false);
            tk = _order(buyer, id, true, l, p, 2, reduce);
        } else {
            mk = _order(buyer, id, true, l, p, 0, false);
            tk = _order(seller, id, false, l, p, 2, reduce);
        }
        WritClearing.Leg[] memory legs = new WritClearing.Leg[](1);
        legs[0] = WritClearing.Leg({maker: mk, sig: _sign(mk), lots: l});
        try clearing.fill(tk, _sign(tk), legs) {} catch {}
    }

    function finalize(uint256 sid, uint256 spot) external {
        uint256 id = seriesIds[sid % seriesIds.length];
        WritClearing.Series memory s = clearing.getSeries(id);
        if (s.state != 0) return;
        if (block.timestamp < s.expiry) vm.warp(s.expiry);
        uint64 p = uint64(bound(spot, 1_000, 300_000)) * 1e8;
        clearing.recordNormal(id, abi.encode(s.expiry, s.expiry - 1, p, p / 1000));
    }

    function settle(uint256 sid, uint256 mask) external {
        uint256 id = seriesIds[sid % seriesIds.length];
        if (clearing.getSeries(id).state == 0) return;
        address[] memory list = new address[](4);
        uint256 n;
        for (uint256 i; i < 4; ++i) {
            if ((mask >> i) & 1 == 1) list[n++] = actors[i];
        }
        assembly {
            mstore(list, n)
        }
        clearing.settleAccounts(id, list);
    }

    function _order(address a, uint256 id, bool isBuy, uint64 lots, uint64 price, uint8 tif, bool reduce)
        internal
        returns (WritClearing.Order memory)
    {
        return WritClearing.Order({
            account: a,
            signer: a,
            seriesId: id,
            isBuy: isBuy,
            lots: lots,
            limitPrice: price,
            tif: tif,
            reduceOnly: reduce,
            nonce: nonce++,
            epoch: 0,
            expiry: uint64(block.timestamp + 30 days)
        });
    }

    function _sign(WritClearing.Order memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[o.signer], clearing.orderDigest(o));
        return abi.encodePacked(r, s, v);
    }
}

/// @notice C17: conservation of tokens, open interest and locked collateral.
contract ClearingInvariantTest is Test {
    WritClearing clearing;
    WritTestUSDC token;
    ClearingHandler handler;
    uint256[] ids;

    function setUp() public {
        vm.chainId(91342);
        vm.warp(1_800_000_000);
        handler = new ClearingHandler();
        token = new WritTestUSDC(address(this));
        clearing = new WritClearing(token, new MockTickAdapter(), address(this), address(handler));
        token.bindClearing(address(clearing));
        token.approve(address(clearing), 5_000e6);
        clearing.fundVault(5_000e6);
        ids.push(clearing.listSeries(uint64(block.timestamp + 7 days), 60_000, true));
        ids.push(clearing.listSeries(uint64(block.timestamp + 7 days), 60_000, false));
        handler.init(clearing, token, ids);
        require(token.transfer(address(handler), 1_000_000e6));
        targetContract(address(handler));
        bytes4[] memory ops = new bytes4[](5);
        ops[0] = ClearingHandler.deposit.selector;
        ops[1] = ClearingHandler.withdraw.selector;
        ops[2] = ClearingHandler.trade.selector;
        ops[3] = ClearingHandler.finalize.selector;
        ops[4] = ClearingHandler.settle.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: ops}));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 80
    function invariant_C17_conservation() public view {
        address[] memory actors = handler.actorList();
        uint256 sumBalance;
        int256 pendingNet;
        for (uint256 i; i < actors.length; ++i) {
            sumBalance += clearing.balance(actors[i]);
            uint256 expectLocked;
            for (uint256 j; j < ids.length; ++j) {
                WritClearing.Series memory s = clearing.getSeries(ids[j]);
                int256 pos = clearing.position(ids[j], actors[i]);
                bool done = clearing.accountSettled(ids[j], actors[i]);
                if (!done && pos < 0) expectLocked += uint256(-pos) * s.collateralPerLot;
                if (!done && s.state == 1) {
                    if (pos > 0) pendingNet += int256(uint256(pos) * s.payoffPerLot);
                    if (pos < 0) {
                        uint256 pays = s.payoffPerLot < s.collateralPerLot ? s.payoffPerLot : s.collateralPerLot;
                        pendingNet -= int256(uint256(-pos) * pays);
                    }
                }
            }
            assertEq(clearing.locked(actors[i]), expectLocked, "locked");
            assertGe(clearing.balance(actors[i]), clearing.locked(actors[i]), "solvent");
        }
        assertEq(
            int256(token.balanceOf(address(clearing))),
            int256(sumBalance + clearing.vaultBalance()) + pendingNet,
            "tokens"
        );
        for (uint256 j; j < ids.length; ++j) {
            int256 longs;
            int256 shorts;
            for (uint256 i; i < actors.length; ++i) {
                int256 pos = clearing.position(ids[j], actors[i]);
                if (pos > 0) longs += pos;
                else shorts -= pos;
            }
            assertEq(longs, shorts, "long == short");
            assertEq(uint256(longs), clearing.getSeries(ids[j]).openInterest, "open interest");
        }
    }
}
