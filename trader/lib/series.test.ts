import { test } from "node:test";
import assert from "node:assert/strict";
import { isLive, linkedSeries, liveExpiries, nearStrikes, pickSeries, tradeStop, NEAR_STRIKES } from "./series.ts";

const E = 1796976000;
const now = E - 86_400;
const strikes = [47000, 48000, 49000, 50000, 51000, 52000, 53000, 58000, 59000, 60000, 61000, 62000];
const list = strikes.flatMap((k) =>
  (["call", "put"] as const).map((t) => ({ instrument_name: `BTC-20261211-${k}-${t === "call" ? "C" : "P"}`, option_type: t, strike: k, expiry: E, cutoff: E - 60, state: "open" })),
);
const q = (index: number, bid: number | null, ask: number | null) => ({ index_price: index, best_bid_price: bid, best_ask_price: ask });

test("the chain shows the strikes nearest the index", () => {
  assert.equal(NEAR_STRIKES, 7);
  assert.deepEqual([...nearStrikes(strikes, 49600)].sort((a, b) => a - b), [47000, 48000, 49000, 50000, 51000, 52000, 53000]);
  // After a move the window follows the index.
  assert.deepEqual([...nearStrikes(strikes, 60200)].sort((a, b) => a - b), [52000, 53000, 58000, 59000, 60000, 61000, 62000]);
});

test("equally far strikes: the lower one is shown first", () => {
  assert.deepEqual([...nearStrikes([1000, 2000, 3000, 4000], 2500, [], 1)], [2000]);
});

test("strikes the user acts on stay shown, others of the list only", () => {
  const s = nearStrikes(strikes, 49600, [60000, 99000]);
  assert.ok(s.has(60000));
  assert.ok(!s.has(99000));
  assert.equal(s.size, NEAR_STRIKES + 1);
});

test("without an index every strike is shown", () => {
  assert.equal(nearStrikes(strikes, null).size, strikes.length);
});

test("the first pick is two-sided and near the index, not a two-sided strike listed before a move", () => {
  const quotes: Record<string, ReturnType<typeof q>> = {};
  for (const s of list) quotes[s.instrument_name] = q(49600, 10, null);
  quotes["BTC-20261211-62000-P"] = q(49600, 11500, 13000);
  quotes["BTC-20261211-51000-C"] = q(49600, 615, 693);
  assert.deepEqual(pickSeries(list, quotes, E, now), { name: "BTC-20261211-51000-C", twoSided: true });
});

test("nothing two-sided near the index: the closest strike stands in, not a far two-sided one", () => {
  const quotes: Record<string, ReturnType<typeof q>> = {};
  for (const s of list) quotes[s.instrument_name] = q(49600, 10, null);
  quotes["BTC-20261211-62000-P"] = q(49600, 11500, 13000);
  assert.deepEqual(pickSeries(list, quotes, E, now), { name: "BTC-20261211-50000-C", twoSided: false });
});

test("the window counts strikes whose ticker has not arrived yet", () => {
  // Only a far series has a ticker: it stands in, but is not taken as two-sided.
  const quotes = { "BTC-20261211-62000-P": q(49600, 11500, 13000) };
  assert.deepEqual(pickSeries(list, quotes, E, now), { name: "BTC-20261211-62000-P", twoSided: false });
});

test("a shared link opens its contract only while it trades", () => {
  assert.equal(linkedSeries(list, "BTC-20261211-60000-P", now)?.strike, 60000);
  assert.equal(linkedSeries(list, "BTC-20261211-60000-P", E), null); // past its cut-off
  assert.equal(linkedSeries(list, "BTC-20261211-99000-C", now), null);
  assert.equal(linkedSeries(list, null, now), null);
  assert.equal(linkedSeries(list.map((s) => ({ ...s, state: "finalized" })), "BTC-20261211-60000-P", now), null);
});

test("a series stops trading 65 s before expiry, when the matcher stops taking orders, not at its cut-off", () => {
  const s = list[0];
  assert.equal(tradeStop(s), E - 65);
  assert.equal(isLive(s, E - 66), true);
  assert.equal(isLive(s, E - 65), false);
  assert.deepEqual(liveExpiries(list, E - 63), []);
});
