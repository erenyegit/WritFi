// Position rows and the Positions (n) counter (lib/positions.ts).
// Run from the repository root (Node 22.18+ or 23.6+ runs .ts directly):
//   node --test trader/lib/positions.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isOpenPosition, positionPhase } from "./positions.ts";

const T = Date.UTC(2026, 11, 1, 15, 15) / 1000; // the Dec 1 15:15 UTC short series
const inst = (over: any = {}) => ({ state: "open", cutoff: T - 60, expiry: T, collateral_per_lot: "610.000000", settlement_price: null, payoff_per_lot: null, ...over });
const pos = (over: any = {}) => ({ amount_lots: 1, average_price: 535, realized_pnl: 0, series_state: "open", settled: false, ...over });

test("live before the cut-off; counted", () => {
  const ph = positionPhase(pos(), inst(), T - 61);
  assert.equal(ph.phase, "live");
  assert.ok(isOpenPosition(ph));
});

test("between cut-off and expiry: trading closed, still counted", () => {
  const ph = positionPhase(pos(), inst(), T - 30);
  assert.deepEqual(ph, { phase: "cutoff", expiry: T });
  assert.ok(isOpenPosition(ph));
});

test("expired with no price: awaiting, still counted", () => {
  const ph = positionPhase(pos(), inst(), T + 5);
  assert.deepEqual(ph, { phase: "awaiting", expiry: T });
  assert.ok(isOpenPosition(ph));
});

test("the live Dec 1 61,000 put: long 1 at 535, settled at 60,529.50, payout 4.705042 credited", () => {
  const ph = positionPhase(
    pos({ series_state: "finalized", settled: true }),
    inst({ state: "finalized", settlement_price: 60529.49576418, payoff_per_lot: "4.705042" }),
    T + 86400,
  );
  assert.equal(ph.phase, "settled");
  if (ph.phase !== "settled") return;
  assert.equal(ph.price, 60529.49576418);
  assert.equal(ph.cash, 4.705042);
  assert.equal(ph.credited, true);
  assert.equal(ph.total, -0.64);
  assert.ok(!isOpenPosition(ph));
});

test("short pays min(payoff, collateral) and keeps the premium", () => {
  const ph = positionPhase(
    pos({ amount_lots: -2, average_price: 500, series_state: "finalized", settled: false }),
    inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "700.000000", collateral_per_lot: "610.000000" }),
    T + 60,
  );
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.cash, -1220);
  assert.equal(ph.credited, false);
  assert.equal(ph.total, -1220 + 10);
});

test("worthless: cash 0; long loses the premium, short keeps it", () => {
  const i = inst({ state: "finalized", settlement_price: 62000, payoff_per_lot: "0.000000" });
  const l = positionPhase(pos({ series_state: "finalized", settled: true }), i, T + 60);
  const s = positionPhase(pos({ amount_lots: -1, series_state: "finalized", settled: true }), i, T + 60);
  if (l.phase !== "settled" || s.phase !== "settled") throw new Error("phase");
  assert.equal(l.cash, 0);
  assert.equal(l.total, -5.35);
  assert.equal(s.cash === 0, true);
  assert.equal(s.total, 5.35);
});

test("cancelled series: no payout, no price; counted until processed", () => {
  const ph = positionPhase(pos({ series_state: "cancelled", settled: false }), inst({ state: "cancelled" }), T + 8 * 86400);
  if (ph.phase !== "cancelled") throw new Error(ph.phase);
  assert.equal(ph.price, null);
  assert.equal(ph.cash, 0);
  assert.equal(ph.total, -5.35);
  assert.equal(ph.credited, false);
  assert.ok(isOpenPosition(ph));
  assert.ok(!isOpenPosition(positionPhase(pos({ series_state: "cancelled", settled: true }), inst({ state: "cancelled" }), T + 8 * 86400)));
});

test("counter: final price known but this account not processed yet is counted, long and short", () => {
  const fin = inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" });
  for (const amount_lots of [1, -1]) {
    const due = positionPhase(pos({ amount_lots, series_state: "finalized", settled: false }), fin, T + 60);
    assert.equal(due.phase, "settled");
    assert.ok(isOpenPosition(due), `amount ${amount_lots} unprocessed should count`);
    const done = positionPhase(pos({ amount_lots, series_state: "finalized", settled: true }), fin, T + 60);
    assert.ok(!isOpenPosition(done), `amount ${amount_lots} processed should not count`);
  }
});

