// Position rows and the Positions (n) counter (lib/positions.ts).
// Run from the repository root (Node 22.18+ or 23.6+ runs .ts directly):
//   node --test trader/lib/positions.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { FAILED_POLLS_BEFORE_STALE, isOpenPosition, positionPhase, positionsFresh, positionsTabLabel, settlementUnknown, snapshotNote, unknownNote } from "./positions.ts";

const T = Date.UTC(2026, 11, 1, 15, 15) / 1000; // the Dec 1 15:15 UTC short series
const inst = (over: any = {}) => ({ state: "open", cutoff: T - 60, expiry: T, collateral_per_lot: "610.000000", settlement_price: null, payoff_per_lot: null, ...over });
const pos = (over: any = {}) => ({ amount_lots: 1, average_price: 535, realized_pnl: 0, series_state: "open", settled: false, ...over });

test("live before the cut-off; counted", () => {
  const ph = positionPhase(pos(), inst(), T - 66);
  assert.equal(ph.phase, "live");
  assert.ok(isOpenPosition(ph));
});

test("between cut-off and expiry: trading closed, still counted", () => {
  const ph = positionPhase(pos(), inst(), T - 30);
  assert.deepEqual(ph, { phase: "cutoff", expiry: T });
  assert.ok(isOpenPosition(ph));
});

