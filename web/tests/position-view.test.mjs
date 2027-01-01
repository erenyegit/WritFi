// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { effectivePrice } from "../lib/earnScenario.ts";
import {
  askedStrike,
  canFilter,
  daysOf,
  effectiveTarget,
  EVERYTHING,
  finished,
  historyOrder,
  inForce,
  narrow,
  openOrder,
  outcomeVerb,
  paid,
  paidTitle,
  placeHref,
  priceIsOld,
  readPlace,
  sameTermsHref,
  sortRows,
  stageOf,
  targetPlace,
  totals,
  tradeUsdc,
  versusHeld,
  wouldTrade,
} from "../lib/positionView.ts";

const usd = (v) => BigInt(Math.round(v * 1e8));
const T = 1_798_790_400; // Fri 1 Jan 2027, 08:00 UTC
const put = { isPut: true, strike: usd(47_500), qty: 1_000_000n, expiry: BigInt(T), collateral: 475_000_000n, premium: 8_250_000n, settlementPrice: 0n, assigned: false, state: 1 };
const call = { isPut: false, strike: usd(52_000), qty: 1_000_000n, expiry: BigInt(T + 604_800), collateral: 1_000_000n, premium: 9_680_000n, settlementPrice: 0n, assigned: false, state: 1 };
const settled = (p, price) => ({ ...p, state: 2, settlementPrice: usd(price), assigned: wouldTrade(p, price) });

test("what comes back, in the asset it comes back in; the premium is never in it", () => {
  assert.deepEqual(paid(put, true), { token: "BTC", amount: 1_000_000n });
  assert.deepEqual(paid(put, false), { token: "USDC", amount: 475_000_000n });
  assert.deepEqual(paid(call, true), { token: "USDC", amount: 520_000_000n });
  assert.deepEqual(paid(call, false), { token: "BTC", amount: 1_000_000n });
});

test("the trade is rounded up to the last USDC unit, as the contract does", () => {
  assert.equal(tradeUsdc({ strike: 1n, qty: 1n }), 1n);
  assert.equal(tradeUsdc({ strike: usd(49_600), qty: 30_000n }), 14_880_000n);
  assert.equal(tradeUsdc({ strike: usd(49_600.01), qty: 30_001n }), 14_880_500n);
});

test("at the target exactly nothing trades, on either side", () => {
  assert.equal(wouldTrade(put, 47_500), false);
  assert.equal(wouldTrade(put, 47_499.99), true);
  assert.equal(wouldTrade(call, 52_000), false);
  assert.equal(wouldTrade(call, 52_000.01), true);
});

test("a position runs, is fixed, falls due and settles", () => {
  assert.equal(stageOf(put, T - 1, 60), "running");
  assert.equal(stageOf(put, T, 60), "fixed");
  assert.equal(stageOf(put, T + 59, 60), "fixed");
  assert.equal(stageOf(put, T + 60, 60), "due");
  assert.equal(stageOf(settled(put, 40_000), T - 5, 60), "settled");
});

test("the outcome in words matches what the contract recorded", () => {
  assert.equal(outcomeVerb(settled(put, 45_000)), "Bought");
  assert.equal(outcomeVerb(settled(put, 48_000)), null);
  assert.equal(outcomeVerb(settled(call, 53_000)), "Sold");
  assert.equal(paidTitle(settled(put, 45_000)), "Received at settlement");
  assert.equal(paidTitle(settled(call, 53_000)), "Received at settlement");
  assert.equal(paidTitle(settled(put, 47_500)), "Collateral returned");
  assert.equal(finished(settled(put, 45_000)), "below");
  assert.equal(finished(settled(put, 47_500)), "exactly at");
  assert.equal(finished(settled(call, 53_000)), "above");
});

test("against holding: the premium counts once, and the trade costs the distance to the target", () => {
  const p = { ...put, strike: usd(48_500), collateral: 485_000_000n, premium: 6_590_000n };
  assert.deepEqual(versusHeld(p, usd(46_000)), { trades: true, inBtc: true, ends: 460_000_000n, held: 485_000_000n, difference: -18_410_000n });
  assert.deepEqual(versusHeld(p, usd(50_000)), { trades: false, inBtc: false, ends: 485_000_000n, held: 485_000_000n, difference: 6_590_000n });
  assert.deepEqual(versusHeld(call, usd(55_000)), { trades: true, inBtc: false, ends: 520_000_000n, held: 550_000_000n, difference: -20_320_000n });
  assert.deepEqual(versusHeld(call, usd(51_000)), { trades: false, inBtc: true, ends: 510_000_000n, held: 510_000_000n, difference: 9_680_000n });
  // Exactly at the target nothing trades, and the premium is the whole difference.
  for (const q of [p, call]) assert.equal(versusHeld(q, q.strike).trades, false);
  for (const q of [p, call]) assert.equal(versusHeld(q, q.strike).difference, q.premium);
  // It agrees with what the contract records, cents and all.
  for (const price of [47_499.99999999, 49_809.6282242, 52_000.00000001]) {
    for (const q of [put, call]) assert.equal(versusHeld(q, usd(price)).trades, wouldTrade(q, price));
  }
});

