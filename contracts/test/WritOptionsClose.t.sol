// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {WritOptions} from "../src/WritOptions.sol";
import {PythAdapter} from "../src/adapters/PythAdapter.sol";
import {MockBTC} from "./mocks/MockBTC.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";
import {MockPyth} from "./mocks/MockPyth.sol";

/// Early close: a writer buys the whole position back before expiry, in one
/// transaction that pays the maker, frees both sides and returns the collateral.
contract WritOptionsCloseTest is Test {
    bytes32 constant FEED_ID =
        0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;
    uint256 constant QUOTER_PK = 0xA11CE;
    uint256 constant OTHER_PK = 0xB0B;

    // The preview's terms: normal fixings 30 min / 10 min; short tests 2 min / 5 min.
    uint64 constant SHORT_TENOR = 1 days;
    uint64 constant DELAY = 30 minutes;
    uint64 constant CUTOFF = 10 minutes;
    uint64 constant SHORT_DELAY = 2 minutes;
    uint64 constant SHORT_CUTOFF = 5 minutes;

    MockUSDC usdc;
    MockBTC btc;
    MockPyth pyth;
    PythAdapter adapter;
    WritOptions core;

    address quoter;
    address maker;
    address writer = makeAddr("writer");
    address stranger = makeAddr("stranger");
    uint256 nonceCounter = 1;

    function setUp() public {
        quoter = vm.addr(QUOTER_PK);
        maker = address(this);
        usdc = new MockUSDC();
        btc = new MockBTC();
        pyth = new MockPyth();
        adapter = new PythAdapter(address(pyth), FEED_ID);
        core = new WritOptions(address(usdc), address(btc), address(adapter));
        core.registerMaker(maker, quoter);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);

        usdc.mint(maker, 1_000_000e6);
        btc.mint(maker, 100e8);
        usdc.approve(address(core), type(uint256).max);
        btc.approve(address(core), type(uint256).max);
        core.depositMakerUsdc(200_000e6);
        core.depositMakerBtc(50e8);

        usdc.mint(writer, 500_000e6);
        btc.mint(writer, 10e8);
        vm.startPrank(writer);
        usdc.approve(address(core), type(uint256).max);
        btc.approve(address(core), type(uint256).max);
        vm.stopPrank();

        vm.deal(address(this), 10 ether);
    }

    // ------------------------------------------------------------- helpers

    /// Strike $65,000, 0.1 BTC: put collateral 6,500 USDC, call collateral 0.1 BTC.
    function _quote(bool isPut, uint64 tenor) internal returns (WritOptions.Quote memory q) {
        q = WritOptions.Quote({
            writer: writer,
            maker: maker,
            isPut: isPut,
            strike: 65_000e8,
            qty: 1e7,
            expiry: uint64(block.timestamp + tenor),
            premium: isPut ? 120e6 : 90e6,
            quoteDeadline: uint64(block.timestamp + 60),
            nonce: nonceCounter++
        });
    }

    function _write(bool isPut, uint64 tenor) internal returns (uint256 id) {
        WritOptions.Quote memory q = _quote(isPut, tenor);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_PK, core.hashQuote(q));
        vm.prank(writer);
        id = core.writeOption(q, abi.encodePacked(r, s, v));
    }

    function _closeQuote(uint256 id, uint128 costUsdc)
        internal
        returns (WritOptions.CloseQuote memory c)
    {
        c = WritOptions.CloseQuote({
            positionId: id,
            writer: writer,
            maker: maker,
            payInBtc: false,
            costUsdc: costUsdc,
            costBtc: 0,
            btcPrice: 0,
            quoteDeadline: uint64(block.timestamp + 20),
            nonce: nonceCounter++
        });
    }

    /// The same price paid in BTC at `btcPrice`, rounded up as the contract checks.
    function _btcCloseQuote(uint256 id, uint128 costUsdc, uint64 btcPrice)
        internal
        returns (WritOptions.CloseQuote memory c)
    {
        c = _closeQuote(id, costUsdc);
        c.payInBtc = true;
        c.btcPrice = btcPrice;
        c.costBtc = uint64((uint256(costUsdc) * 1e10 + btcPrice - 1) / btcPrice);
    }

    function _signClose(WritOptions.CloseQuote memory c, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, core.hashCloseQuote(c));
        return abi.encodePacked(r, s, v);
    }

    function _close(WritOptions.CloseQuote memory c) internal {
        bytes memory sig = _signClose(c, QUOTER_PK);
        vm.prank(writer);
        core.closeEarly(c, sig);
    }

    function _expectCloseRevert(WritOptions.CloseQuote memory c, bytes4 selector) internal {
        bytes memory sig = _signClose(c, QUOTER_PK);
        vm.prank(writer);
        vm.expectRevert(selector);
        core.closeEarly(c, sig);
    }

    /// Into the window of a normal (one week) position written now.
    function _toWindow() internal {
        vm.warp(block.timestamp + DELAY);
    }

    function _oracleData(int64 price, uint64 publishTime, uint64 prevPublishTime)
        internal
        view
        returns (bytes memory)
    {
        bytes[] memory updates = new bytes[](1);
        updates[0] = pyth.createUpdateData(
            FEED_ID, price, uint64(uint256(int256(price)) / 10_000), -8, publishTime, prevPublishTime
        );
        return abi.encode(updates);
    }

    function _assertSolvent() internal view {
        assertEq(
            usdc.balanceOf(address(core)),
            core.makerUsdcFree() + core.makerUsdcReserved() + core.writerUsdcCollateral(),
            "usdc solvency invariant broken"
        );
        assertEq(
            btc.balanceOf(address(core)),
            core.makerBtcFree() + core.makerBtcReserved() + core.writerBtcCollateral(),
            "btc solvency invariant broken"
        );
    }

    /// One maker's book and the market totals, read together.
    struct Books {
        uint256 writerUsdc;
        uint256 writerBtc;
        uint128 usdcFree;
        uint128 usdcReserved;
        uint128 btcFree;
        uint128 btcReserved;
        uint256 writerUsdcCollateral;
        uint256 writerBtcCollateral;
        uint256 openNotional;
    }

    function _books() internal view returns (Books memory b) {
        (, uint128 uf, uint128 ur, uint128 bf, uint128 br,,) = core.makers(maker);
        b = Books(
            usdc.balanceOf(writer),
            btc.balanceOf(writer),
            uf,
            ur,
            bf,
            br,
            core.writerUsdcCollateral(),
            core.writerBtcCollateral(),
            core.totalOpenNotional()
        );
    }

    // ------------------------------------------------------------- the three ways to close

    function test_ClosePut_PaysFromCollateralAndFreesBothSides() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        Books memory a = _books();

        vm.expectEmit(true, true, true, true);
        emit WritOptions.OptionClosed(id, writer, maker, false, 84_870_001, 0, 0);
        _close(_closeQuote(id, 84_870_001));
        Books memory b = _books();

        // Writer: the collateral back, less the price. Nothing else moves.
        assertEq(b.writerUsdc, a.writerUsdc + 6_500e6 - 84_870_001, "writer usdc");
        assertEq(b.writerBtc, a.writerBtc, "writer btc");
        // Maker: the BTC reserve is free again, the price is in free USDC.
        assertEq(b.btcReserved, a.btcReserved - 1e7, "maker btc reserved");
        assertEq(b.btcFree, a.btcFree + 1e7, "maker btc free");
        assertEq(b.usdcFree, a.usdcFree + 84_870_001, "maker usdc free");
        assertEq(b.usdcReserved, a.usdcReserved, "maker usdc reserved");
        // Market: no collateral, no open notional left.
        assertEq(b.writerUsdcCollateral, a.writerUsdcCollateral - 6_500e6, "collateral");
        assertEq(b.openNotional, a.openNotional - 6_500e6, "open notional");
        _assertSolvent();

        WritOptions.Position memory p = core.getPosition(id);
        assertEq(uint8(p.state), uint8(WritOptions.PositionState.Closed));
        (uint64 closedAt, bool inBtc, uint128 cu, uint64 cb, uint64 rate) = core.closes(id);
        assertEq(closedAt, block.timestamp);
        assertFalse(inBtc);
        assertEq(cu, 84_870_001);
        assertEq(cb, 0);
        assertEq(rate, 0);
    }

    function test_CloseCallInUsdc_PullsOnlyThePriceAndReturnsAllBtc() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        // The writer approves exactly the price, nothing more.
        vm.prank(writer);
        usdc.approve(address(core), 86_090_000);
        Books memory a = _books();

        _close(_closeQuote(id, 86_090_000));
        Books memory b = _books();

        assertEq(b.writerUsdc, a.writerUsdc - 86_090_000, "writer usdc");
        assertEq(b.writerBtc, a.writerBtc + 1e7, "writer btc");
        assertEq(usdc.allowance(writer, address(core)), 0, "allowance used up exactly");
        assertEq(b.usdcReserved, a.usdcReserved - 6_500e6, "maker usdc reserved");
        assertEq(b.usdcFree, a.usdcFree + 6_500e6 + 86_090_000, "maker usdc free");
        assertEq(b.btcFree, a.btcFree, "maker btc free");
        assertEq(b.btcReserved, a.btcReserved, "maker btc reserved");
        assertEq(b.writerBtcCollateral, a.writerBtcCollateral - 1e7, "collateral");
        assertEq(b.openNotional, a.openNotional - 6_500e6, "open notional");
        _assertSolvent();
    }

    function test_CloseCallInBtc_TakesTheConvertedPriceFromCollateral() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        Books memory a = _books();

        // 86.09 USDC at $44,624.15 per BTC: 0.001929224... BTC, rounded up to 0.00192923.
        WritOptions.CloseQuote memory c = _btcCloseQuote(id, 86_090_000, 44_624_15000000);
        assertEq(c.costBtc, 192_923);
        _close(c);
        Books memory b = _books();

        assertEq(b.writerUsdc, a.writerUsdc, "writer usdc untouched");
        assertEq(b.writerBtc, a.writerBtc + 1e7 - 192_923, "writer btc: collateral less the price");
        assertEq(b.btcFree, a.btcFree + 192_923, "maker btc free");
        assertEq(b.usdcReserved, a.usdcReserved - 6_500e6, "maker usdc reserved");
        assertEq(b.usdcFree, a.usdcFree + 6_500e6, "maker usdc free");
        _assertSolvent();

        // The rate and the USDC value are kept with the close.
        (, bool inBtc, uint128 cu, uint64 cb, uint64 rate) = core.closes(id);
        assertTrue(inBtc);
        assertEq(cu, 86_090_000);
        assertEq(cb, 192_923);
        assertEq(rate, 44_624_15000000);
    }

    // ------------------------------------------------------------- closed means closed

    function test_Closed_CannotCloseAgainOrSettle() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        _close(_closeQuote(id, 50e6));

        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.PositionNotOpen.selector);

        uint64 expiry = core.getPosition(id).expiry;
        vm.warp(expiry + 5);
        bytes memory data = _oracleData(60_000e8, expiry + 2, expiry - 10);
        vm.expectRevert(WritOptions.PositionNotOpen.selector);
        core.settle{value: 1}(id, data);
        vm.expectRevert(WritOptions.PositionNotOpen.selector);
        core.settleFallback(id, 60_000e8);
    }

    /// The keeper settles what is still open in an expiry that also has closed
    /// positions; the closed ones keep their books as they were.
    function test_Keeper_SettlesTheOpenOnesBesideClosedOnes() public {
        uint256 a = _write(true, 7 days);
        uint256 b = _write(false, 7 days);
        uint256 c = _write(true, 7 days);
        uint256 d = _write(false, 7 days);
        _toWindow();
        _close(_closeQuote(a, 40e6));
        _close(_btcCloseQuote(d, 30e6, 60_000e8));
        Books memory before = _books();

        uint64 expiry = core.getPosition(b).expiry;
        vm.warp(expiry + 5);
        bytes memory data = _oracleData(60_000e8, expiry + 2, expiry - 10);

        // A batch naming a closed position is refused whole, as for a settled one...
        uint256[] memory withClosed = new uint256[](3);
        (withClosed[0], withClosed[1], withClosed[2]) = (a, b, c);
        vm.expectRevert(WritOptions.PositionNotOpen.selector);
        core.settleMany{value: 1}(withClosed, data);

        // ...and the open ones alone settle (what the keeper sends: state Open only).
        uint256[] memory open = new uint256[](2);
        (open[0], open[1]) = (b, c);
        core.settleMany{value: 1}(open, data);

        assertEq(uint8(core.getPosition(a).state), uint8(WritOptions.PositionState.Closed));
        assertEq(uint8(core.getPosition(d).state), uint8(WritOptions.PositionState.Closed));
        assertEq(uint8(core.getPosition(b).state), uint8(WritOptions.PositionState.Settled));
        assertEq(uint8(core.getPosition(c).state), uint8(WritOptions.PositionState.Settled));
        // $60,000 is below the $65,000 strike: the put (c) is assigned, the call (b) is not.
        assertTrue(core.getPosition(c).assigned);
        assertFalse(core.getPosition(b).assigned);
        Books memory after_ = _books();
        assertEq(after_.openNotional, 0, "nothing open");
        assertEq(after_.writerUsdcCollateral + after_.writerBtcCollateral, 0, "no collateral left");
        assertEq(after_.usdcReserved + after_.btcReserved, 0, "no reserve left");
        // Settling b and c changed nothing about a and d's close.
        assertEq(after_.writerBtc, before.writerBtc + 1e7 + 1e7, "b's BTC back, c's BTC delivered");
        _assertSolvent();
    }

    // ------------------------------------------------------------- the window

    function test_Window_NormalOpensAfterDelayAndEndsBeforeCutoff() public {
        uint256 id = _write(true, 7 days);
        uint64 written = uint64(block.timestamp);
        uint64 expiry = core.getPosition(id).expiry;

        (bool on, uint64 opensAt, uint64 endsAt) = core.closeWindow(id);
        assertTrue(on);
        assertEq(opensAt, written + DELAY);
        assertEq(endsAt, expiry - CUTOFF);

        vm.warp(opensAt - 1);
        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.CloseNotYetOpen.selector);
        vm.warp(endsAt);
        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.CloseWindowEnded.selector);
        vm.warp(endsAt - 1);
        _close(_closeQuote(id, 50e6));
        _assertSolvent();
    }

    function test_Window_ShortTestUsesItsOwnWindow() public {
        // A 30-minute test: under the one-day short tenor.
        uint256 id = _write(true, 30 minutes);
        uint64 written = uint64(block.timestamp);
        (, uint64 opensAt, uint64 endsAt) = core.closeWindow(id);
        assertEq(opensAt, written + SHORT_DELAY);
        assertEq(endsAt, written + 30 minutes - SHORT_CUTOFF);

        vm.warp(opensAt - 1);
        _expectCloseRevert(_closeQuote(id, 5e6), WritOptions.CloseNotYetOpen.selector);
        vm.warp(opensAt);
        _close(_closeQuote(id, 5e6));
        _assertSolvent();
    }

    function test_Window_NormalPositionsKeepTheirWindowWhateverTheShortOne() public {
        // Exactly at the short tenor counts as normal.
        uint256 id = _write(true, SHORT_TENOR);
        (, uint64 opensAt, uint64 endsAt) = core.closeWindow(id);
        assertEq(opensAt, block.timestamp + DELAY);
        assertEq(endsAt, block.timestamp + SHORT_TENOR - CUTOFF);
    }

    function test_Window_NoShortTenorPutsEveryPositionOnTheNormalWindow() public {
        core.setCloseTerms(true, 0, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);
        uint256 id = _write(true, 30 minutes);
        (bool on, uint64 opensAt, uint64 endsAt) = core.closeWindow(id);
        assertEq(opensAt, block.timestamp + DELAY);
        assertEq(endsAt, block.timestamp + 30 minutes - CUTOFF);
        // A 30-minute position under a 30 + 10 minute window can never close,
        // and the view says so.
        assertFalse(on);
        vm.warp(opensAt);
        _expectCloseRevert(_closeQuote(id, 5e6), WritOptions.CloseWindowEnded.selector);
    }

    // ------------------------------------------------------------- the maker's say

    function test_Terms_NotOfferedUntilTheMakerSetsThem() public {
        core.setCloseTerms(false, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);
        uint256 id = _write(true, 7 days);
        _toWindow();
        (bool on,,) = core.closeWindow(id);
        assertFalse(on);
        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.CloseNotOffered.selector);
    }

    function test_Terms_InactiveMakerCannotClose() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        core.setMakerActive(maker, false);
        (bool on,,) = core.closeWindow(id);
        assertFalse(on);
        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.MakerNotActive.selector);
    }

    function test_Terms_OnlyAMakerSetsThemAndACutoffIsAlwaysKept() public {
        vm.prank(stranger);
        vm.expectRevert(WritOptions.NotMaker.selector);
        core.setCloseTerms(true, 0, DELAY, CUTOFF, 0, 0);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, 0, DELAY, 0, 0, 0);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, 0);
        // Turning closes off needs no window.
        core.setCloseTerms(false, 0, 0, 0, 0, 0);
        assertFalse(core.closeTerms(maker).enabled);
    }

    function test_Terms_NoValueLongerThanThirtyDays() public {
        uint64 tooLong = 30 days + 1;
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, 0, DELAY, tooLong, 0, 0);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, 0, tooLong, CUTOFF, 0, 0);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, tooLong, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, tooLong, SHORT_CUTOFF);
        vm.expectRevert(WritOptions.InvalidCloseTerms.selector);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, tooLong);
        core.setCloseTerms(true, 30 days, 30 days, 30 days, 30 days, 30 days);
    }

    function test_Terms_ChangesApplyToPositionsAlreadyOpen() public {
        uint256 id = _write(true, 7 days);
        uint64 written = uint64(block.timestamp);
        core.setCloseTerms(true, SHORT_TENOR, 1 hours, 1 hours, SHORT_DELAY, SHORT_CUTOFF);
        (, uint64 opensAt, uint64 endsAt) = core.closeWindow(id);
        assertEq(opensAt, written + 1 hours);
        assertEq(endsAt, core.getPosition(id).expiry - 1 hours);
        vm.warp(written + DELAY);
        _expectCloseRevert(_closeQuote(id, 50e6), WritOptions.CloseNotYetOpen.selector);
    }

    // ------------------------------------------------------------- two makers

    /// A second maker with its own signer and books; no close terms until it sets them.
    function _secondMaker() internal returns (address m2) {
        m2 = makeAddr("maker2");
        core.registerMaker(m2, vm.addr(OTHER_PK));
        usdc.mint(m2, 100_000e6);
        btc.mint(m2, 10e8);
        vm.startPrank(m2);
        usdc.approve(address(core), type(uint256).max);
        btc.approve(address(core), type(uint256).max);
        core.depositMakerUsdc(50_000e6);
        core.depositMakerBtc(5e8);
        vm.stopPrank();
    }

    function _writeWith(address m, uint256 pk, bool isPut) internal returns (uint256 id) {
        WritOptions.Quote memory q = _quote(isPut, 7 days);
        q.maker = m;
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(pk, core.hashQuote(q));
        vm.prank(writer);
        id = core.writeOption(q, abi.encodePacked(r, s_, v));
    }

    function _makerBook(address m) internal view returns (uint128 uf, uint128 ur, uint128 bf, uint128 br) {
        (, uf, ur, bf, br,,) = core.makers(m);
    }

    function test_TwoMakers_ANewMakerOffersNoClosesUntilItSetsTerms() public {
        address m2 = _secondMaker();
        uint256 id = _writeWith(m2, OTHER_PK, true);
        _toWindow();
        (bool on,,) = core.closeWindow(id);
        assertFalse(on);
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        c.maker = m2;
        bytes memory sig = _signClose(c, OTHER_PK);
        vm.prank(writer);
        vm.expectRevert(WritOptions.CloseNotOffered.selector);
        core.closeEarly(c, sig);
    }

    function test_TwoMakers_AnotherMakersSignerCannotClose() public {
        address m2 = _secondMaker();
        uint256 id = _write(true, 7 days); // the first maker's position
        _toWindow();
        // The second maker, registered and signing for itself, names itself...
        WritOptions.CloseQuote memory c = _closeQuote(id, 1);
        c.maker = m2;
        bytes memory sig = _signClose(c, OTHER_PK);
        vm.prank(writer);
        vm.expectRevert(WritOptions.CloseMakerMismatch.selector);
        core.closeEarly(c, sig);
        // ...or names the position's maker with its own key.
        c = _closeQuote(id, 1);
        sig = _signClose(c, OTHER_PK);
        vm.prank(writer);
        vm.expectRevert(WritOptions.InvalidQuoteSignature.selector);
        core.closeEarly(c, sig);
    }

    function test_TwoMakers_AClosePaysOnlyItsOwnMaker() public {
        address m2 = _secondMaker();
        vm.prank(m2);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);
        uint256 mine = _write(false, 7 days);
        uint256 theirs = _writeWith(m2, OTHER_PK, false);
        _toWindow();
        bytes32 firstBook = _bookHash(maker);
        (uint128 uf2, uint128 ur2, uint128 bf2,) = _makerBook(m2);

        WritOptions.CloseQuote memory c = _btcCloseQuote(theirs, 40e6, 60_000e8);
        c.maker = m2;
        _closeSignedBy(c, OTHER_PK);

        assertEq(_bookHash(maker), firstBook, "the first maker's books do not move");
        (uint128 uf2b, uint128 ur2b, uint128 bf2b,) = _makerBook(m2);
        assertEq(ur2 - ur2b, 6_500e6, "the second maker's reserve is freed");
        assertEq(uf2b - uf2, 6_500e6);
        assertEq(bf2b - bf2, c.costBtc, "and it is paid");
        assertEq(uint8(core.getPosition(mine).state), uint8(WritOptions.PositionState.Open));
        _assertSolvent();
    }

    function _bookHash(address m) internal view returns (bytes32) {
        (uint128 uf, uint128 ur, uint128 bf, uint128 br) = _makerBook(m);
        return keccak256(abi.encode(uf, ur, bf, br));
    }

    function _closeSignedBy(WritOptions.CloseQuote memory c, uint256 pk) internal {
        bytes memory sig = _signClose(c, pk);
        vm.prank(writer);
        core.closeEarly(c, sig);
    }

    function test_Maker_CanWithdrawWhatACloseFrees() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        (uint128 ufBefore,,,) = _makerBook(maker);
        _close(_closeQuote(id, 30e6)); // paid in USDC: reserve freed plus the price
        (uint128 uf,,,) = _makerBook(maker);
        assertEq(uf - ufBefore, 6_500e6 + 30e6);
        uint256 before = usdc.balanceOf(maker);
        core.withdrawMakerUsdc(maker, uf);
        assertEq(usdc.balanceOf(maker) - before, uf);
        _assertSolvent();
    }

    // ------------------------------------------------------------- views and events

    function test_View_NoWindowForAPositionThatIsNotOpen() public {
        (bool on, uint64 o, uint64 e) = core.closeWindow(999);
        assertFalse(on);
        assertEq(o + e, 0);
        uint256 closed = _write(true, 7 days);
        uint256 settled = _write(false, 7 days);
        _toWindow();
        _close(_closeQuote(closed, 50e6));
        (on, o, e) = core.closeWindow(closed);
        assertFalse(on);
        assertEq(o + e, 0);
        uint64 expiry = core.getPosition(settled).expiry;
        vm.warp(expiry + 5);
        bytes memory data = _oracleData(60_000e8, expiry + 2, expiry - 10);
        core.settle{value: 1}(settled, data);
        (on, o, e) = core.closeWindow(settled);
        assertFalse(on);
        assertEq(o + e, 0);
    }

    function test_Events_BothCallPathsAndTheTerms() public {
        vm.expectEmit(true, false, false, true);
        emit WritOptions.MakerCloseTermsUpdated(maker, true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);
        core.setCloseTerms(true, SHORT_TENOR, DELAY, CUTOFF, SHORT_DELAY, SHORT_CUTOFF);

        uint256 a = _write(false, 7 days);
        uint256 b = _write(false, 7 days);
        _toWindow();
        vm.expectEmit(true, true, true, true);
        emit WritOptions.OptionClosed(a, writer, maker, false, 86_090_000, 0, 0);
        _close(_closeQuote(a, 86_090_000));
        WritOptions.CloseQuote memory c = _btcCloseQuote(b, 86_090_000, 44_624_15000000);
        vm.expectEmit(true, true, true, true);
        emit WritOptions.OptionClosed(b, writer, maker, true, 86_090_000, 192_923, 44_624_15000000);
        _close(c);
    }

    function test_Window_ShortWindowEndsExactlyAtItsCutoff() public {
        uint256 id = _write(true, 30 minutes);
        (, , uint64 endsAt) = core.closeWindow(id);
        vm.warp(endsAt);
        _expectCloseRevert(_closeQuote(id, 5e6), WritOptions.CloseWindowEnded.selector);
        vm.warp(endsAt - 1);
        _close(_closeQuote(id, 5e6));
        _assertSolvent();
    }

    // ------------------------------------------------------------- pause

    function test_Pause_StopsClosesButNotSettlement() public {
        uint256 id = _write(true, 7 days);
        uint256 other = _write(false, 7 days);
        _toWindow();
        core.pause();
        _expectCloseRevert(_closeQuote(id, 50e6), Pausable.EnforcedPause.selector);

        uint64 expiry = core.getPosition(other).expiry;
        vm.warp(expiry + 5);
        core.settle{value: 1}(other, _oracleData(70_000e8, expiry + 2, expiry - 10));
        assertEq(uint8(core.getPosition(other).state), uint8(WritOptions.PositionState.Settled));
        assertTrue(core.getPosition(other).assigned, "call above strike: assigned while paused");
        _assertSolvent();
    }

    function test_Pause_ClosesAgainOnceUnpaused() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        core.pause();
        core.unpause();
        _close(_closeQuote(id, 50e6));
        _assertSolvent();
    }

    // ------------------------------------------------------------- the quote

    function test_Quote_RevertWhen_Expired() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        vm.warp(c.quoteDeadline + 1);
        _expectCloseRevert(c, WritOptions.QuoteExpired.selector);
    }

    function test_Quote_RevertWhen_SentByAnotherWallet() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        bytes memory sig = _signClose(c, QUOTER_PK);
        vm.prank(stranger);
        vm.expectRevert(WritOptions.NotQuoteWriter.selector);
        core.closeEarly(c, sig);

        // A quote naming the stranger is no better: the position is not theirs.
        c.writer = stranger;
        sig = _signClose(c, QUOTER_PK);
        vm.prank(stranger);
        vm.expectRevert(WritOptions.NotQuoteWriter.selector);
        core.closeEarly(c, sig);
    }

    function test_Quote_RevertWhen_MakerIsNotThePositionsMaker() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        c.maker = stranger;
        _expectCloseRevert(c, WritOptions.CloseMakerMismatch.selector);
    }

    function test_Quote_RevertWhen_NonceUsedByAWriteOrAClose() public {
        uint256 id = _write(true, 7 days);
        uint256 id2 = _write(true, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        c.nonce = 1; // the first write's nonce
        _expectCloseRevert(c, WritOptions.NonceAlreadyUsed.selector);

        WritOptions.CloseQuote memory c1 = _closeQuote(id, 50e6);
        _close(c1);
        WritOptions.CloseQuote memory c2 = _closeQuote(id2, 50e6);
        c2.nonce = c1.nonce;
        _expectCloseRevert(c2, WritOptions.NonceAlreadyUsed.selector);
    }

    function test_Quote_RevertWhen_SignedByAnotherKeyOrAltered() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        bytes memory other = _signClose(c, OTHER_PK);
        vm.prank(writer);
        vm.expectRevert(WritOptions.InvalidQuoteSignature.selector);
        core.closeEarly(c, other);

        // The price the writer saw is the price signed: a lower one does not pass.
        bytes memory sig = _signClose(c, QUOTER_PK);
        c.costUsdc = 1e6;
        vm.prank(writer);
        vm.expectRevert(WritOptions.InvalidQuoteSignature.selector);
        core.closeEarly(c, sig);
    }

    function test_Quote_AWriteQuoteSignatureIsNotACloseQuote() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        WritOptions.Quote memory w = _quote(true, 7 days);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTER_PK, core.hashQuote(w));
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        vm.prank(writer);
        vm.expectRevert(WritOptions.InvalidQuoteSignature.selector);
        core.closeEarly(c, abi.encodePacked(r, s, v));
    }

    // ------------------------------------------------------------- the price

    function test_Cost_RevertWhen_Zero() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        _expectCloseRevert(_closeQuote(id, 0), WritOptions.InvalidCloseCost.selector);
    }

    function test_Cost_PutMustStayBelowItsCollateral() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        _expectCloseRevert(_closeQuote(id, 6_500e6), WritOptions.InvalidCloseCost.selector);
        _close(_closeQuote(id, 6_500e6 - 1));
        _assertSolvent();
    }

    function test_Cost_PutCannotPayInBtc() public {
        uint256 id = _write(true, 7 days);
        _toWindow();
        _expectCloseRevert(_btcCloseQuote(id, 50e6, 60_000e8), WritOptions.InvalidCloseCost.selector);
    }

    function test_Cost_UsdcPaymentCarriesNoBtcFields() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _closeQuote(id, 50e6);
        c.btcPrice = 60_000e8;
        _expectCloseRevert(c, WritOptions.InvalidCloseCost.selector);
        c = _closeQuote(id, 50e6);
        c.costBtc = 1;
        _expectCloseRevert(c, WritOptions.InvalidCloseCost.selector);
    }

    function test_Cost_BtcAmountMustBeThePriceConvertedRoundedUp() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        WritOptions.CloseQuote memory c = _btcCloseQuote(id, 86_090_000, 44_624_15000000);
        c.costBtc -= 1; // rounded down: the maker would be short a satoshi
        _expectCloseRevert(c, WritOptions.InvalidCloseCost.selector);
        c = _btcCloseQuote(id, 86_090_000, 44_624_15000000);
        c.costBtc += 1;
        _expectCloseRevert(c, WritOptions.InvalidCloseCost.selector);
        c = _btcCloseQuote(id, 86_090_000, 0 + 1);
        c.btcPrice = 0;
        _expectCloseRevert(c, WritOptions.InvalidCloseCost.selector);
    }

    function test_Cost_BtcPriceMustStayBelowTheCollateral() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        // 6,000 USDC at $60,000 is the whole 0.1 BTC.
        _expectCloseRevert(_btcCloseQuote(id, 6_000e6, 60_000e8), WritOptions.InvalidCloseCost.selector);
    }

    function test_Cost_CallInUsdcNeedsTheAllowance() public {
        uint256 id = _write(false, 7 days);
        _toWindow();
        vm.prank(writer);
        usdc.approve(address(core), 86_089_999);
        WritOptions.CloseQuote memory c = _closeQuote(id, 86_090_000);
        bytes memory sig = _signClose(c, QUOTER_PK);
        vm.prank(writer);
        vm.expectRevert();
        core.closeEarly(c, sig);
        assertEq(uint8(core.getPosition(id).state), uint8(WritOptions.PositionState.Open));
    }

    // ------------------------------------------------------------- fuzz

    /// Any mix of closes (each way) and settlements leaves the books exact, and
    /// once everything is done nothing is reserved, collateralized or open.
    function testFuzz_CloseAndSettleKeepTheBooks(uint128 cost, uint64 btcPrice, int64 fixing, uint8 ways)
        public
    {
        uint64 tenor = 7 days;
        uint256[4] memory ids =
            [_write(true, tenor), _write(false, tenor), _write(false, tenor), _write(true, tenor)];
        _toWindow();
        cost = uint128(bound(cost, 1, 6_400e6));
        btcPrice = uint64(bound(btcPrice, 70_000e8, 200_000e8)); // the BTC price stays under 0.1 BTC
        fixing = int64(int256(bound(int256(fixing), 1_000e8, 200_000e8)));

        uint256 open;
        uint256[] memory toSettle = new uint256[](4);
        for (uint256 i; i < 4; ++i) {
            bool closeIt = (ways >> i) & 1 == 1;
            if (!closeIt) {
                toSettle[open++] = ids[i];
                continue;
            }
            if (i == 2) _close(_btcCloseQuote(ids[i], cost, btcPrice));
            else _close(_closeQuote(ids[i], cost));
            _assertSolvent();
        }
        if (open > 0) {
            uint256[] memory batch = new uint256[](open);
            for (uint256 i; i < open; ++i) batch[i] = toSettle[i];
            uint64 expiry = core.getPosition(ids[0]).expiry;
            vm.warp(expiry + 5);
            core.settleMany{value: 1}(batch, _oracleData(fixing, expiry + 2, expiry - 10));
        }
        _assertSolvent();
        assertEq(core.totalOpenNotional(), 0);
        assertEq(core.makerUsdcReserved() + core.makerBtcReserved(), 0);
        assertEq(core.writerUsdcCollateral() + core.writerBtcCollateral(), 0);
    }
}
