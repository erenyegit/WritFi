// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {IOracleAdapter} from "../../src/interfaces/IOracleAdapter.sol";
import {WritClearing} from "../../src/orderbook/WritClearing.sol";
import {WritTestUSDC} from "../../src/orderbook/WritTestUSDC.sol";

/// @notice Stand-in for PythAccumulatorAdapter with the same acceptance rule:
/// the unique first tick at or after the anchor, published within 60 s of it,
/// whose previous publish time is before the anchor, confidence at most 1%.
/// `data` is abi.encode(publishTime, prevPublishTime, price1e8, conf1e8).
contract MockTickAdapter is IOracleAdapter {
    uint64 public constant WINDOW = 60;

    error PriceNotInWindow();
    error ConfidenceTooWide();

    function getSettlementPrice(uint64 anchor, bytes calldata data) external payable returns (uint64) {
        (uint64 publishTime, uint64 prevPublishTime, uint64 price, uint64 conf) =
            abi.decode(data, (uint64, uint64, uint64, uint64));
        if (publishTime < anchor || publishTime > anchor + WINDOW || prevPublishTime >= anchor) {
            revert PriceNotInWindow();
        }
        if (uint256(conf) * 10_000 > uint256(price) * 100) revert ConfidenceTooWide();
        return price;
    }
}

abstract contract OrderbookBase is Test {
    uint256 internal constant CHAIN = 91342;
    uint256 internal constant USDC = 1e6;

    WritTestUSDC internal token;
    WritClearing internal clearing;
    MockTickAdapter internal oracle;

    address internal treasury;
    address internal fillerAddr = makeAddr("filler");

    uint256 internal nextNonce = 1;
    mapping(address => uint256) internal keyOf;

    function setUp() public virtual {
        vm.chainId(CHAIN);
        vm.warp(1_800_000_000);
        treasury = address(this);
        token = new WritTestUSDC(treasury);
        oracle = new MockTickAdapter();
        clearing = new WritClearing(token, oracle, address(this), fillerAddr);
        token.bindClearing(address(clearing));
    }

    // ------------------------------------------------------------ accounts

    function actor(string memory name) internal returns (address a) {
        uint256 k;
        (a, k) = makeAddrAndKey(name);
        keyOf[a] = k;
    }

    /// @dev Give `a` exactly `amount` (USDC units) of clearing balance.
    function fund(address a, uint256 amount) internal {
        require(token.transfer(a, amount));
        vm.startPrank(a);
        token.approve(address(clearing), amount);
        clearing.deposit(amount);
        vm.stopPrank();
    }

    function freeOf(address a) internal view returns (uint256) {
        return clearing.balance(a) - clearing.locked(a);
    }

    // -------------------------------------------------------------- series

    function listCall(uint64 strike) internal returns (uint256) {
        return clearing.listSeries(uint64(block.timestamp + 7 days), strike, true);
    }

    function listPut(uint64 strike) internal returns (uint256) {
        return clearing.listSeries(uint64(block.timestamp + 7 days), strike, false);
    }

    // -------------------------------------------------------------- orders

    function order(address account, uint256 id, bool isBuy, uint64 lots, uint64 price, uint8 tif)
        internal
        returns (WritClearing.Order memory o)
    {
        o = WritClearing.Order({
            account: account,
            signer: account,
            seriesId: id,
            isBuy: isBuy,
            lots: lots,
            limitPrice: price,
            tif: tif,
            reduceOnly: false,
            nonce: nextNonce++,
            epoch: clearing.epoch(account),
            expiry: uint64(block.timestamp + 1 days)
        });
    }

    function signWith(WritClearing.Order memory o, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, clearing.orderDigest(o));
        return abi.encodePacked(r, s, v);
    }

    function sign(WritClearing.Order memory o) internal view returns (bytes memory) {
        return signWith(o, keyOf[o.signer]);
    }

    function leg(WritClearing.Order memory mk, uint64 lots) internal view returns (WritClearing.Leg memory) {
        return WritClearing.Leg({maker: mk, sig: sign(mk), lots: lots});
    }

    function doFill(WritClearing.Order memory taker, WritClearing.Leg[] memory legs) internal {
        bytes memory sig = sign(taker);
        vm.prank(fillerAddr);
        clearing.fill(taker, sig, legs);
    }

    function fill1(WritClearing.Order memory taker, WritClearing.Order memory mk, uint64 lots) internal {
        WritClearing.Leg[] memory legs = new WritClearing.Leg[](1);
        legs[0] = leg(mk, lots);
        doFill(taker, legs);
    }

    function expectFill1Revert(
        WritClearing.Order memory taker,
        WritClearing.Order memory mk,
        uint64 lots,
        bytes memory err
    ) internal {
        WritClearing.Leg[] memory legs = new WritClearing.Leg[](1);
        legs[0] = leg(mk, lots);
        bytes memory sig = sign(taker);
        vm.prank(fillerAddr);
        if (err.length > 0) vm.expectRevert(err);
        else vm.expectRevert();
        clearing.fill(taker, sig, legs);
    }

    /// @dev Open `lots` between a writer (short) and a buyer (long) at `price`.
    function open(uint256 id, address writer, address buyer, uint64 lots, uint64 price) internal {
        WritClearing.Order memory mk = order(writer, id, false, lots, price, 0);
        WritClearing.Order memory tk = order(buyer, id, true, lots, price, 2);
        fill1(tk, mk, lots);
    }

    // ---------------------------------------------------------- settlement

    function tick(uint64 anchor, uint64 price1e8) internal pure returns (bytes memory) {
        return abi.encode(anchor, anchor - 1, price1e8, price1e8 / 1000);
    }

    function settleAt(uint256 id, uint64 spot) internal {
        WritClearing.Series memory s = clearing.getSeries(id);
        vm.warp(s.expiry);
        clearing.recordNormal(id, tick(s.expiry, uint64(spot) * 1e8));
    }

    function settleAll(uint256 id, address[] memory accounts) internal {
        clearing.settleAccounts(id, accounts);
    }

    function addrs(address a, address b) internal pure returns (address[] memory r) {
        r = new address[](2);
        r[0] = a;
        r[1] = b;
    }
}