test("once the matcher takes no more orders the row says so, a few seconds before the cut-off", () => {
  assert.equal(positionPhase(pos(), inst(), T - 66).phase, "live");
  assert.equal(positionPhase(pos(), inst(), T - 64).phase, "cutoff");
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

test("frozen (no session) open position, instrument already finalized: settled with price and cash, processing unknown, not counted", () => {
  const ph = positionPhase(pos(), inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" }), T + 3600, false);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.price, 60500);
  assert.equal(ph.cash, 5);
  assert.equal(ph.credited, null);
  assert.ok(Math.abs(ph.total! - -0.35) < 1e-9);
  assert.ok(!isOpenPosition(ph));
});

test("frozen (no session) open position, instrument cancelled: cancelled, processing unknown, not counted", () => {
  const ph = positionPhase(pos({ amount_lots: -1 }), inst({ state: "cancelled" }), T + 8 * 86400, false);
  if (ph.phase !== "cancelled") throw new Error(ph.phase);
  assert.equal(ph.credited, null);
  assert.equal(ph.total, 5.35);
  assert.ok(!isOpenPosition(ph));
});

test("with a session, a finalized position not processed yet is credited false: known and counted", () => {
  const ph = positionPhase(pos({ series_state: "finalized", settled: false }), inst({ state: "finalized", settlement_price: 1, payoff_per_lot: "0.000000" }), T + 60, true);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.credited, false);
  assert.ok(isOpenPosition(ph));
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

test("without a session, a row the data already shows as processed stays processed (settled never reverts)", () => {
  const fin = inst({ state: "finalized", settlement_price: 60529.49576418, payoff_per_lot: "4.705042" });
  const paid = positionPhase(pos({ series_state: "finalized", settled: true }), fin, T + 86400, false);
  if (paid.phase !== "settled") throw new Error(paid.phase);
  assert.equal(paid.credited, true);
  assert.ok(!settlementUnknown(paid));
  assert.ok(!isOpenPosition(paid));
  const released = positionPhase(pos({ amount_lots: -1, series_state: "cancelled", settled: true }), inst({ state: "cancelled" }), T + 86400, false);
  if (released.phase !== "cancelled") throw new Error(released.phase);
  assert.equal(released.credited, true);
  assert.ok(!settlementUnknown(released));
});

test("with a session, a position polled just before the series ended is not processed yet: counted, not unknown", () => {
  const ph = positionPhase(pos(), inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" }), T + 30, true);
  if (ph.phase !== "settled") throw new Error(ph.phase);
  assert.equal(ph.credited, false);
  assert.ok(isOpenPosition(ph));
  assert.ok(!settlementUnknown(ph));
});

test("settlementUnknown: only final rows without a session; never also counted", () => {
  const fin = inst({ state: "finalized", settlement_price: 60500, payoff_per_lot: "5.000000" });
  const cases: [any, any, number, boolean][] = [
    [pos(), inst(), T - 120, true], // live
    [pos(), inst(), T + 5, true], // waiting for the price
    [pos(), inst(), T + 5, false], // waiting, no session: still counted, not unknown
    [pos({ series_state: "finalized", settled: false }), fin, T + 60, true], // being credited
    [pos({ series_state: "finalized", settled: true }), fin, T + 60, true], // paid
    [pos({ series_state: "finalized", settled: false }), fin, T + 60, false], // no session: unknown
    [pos({ series_state: "finalized", settled: true }), fin, T + 60, false], // paid, no session: still paid
    [pos(), fin, T + 60, false], // frozen open, instrument ended: unknown
    [pos({ series_state: "cancelled" }), inst({ state: "cancelled" }), T + 60, false], // cancelled, no session: unknown
    [pos({ amount_lots: 0 }), fin, T + 60, false], // flat
  ];
  const unknown = [false, false, false, false, false, true, false, true, true, false];
  cases.forEach(([p, i, now, fresh], k) => {
    const ph = positionPhase(p, i, now, fresh);
    assert.equal(settlementUnknown(ph), unknown[k], `case ${k}`);
    assert.ok(!(settlementUnknown(ph) && isOpenPosition(ph)), `case ${k} both`);
  });
});

test("positionsFresh: only an answer to the current login token", () => {
  assert.equal(positionsFresh(null, "a"), false); // no session (closed, expired, before login)
  assert.equal(positionsFresh("a", null), false); // nothing polled yet, or polls keep failing
  assert.equal(positionsFresh("b", "a"), false); // rejoin before its first answer
  assert.equal(positionsFresh("a", "a"), true);
  assert.ok(FAILED_POLLS_BEFORE_STALE >= 2); // one dropped request does not turn the rows unknown
});

test("unknownNote: without a session it says one is needed and names the ticket's button", () => {
  const none = { active: false, signedIn: false, renew: false, starting: false };
  const off = unknownNote(1, { ...none, button: "Join" });
  assert.match(off, /settlement of 1 position has been processed/);
  assert.match(off, /^Positions are not updated without a session: /);
  assert.match(off, /To update, use “Join” in the ticket\.$/);
  for (const button of ["Renew", "Sign again", "Deposit", "Start session"])
    assert.match(unknownNote(2, { ...none, renew: button === "Renew", button }), new RegExp(`settlement of 2 positions .*use “${button}” in the ticket\\.$`));
  assert.match(unknownNote(2, { ...none, renew: true, button: "Start session" }), /^Positions are not updated without an active session: /); // expired key, gas path
  assert.match(unknownNote(2, { ...none, button: null }), /To update, start a session in the ticket\.$/); // relayer still being checked, or an earlier step first
  assert.match(unknownNote(2, { ...none, starting: true, button: null }), /A session is being started in the ticket; this updates once it is active\.$/); // join in flight, button off
  assert.match(unknownNote(2, { ...none, active: true, button: null }), /still signing in: .* not known yet\. This updates once it has signed in\.$/);
  assert.match(unknownNote(2, { ...none, active: true, signedIn: true, button: null }), /^Waiting for this session's next account update: .* not known yet\.$/);
});

test("positionsTabLabel: unknown rows apart from the count; 'session needed' only without an active session", () => {
  assert.equal(positionsTabLabel(2, 0, false), "Positions (2)");
  assert.equal(positionsTabLabel(0, 0, true), "Positions (0)");
  assert.equal(positionsTabLabel(0, 2, false), "Positions (0 + 2 unknown, session needed)");
  assert.equal(positionsTabLabel(1, 1, true), "Positions (1 + 1 unknown)"); // signing in or waiting for the next poll
  assert.equal(positionsTabLabel(2, 0, false, false), "Positions (2 not updated)");
  assert.equal(positionsTabLabel(2, 1, false, false), "Positions (2 not updated + 1 unknown, session needed)");
  assert.equal(positionsTabLabel(0, 0, true, false), "Positions (0)");
});

test("snapshotNote: rows that are not updated say since when, why, and what to press", () => {
  const none = { active: false, signedIn: false, renew: false, starting: false, button: "Join" };
  const at = "Dec 11, 07:58:55 UTC";
  const p = snapshotNote("positions", at, none);
  assert.match(p, /^Not updated without a session\. Sizes are from the last update at Dec 11, 07:58:55 UTC;/);
  assert.match(p, /marks and unrealized P&L are left out.*use “Join” in the ticket\.$/);
  const o = snapshotNote("orders", at, { ...none, renew: true, button: "Renew" });
  assert.match(o, /^Not updated without an active session\. These orders were open at the last update at .*may have filled or ended since\./);
  assert.match(o, /end with that session\. To update, use “Renew”/);
  // The session is fine and the matcher is not: nothing to press.
  const down = snapshotNote("orders", null, { ...none, active: true, signedIn: true });
  assert.match(down, /^The matcher is not answering; this page keeps trying\./);
  assert.doesNotMatch(down, /in the ticket/);
});
