// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
// The health check's capacity (capacity.ts) and the quote gate's admission
// (admission.ts) must agree on the put reserve: a side is counted open at a
// cell exactly when a quote of that cell's smallest position would be admitted,
// with the same floors, reserve and held quotes.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { AdmissionRefused, _resetHolds, admit, heldNeed, release } from "../lib/desk/admission.ts";
import { capacity, needOf, notionalOf, smallestQty } from "../lib/desk/capacity.ts";

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const USD = (n) => BigInt(Math.round(n * 1e8));
const LOT = 10_000n;
const MAKER = "0x" + "9".repeat(40);
const W = (c) => "0x" + c.repeat(40);
const NOW = 1_800_000_000_000;
const T = NOW / 1000;
let n = 0n;
const nonce = () => ++n;

const putCell = { strike: USD(42_500), bidPerBtc: 1_914.89 };
const callCell = { strike: USD(45_000), bidPerBtc: 1_820.68 };
const FLOOR = USDC(250);
const RESERVE = USDC(1_200);
const market = {
  minNotional: USDC(10),
  maxNotional: USDC(100_000),
  maxTotalNotional: USDC(1_000_000),
  totalOpenNotional: 0n,
  lot: LOT,
  maxPremiumPerBtc: USDC(10_000),
  halted: null,
};
const limits = { floorUsdc: FLOOR, floorBtc: BTC(0.05), putReserveUsdc: RESERVE, walletCapUsdc: USDC(1_000_000) };

/** The smallest position at a cell, as an ask for admit. */
function smallestAsk(isPut, cell, writer) {
  const qty = smallestQty(cell.strike, market.minNotional, LOT);
  const need = needOf(isPut, cell, qty, market.maxPremiumPerBtc);
  return { writer, maker: MAKER, ticket: `${isPut}|${cell.strike}|${qty}`, deadline: T + 20, notional: notionalOf(cell.strike, qty), isPut, ...need };
}

/** Health's view of the side, and whether the gate would admit that cell's smallest quote, at the same book. */
function both(isPut, usdcFree, btcFree) {
  const held = heldNeed(MAKER, NOW);
  const cap = capacity({ ...market, usdcFree, btcFree, floorUsdc: FLOOR, floorBtc: BTC(0.05), putReserveUsdc: RESERVE, heldUsdc: held.usdc, heldBtc: held.btc, puts: [putCell], calls: [callCell] });
  const view = { at: T, makerUsdcFree: usdcFree, makerBtcFree: btcFree, writerOpen: 0, writerOpenNotional: 0n, used: new Set() };
  let admitted;
  try {
    const a = admit(smallestAsk(isPut, isPut ? putCell : callCell, W("f")), view, limits, NOW, nonce);
    admitted = true;
    // Leave the book as health saw it: this probe is not a held quote.
    release(a.id);
  } catch (e) {
    if (!(e instanceof AdmissionRefused)) throw e;
    admitted = false;
  }
  return { open: (isPut ? cap.put : cap.call).state === "open", admitted, cap };
}

beforeEach(() => {
  _resetHolds();
  n = 0n;
});

test("at every book around the call's boundary, health says open exactly when the gate admits", () => {
  const callNeed = smallestAsk(false, callCell, W("a")).usdc;
  const edge = FLOOR + RESERVE + callNeed; // the least free USDC that admits the smallest call
  for (const d of [-1_000_000n, -1n, 0n, 1n, 1_000_000n]) {
    const r = both(false, edge + d, BTC(5));
    assert.equal(r.open, d >= 0n, `health at edge${d >= 0n ? "+" : ""}${d}`);
    assert.equal(r.admitted, r.open, `gate vs health at edge${d >= 0n ? "+" : ""}${d}`);
    assert.equal(r.cap.callRoomUsdc, edge + d - FLOOR - RESERVE);
  }
});

test("the put side still opens below the call's boundary: the reserve is for puts", () => {
  const putNeed = smallestAsk(true, putCell, W("a")).usdc;
  for (const d of [-1n, 0n, 1n]) {
    const r = both(true, FLOOR + putNeed + d, BTC(5));
    assert.equal(r.open, d >= 0n);
    assert.equal(r.admitted, r.open, `gate vs health, put, edge+${d}`);
  }
  // Inside the reserve: puts open, calls closed, both by health and by the gate.
  const free = FLOOR + RESERVE / 2n;
  assert.deepEqual([both(true, free, BTC(5)).open, both(true, free, BTC(5)).admitted], [true, true]);
  assert.deepEqual([both(false, free, BTC(5)).open, both(false, free, BTC(5)).admitted], [false, false]);
});

test("held quotes move both the same way", () => {
  const callNeed = smallestAsk(false, callCell, W("a")).usdc;
  const view = { at: T, makerUsdcFree: USDC(10_000), makerBtcFree: BTC(5), writerOpen: 0, writerOpenNotional: 0n, used: new Set() };
  // A put quote still able to land holds 300 USDC of premium.
  const heldPut = { writer: W("b"), maker: MAKER, ticket: "held-put", btc: BTC(0.01), usdc: USDC(300), deadline: T + 20, notional: USDC(425), isPut: true };
  admit(heldPut, view, limits, NOW, nonce);
  const edge = FLOOR + RESERVE + USDC(300) + callNeed;
  for (const d of [-1n, 0n]) {
    const r = both(false, edge + d, BTC(5));
    assert.equal(r.open, d >= 0n, `health with a held put, edge+${d}`);
    assert.equal(r.admitted, r.open, `gate vs health with a held put, edge+${d}`);
  }
});
