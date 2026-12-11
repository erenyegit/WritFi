// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { capacity, needOf, notionalOf, siteState, smallestQty } from "../lib/desk/capacity.ts";

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const USD = (n) => BigInt(Math.round(n * 1e8));
const LOT = 10_000n;

// A put cell and a call cell like the live board on 6 December 2026 (spot ~$43,700).
const putCell = { strike: USD(42_500), bidPerBtc: 1_914.89 };
const callCell = { strike: USD(45_000), bidPerBtc: 1_820.68 };

const base = {
  floorUsdc: USDC(250),
  floorBtc: BTC(0.05),
  heldUsdc: 0n,
  heldBtc: 0n,
  minNotional: USDC(10),
  maxNotional: USDC(100_000),
  maxTotalNotional: USDC(1_000_000),
  totalOpenNotional: USDC(159_240),
  lot: LOT,
  maxPremiumPerBtc: USDC(10_000),
  halted: null,
  puts: [putCell, { strike: USD(38_000), bidPerBtc: 752.24 }],
  calls: [callCell, { strike: USD(50_000), bidPerBtc: 580.77 }],
};

test("the smallest position is the fewest whole lots that reach the minimum notional", () => {
  assert.equal(smallestQty(USD(42_500), USDC(10), LOT), BTC(0.0003)); // 12.75 USDC; 0.0002 is 8.50
  assert.equal(smallestQty(USD(50_000), USDC(10), LOT), BTC(0.0002)); // exactly 10
  assert.equal(smallestQty(USD(38_000), USDC(10), LOT), BTC(0.0003)); // 11.40
  assert.ok(notionalOf(USD(42_500), BTC(0.0003)) >= USDC(10));
});

test("a put needs its size in BTC and its premium in USDC; a call needs notional plus premium in USDC", () => {
  // The premium exactly as priceQuote computes it: Math.floor(bidPerBtc * qtyBtc * 1e6).
  const quoted = (bid, qtyBtc) => BigInt(Math.floor(bid * qtyBtc * 1e6));
  assert.deepEqual(needOf(true, putCell, BTC(0.0003), 0n), { btc: BTC(0.0003), usdc: quoted(1_914.89, 0.0003) });
  assert.deepEqual(needOf(false, callCell, BTC(0.0003), 0n), { btc: 0n, usdc: USDC(13.5) + quoted(1_820.68, 0.0003) });
  for (const q of [0.0001, 0.0003, 0.0007, 0.005, 0.0123, 0.1709, 1]) {
    assert.equal(needOf(true, putCell, BTC(q), 0n).usdc, quoted(1_914.89, q), `put ${q}`);
  }
});

test("today's book: BTC exactly at its floor and 2.81 USDC above it opens neither side", () => {
  const c = capacity({ ...base, usdcFree: 252_808_778n, btcFree: BTC(0.05) });
  assert.equal(c.state, "known");
  assert.equal(c.roomBtc, 0n);
  assert.equal(c.roomUsdc, 2_808_778n);
  assert.equal(c.put.state, "closed");
  assert.equal(c.call.state, "closed");
  assert.equal(c.put.maxQtyEveryCell, 0n);
  assert.equal(siteState(true, c), "no_capacity");
});

test("BTC without USDC: puts stay closed once the premium does not fit above the USDC floor", () => {
  const c = capacity({ ...base, usdcFree: USDC(250), btcFree: BTC(1.05) });
  assert.equal(c.roomBtc, BTC(1));
  assert.equal(c.put.state, "closed");
  assert.equal(c.put.maxQtyEveryCell, 0n);
});

test("after 1 tBTC and 2,000 USDC: both sides open, and the premium bounds the put size", () => {
  const c = capacity({ ...base, usdcFree: 2_252_808_778n, btcFree: BTC(1.05) });
  assert.equal(c.put.state, "open");
  assert.equal(c.call.state, "open");
  assert.equal(siteState(true, c), "ok");
  // 2,002.81 USDC of room at 1,914.89 USDC per BTC is 1.0459 BTC, so the 1 BTC of room binds here.
  assert.equal(c.put.maxQtyEveryCell, BTC(1));
  // A call at $50,000 takes 50,580.77 USDC per BTC: 2,002.81 / 50,580.77 = 0.0395 BTC.
  assert.equal(c.call.maxQtyEveryCell, BTC(0.0395));
});

test("with more BTC than the USDC can pay premiums for, USDC bounds the put size", () => {
  const c = capacity({ ...base, usdcFree: USDC(450), btcFree: BTC(3) });
  // 200 USDC of room / 1,914.89 per BTC at the dearest cell = 0.1044 BTC.
  assert.equal(c.put.maxQtyEveryCell, BTC(0.1044));
});

test("held quotes count against the room", () => {
  const free = { ...base, usdcFree: USDC(260), btcFree: BTC(0.06) };
  assert.equal(capacity(free).put.state, "open");
  const held = capacity({ ...free, heldBtc: BTC(0.0099), heldUsdc: USDC(9.5) });
  assert.equal(held.roomBtc, BTC(0.0001));
  assert.equal(held.put.state, "closed");
  assert.equal(held.call.state, "closed");
});

test("a side open at some cells only is partial, and the site is limited", () => {
  // 11 USDC of room: the $50,000 call (10 USDC + 0.12 premium) fits, the $45,000 one (13.50 + 0.55) does not.
  const c = capacity({ ...base, usdcFree: USDC(261), btcFree: BTC(0.05) });
  assert.equal(c.call.state, "partial");
  assert.equal(c.call.cellsOpen, 1);
  assert.equal(c.put.state, "closed");
  assert.equal(siteState(true, c), "limited");
});