test("counter: finalized position before the instrument list catches up is counted while unprocessed", () => {
  const ph = positionPhase(pos({ series_state: "finalized", settled: false }), inst(), T + 30);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.price, null);
  assert.ok(isOpenPosition(ph));
});

test("counter: processing unknown (no session) is not counted", () => {
  const fin = inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" });
  assert.ok(!isOpenPosition(positionPhase(pos({ series_state: "finalized", settled: false }), fin, T + 60, false)));
});

test("counter: a sequence through expiry counts until the account is processed", () => {
  const seq: [any, any, number, boolean][] = [
    [pos(), inst(), T - 120, true], // live
    [pos(), inst(), T - 30, true], // cut-off
    [pos(), inst(), T + 5, true], // waiting for the price
    [pos({ series_state: "finalized" }), inst(), T + 10, true], // final, instrument list not caught up
    [pos({ series_state: "finalized" }), inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" }), T + 20, true], // being credited
    [pos({ series_state: "finalized", settled: true }), inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" }), T + 80, false], // paid
  ];
  for (const [p, i, now, counted] of seq) assert.equal(isOpenPosition(positionPhase(p, i, now)), counted, `${p.series_state}/${i.state}@${now - T}`);
});

test("position finalized before the instrument list catches up: settled, no price or cash yet", () => {
  const ph = positionPhase(pos({ series_state: "finalized" }), inst(), T + 30);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.price, null);
  assert.equal(ph.cash, null);
  assert.equal(ph.total, null);
});

test("size 0 is flat and not counted; hidden series stays live", () => {
  assert.equal(positionPhase(pos({ amount_lots: 0 }), inst(), T - 100).phase, "flat");
  assert.ok(!isOpenPosition(positionPhase(pos({ amount_lots: 0 }), inst(), T - 100)));
  assert.equal(positionPhase(pos(), undefined, T + 100).phase, "live");
});

test("no entry price known: total stays null", () => {
  const ph = positionPhase(pos({ average_price: null, series_state: "finalized", settled: true }), inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "1.000000" }), T + 60);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.cash, 1);
  assert.equal(ph.total, null);
});

test("frozen 'open' position, instrument already finalized: settled with price and cash, processing unknown, not counted", () => {
  const ph = positionPhase(pos(), inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" }), T + 3600);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.price, 60500);
  assert.equal(ph.cash, 5);
  assert.equal(ph.credited, null);
  assert.ok(Math.abs(ph.total! - -0.35) < 1e-9);
  assert.ok(!isOpenPosition(ph));
});

test("frozen 'open' position, instrument cancelled: cancelled, processing unknown, not counted", () => {
  const ph = positionPhase(pos({ amount_lots: -1 }), inst({ state: "cancelled" }), T + 8 * 86400);
  if (ph.phase !== "cancelled") throw new Error(ph.phase);
  assert.equal(ph.credited, null);
  assert.equal(ph.total, 5.35);
  assert.ok(!isOpenPosition(ph));
});

test("credited is known when the position itself says finalized", () => {
  const ph = positionPhase(pos({ series_state: "finalized", settled: false }), inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "0.000000" }), T + 60);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.credited, false);
});

test("a short with nothing to pay has cash 0, not -0; a break-even total is 0, not -0", () => {
  const s = positionPhase(pos({ amount_lots: -1, series_state: "finalized", settled: true }), inst({ state: "finalized", settlement_price: 62000, payoff_per_lot: "0.000000" }), T + 60);
  if (s.phase !== "settled") throw new Error(s.phase);
  assert.ok(Object.is(s.cash, 0));
  const c = positionPhase(pos({ amount_lots: -1, series_state: "cancelled" }), inst({ state: "cancelled" }), T + 60);
  if (c.phase !== "cancelled") throw new Error(c.phase);
  assert.ok(Object.is(c.cash, 0));
  const b = positionPhase(pos({ average_price: 90, realized_pnl: 0.3, series_state: "finalized", settled: true }), inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "0.600000" }), T + 60);
  if (b.phase !== "settled") throw new Error(b.phase);
  assert.ok(Object.is(b.total, 0), String(b.total));
});

test("without fresh position data (no session) the processing is unknown", () => {
  const ph = positionPhase(pos({ series_state: "finalized", settled: false }), inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "1.000000" }), T + 60, false);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.credited, null);
});