test("the target sits on the side of today's price it is really on", () => {
  const below = targetPlace(usd(47_500), 50_000);
  assert.ok(Math.abs(below.pct + 5) < 1e-9 && Math.abs(below.at - 33) < 1e-9);
  // A put whose target BTC has already passed: above today's price, not drawn below it.
  assert.ok(targetPlace(usd(47_500), 45_000).at > 50);
  assert.deepEqual(targetPlace(usd(50_000), 50_000), { pct: 0, at: 50 });
  assert.equal(targetPlace(usd(50_010), 50_000).at, 55);
  assert.equal(targetPlace(usd(90_000), 50_000).at, 95);
});

test("the effective price is the ticket's, and also works for a target with cents", () => {
  for (const [isPut, strike, sats, premium] of [
    [true, 47_500, 1_000_000n, 8_250_000n],
    [true, 49_600, 30_000n, 6_943n],
    [false, 49_900, 30_000n, 14_399n],
    [false, 52_000, 1_000_000n, 6_280_001n],
  ]) {
    const mine = effectiveTarget({ isPut, strike: usd(strike), qty: sats, premium });
    const ticket = effectivePrice({ isPut, strike, sats, notional: 0n, premium }, 2);
    assert.ok(Math.abs(Number(mine) / 1e8 - ticket) <= 0.010001, `${mine} ${ticket}`);
    // Never better for the writer than it is.
    const exact = strike + (isPut ? -1 : 1) * (Number(premium) / 1e6 / (Number(sats) / 1e8));
    assert.ok(isPut ? Number(mine) / 1e8 >= exact - 1e-6 : Number(mine) / 1e8 <= exact + 1e-6);
  }
  assert.equal(effectiveTarget({ isPut: false, strike: usd(100.5), qty: 100_000_000n, premium: 1_000_000n }), usd(101.5));
  assert.equal(effectiveTarget({ isPut: true, strike: 1n, qty: 0n, premium: 0n }), null);
});

test("open positions: due ones first, then the nearest date; history: the latest date first", () => {
  const rows = [
    { id: 9n, pos: call },
    { id: 7n, pos: put },
    { id: 8n, pos: put },
    { id: 3n, pos: { ...put, expiry: BigInt(T - 604_800) } },
    { id: 1n, pos: { ...settled(put, 40_000), expiry: 100n } },
    { id: 2n, pos: { ...settled(put, 40_000), expiry: 200n } },
  ];
  assert.deepEqual(openOrder(rows).map((r) => r.id), [3n, 8n, 7n, 9n]);
  assert.deepEqual(historyOrder(rows).map((r) => r.id), [2n, 1n]);
});

test("a list narrows to a side and an expiry day; a day that is gone narrows nothing", () => {
  const day = T - (T % 86_400);
  const next = day + 604_800;
  // The fourth ends later on the first one's day, as a short test position does.
  const rows = [{ id: 1n, pos: put }, { id: 2n, pos: call }, { id: 3n, pos: { ...put, expiry: call.expiry } }, { id: 4n, pos: { ...call, expiry: BigInt(T + 7_200) } }];
  const ids = (side, d) => narrow(rows, side, d).map((r) => r.id);
  assert.deepEqual(daysOf(rows), [day, next]);
  assert.deepEqual(ids("all", null), [1n, 2n, 3n, 4n]);
  assert.deepEqual(ids("put", null), [1n, 3n]);
  assert.deepEqual(ids("call", null), [2n, 4n]);
  assert.deepEqual(ids("all", day), [1n, 4n]);
  assert.deepEqual(ids("put", next), [3n]);
  assert.deepEqual(narrow(rows.slice(0, 1), "call", day), []);
  assert.deepEqual(ids("all", day - 604_800), [1n, 2n, 3n, 4n]);
});