test("the maker's premium cap lowers what a put needs", () => {
  const capped = capacity({ ...base, maxPremiumPerBtc: USDC(100), usdcFree: USDC(250.05), btcFree: BTC(0.06) });
  // (cap as the contract applies it: maxPremiumPerBtc * qty / 1e8)
  // 0.0003 BTC at most 100 USDC/BTC is a 0.03 USDC premium, inside 0.05 of room.
  assert.equal(capped.put.state, "open");
});

test("an unreadable book or price is unknown, never open and never zero", () => {
  const c = capacity({ unknown: "maker book unreadable: over rate limit" });
  assert.equal(c.state, "unknown");
  assert.equal(c.put.state, "unknown");
  assert.equal(c.call.state, "unknown");
  assert.equal(c.reason, "maker book unreadable: over rate limit");
  assert.equal(siteState(true, c), "capacity_unknown");
});

test("no listed strikes for a side is unknown for that side", () => {
  const c = capacity({ ...base, usdcFree: USDC(5_000), btcFree: BTC(1), calls: [] });
  assert.equal(c.put.state, "open");
  assert.equal(c.call.state, "unknown");
  assert.equal(siteState(true, c), "capacity_unknown");
});

test("an impaired site is impaired whatever the capacity", () => {
  const c = capacity({ ...base, usdcFree: USDC(5_000), btcFree: BTC(1) });
  assert.equal(siteState(false, c), "impaired");
});

test("a paused market or an inactive maker opens nothing, whatever the room", () => {
  const c = capacity({ ...base, usdcFree: USDC(50_000), btcFree: BTC(5), halted: "market paused" });
  assert.equal(c.put.state, "closed");
  assert.equal(c.call.state, "closed");
  assert.equal(c.reason, "market paused");
  assert.equal(siteState(true, c), "no_capacity");
});

test("the open-interest cap and the maximum notional bound what can open", () => {
  // 12 USDC of open interest left: the $42,500 put's smallest ticket (12.75) does not fit, the $38,000 one (11.40) does.
  const nearCap = capacity({ ...base, usdcFree: USDC(50_000), btcFree: BTC(5), totalOpenNotional: USDC(1_000_000 - 12) });
  assert.equal(nearCap.put.state, "partial");
  assert.equal(nearCap.put.cellsOpen, 1);
  assert.equal(nearCap.put.unquotable, 0, "the open-interest cap closes cells; it does not make them unquotable");
  const full = capacity({ ...base, usdcFree: USDC(50_000), btcFree: BTC(5), totalOpenNotional: USDC(1_000_000) });
  assert.equal(siteState(true, full), "no_capacity");
  // A big book: the size every cell can take is bounded by the 100,000 USDC maximum notional.
  const big = capacity({ ...base, usdcFree: USDC(10_000_000), btcFree: BTC(100), totalOpenNotional: 0n });
  assert.equal(big.put.maxQtyEveryCell, BTC(2.3529)); // 100,000 / 42,500 = 2.35294 -> 2.3529 BTC
});

test("a cell whose premium reaches the notional, or rounds to zero, is handled as priceQuote does", () => {
  // Deep in the money for a put would pay more than the notional: never quoted.
  const silly = capacity({ ...base, usdcFree: USDC(50_000), btcFree: BTC(5), puts: [{ strike: USD(40_000), bidPerBtc: 45_000 }], maxPremiumPerBtc: 0n });
  assert.equal(silly.put.state, "unknown");
  assert.equal(silly.put.unquotable, 1);
  // 0.002 USD per BTC rounds to zero at 0.0002 BTC: the smallest quotable size is larger.
  const tiny = capacity({ ...base, usdcFree: USDC(5_000), btcFree: BTC(5), calls: [{ strike: USD(50_000), bidPerBtc: 0.002 }] });
  assert.equal(tiny.call.state, "open");
  assert.ok(tiny.call.smallest.qty > BTC(0.0002));
  assert.ok(tiny.call.smallest.usdc - notionalOf(USD(50_000), tiny.call.smallest.qty) > 0n);
});

test("the put reserve narrows only the call side's USDC room", () => {
  // 2,000 USDC free, floor 250, reserve 1,200: puts see 1,750, calls 550.
  const c = capacity({ ...base, usdcFree: USDC(2_000), btcFree: BTC(5), putReserveUsdc: USDC(1_200) });
  assert.equal(c.roomUsdc, USDC(1_750));
  assert.equal(c.callRoomUsdc, USDC(550));
  const none = capacity({ ...base, usdcFree: USDC(2_000), btcFree: BTC(5) });
  assert.equal(none.callRoomUsdc, none.roomUsdc);
  // The call side takes less than without the reserve; the put side the same.
  assert.ok(c.call.maxQtyEveryCell < none.call.maxQtyEveryCell);
  assert.equal(c.put.maxQtyEveryCell, none.put.maxQtyEveryCell);
});

test("held quotes count once: the call room is free less floor, held and reserve", () => {
  const c = capacity({ ...base, usdcFree: USDC(1_500), btcFree: BTC(5), heldUsdc: USDC(40), putReserveUsdc: USDC(1_200) });
  assert.equal(c.roomUsdc, USDC(1_210));
  assert.equal(c.callRoomUsdc, USDC(10)); // below the smallest call ticket (13.5 + premium)
  assert.equal(c.call.state, "closed");
  assert.equal(c.put.state, "open");
  assert.equal(siteState(true, c), "limited");
});