test("a list sorts by what was asked, and rows that tie keep their order", () => {
  const rows = [
    { id: 1n, pos: put },
    { id: 2n, pos: call },
    { id: 3n, pos: { ...put, qty: 2_000_000n, premium: 1n, strike: usd(49_000) } },
    { id: 4n, pos: put },
  ];
  const ids = (by, spot) => sortRows(rows, by, spot).map((r) => r.id);
  assert.deepEqual(ids("date"), [1n, 2n, 3n, 4n]);
  assert.deepEqual(ids("date-last"), [2n, 1n, 3n, 4n]);
  assert.deepEqual(ids("near", 50_000), [3n, 2n, 1n, 4n]);
  assert.deepEqual(ids("near"), [1n, 2n, 3n, 4n]); // no price yet
  assert.deepEqual(ids("amount"), [3n, 1n, 2n, 4n]);
  assert.deepEqual(ids("premium"), [2n, 1n, 4n, 3n]);
  assert.deepEqual(rows.map((r) => r.id), [1n, 2n, 3n, 4n]); // the list itself is left alone
});

test("totals lock only open positions; the premium counts both ways", () => {
  const t = totals([{ id: 1n, pos: put }, { id: 2n, pos: call }, { id: 3n, pos: settled(put, 40_000) }]);
  assert.deepEqual(t, { usdc: 475_000_000n, btc: 1_000_000n, openPremium: 17_930_000n, premium: 26_180_000n });
});

test("a choice applies only while the page shows a control for it", () => {
  const day = T - (T % 86_400);
  const rows = [put, call, put, { ...call, expiry: put.expiry }].map((pos, i) => ({ id: BigInt(i + 1), pos }));
  const pick = { side: "put", day, by: "premium" };
  assert.deepEqual(inForce(rows, pick), pick);
  // One settles and three are left: the controls go, and so does what they hid.
  assert.equal(canFilter(rows.slice(1)), false);
  assert.deepEqual(inForce(rows.slice(1), pick), EVERYTHING);
  // The day's last position left, and with one day there is neither a day nor "latest" to choose.
  assert.deepEqual(inForce(rows, { ...pick, day: day - 604_800 }), { ...pick, day: null });
  const oneDay = [put, put, put, put].map((pos, i) => ({ id: BigInt(i + 1), pos }));
  assert.deepEqual(inForce(oneDay, { side: "call", day, by: "date-last" }), { side: "call", day: null, by: "date" });
});

test("a price is today's until two refreshes in a row have failed", () => {
  assert.equal(priceIsOld(T, T), false);
  assert.equal(priceIsOld(T, T + 90), false);
  assert.equal(priceIsOld(T, T + 91), true);
  assert.equal(priceIsOld(T + 1, T), false); // seen within this second
});

test("the same terms again: side, exact target and amount, no date", () => {
  assert.equal(sameTermsHref(put), "/earn?side=put&strike=47500&qty=0.01&reuse=1");
  assert.equal(sameTermsHref({ isPut: false, strike: usd(49_900.5), qty: 200_030_000n }), "/earn?side=call&strike=49900.5&qty=2.0003&reuse=1");
});

test("a reused target between two dollars is kept as it was, never taken for a listed one", () => {
  const strike = (href) => askedStrike(new URL(href, "https://x.test").searchParams.get("strike"), true);
  assert.equal(strike(sameTermsHref(put)), 47_500);
  for (const v of [49_900.5, 49_900.01, 49_899.99999999, 0.5]) {
    const back = strike(sameTermsHref({ ...put, strike: usd(v) }));
    assert.equal(back, v);
    assert.equal(Number.isInteger(back), false); // every listed target is whole dollars
  }
  // Any other link keeps to whole dollars, and junk asks for nothing.
  assert.equal(askedStrike("49900.5", false), null);
  assert.equal(askedStrike("49900", false), 49_900);
  for (const bad of [null, "", "abc", "0", "-5", "Infinity"]) assert.equal(askedStrike(bad, true), null);
});

test("the page's address reads back as it was written, and junk is not a receipt", () => {
  for (const p of [
    { addr: null, history: false, receipt: null },
    { addr: "0x00000000000000000000000000000000000000aa", history: true, receipt: 2903n },
  ]) {
    assert.deepEqual(readPlace(new URL(placeHref(p), "https://x.test").searchParams), p);
  }
  assert.equal(placeHref({ addr: null, history: false, receipt: null }), "/positions");
  for (const bad of ["-1", "abc", "1.5", "", "9".repeat(16)]) assert.equal(readPlace(new URLSearchParams({ receipt: bad })).receipt, null);
});
