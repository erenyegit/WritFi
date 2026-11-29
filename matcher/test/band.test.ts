import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bandFor } from "../shared/pricing.ts";
import { Stack, later, sleep } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;

before(async () => {
  s = await Stack.start("band");
  ser = await s.list(later(3 * 3600), 60_000, true);
});
after(async () => s?.stop());

test("S12 acceptance: floor and cap, tick rounding, equality at the edge, favourable side free", async () => {
  const u = await s.trader(50_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const tk = await s.rpc("public/get_ticker", { instrument_name: ser.name });
  assert.deepEqual(tk.band, { floor: 50, cap: 200 });
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 201 })).reason, "price_band");
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 200 })).status, "open");
  assert.equal((await s.order(u, ser, { isBuy: false, lots: 1, price: 49 })).reason, "price_band");
  assert.equal((await s.order(u, ser, { isBuy: false, lots: 1, price: 250 })).status, "open"); // favourable
  await s.rpc("private/cancel_all", {}, u.token);
  // Tick rounding: mark 100.5 -> floor ceil(50.25) = 51, cap floor(min(201, 400.5)) = 201.
  assert.deepEqual(bandFor(100.5, 60_000), { floor: 51, cap: 201 });
  await s.feed([{ name: ser.name, mark: 100.5 }]);
  assert.equal((await s.order(u, ser, { isBuy: false, lots: 1, price: 50 })).reason, "price_band");
  assert.equal((await s.order(u, ser, { isBuy: false, lots: 1, price: 51 })).status, "open");
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 202 })).reason, "price_band");
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 30 })).status, "open"); // favourable
  await s.rpc("private/cancel_all", {}, u.token);
});

test("S13 match time: a resting session order outside the moved band is cancelled, not filled", async () => {
  const mk = await s.trader(50_000n);
  const tk = await s.trader(50_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const bid = await s.order(mk, ser, { isBuy: true, lots: 1, price: 180 });
  const ask = await s.order(mk, ser, { isBuy: false, lots: 1, price: 60 });
  // Mark falls to 80: cap 160 < 180. A seller hits the bid.
  await s.feed([{ name: ser.name, mark: 80 }]);
  await s.rpc("private/cancel", { nonce: ask.nonce.toString() }, mk.token);
  const hit = await s.order(tk, ser, { isBuy: false, lots: 1, price: 150, tif: "ioc" });
  assert.equal(hit.fills.length, 0);
  const b = await s.orderStatus(mk, bid.nonce);
  assert.equal(b.order_status, "cancelled");
  assert.equal(b.cancel_reason, "price_band");
  // Mark rises to 140: floor 70 > 60. A buyer lifts a resting session ask at 60.
  await s.feed([{ name: ser.name, mark: 100 }]);
  const ask2 = await s.order(mk, ser, { isBuy: false, lots: 1, price: 60 });
  await s.feed([{ name: ser.name, mark: 140 }]);
  const lift = await s.order(tk, ser, { isBuy: true, lots: 1, price: 70, tif: "ioc" });
  assert.equal(lift.fills.length, 0);
  assert.equal((await s.orderStatus(mk, ask2.nonce)).cancel_reason, "price_band");
});

test("S14 stolen key: 10x and 1/10 of mark are refused at mark 100 and 10; one tick past the edge too", async () => {
  const v = await s.trader(50_000n);
  assert.deepEqual(bandFor(100, 60_000), { floor: 50, cap: 200 });
  assert.deepEqual(bandFor(10, 60_000), { floor: 5, cap: 20 });
  await s.feed([{ name: ser.name, mark: 100 }]);
  assert.equal((await s.order(v, ser, { isBuy: true, lots: 1, price: 1_000 })).reason, "price_band");
  assert.equal((await s.order(v, ser, { isBuy: false, lots: 1, price: 10 })).reason, "price_band");
  await s.feed([{ name: ser.name, mark: 10 }]);
  assert.equal((await s.order(v, ser, { isBuy: true, lots: 1, price: 100 })).reason, "price_band");
  assert.equal((await s.order(v, ser, { isBuy: false, lots: 1, price: 1 })).reason, "price_band");
  assert.equal((await s.order(v, ser, { isBuy: true, lots: 1, price: 21 })).reason, "price_band");
  assert.equal((await s.order(v, ser, { isBuy: false, lots: 1, price: 4 })).reason, "price_band");
  // A mark below one tick leaves no session buy at all.
  assert.deepEqual(bandFor(0.4, 60_000), { floor: 1, cap: 0 });
  await s.feed([{ name: ser.name, mark: 0.4 }]);
  assert.equal((await s.order(v, ser, { isBuy: true, lots: 1, price: 1 })).reason, "price_band");
  await s.rpc("private/cancel_all", {}, v.token);
});

test("S15 stale mark stops session orders at acceptance and at fill; main-key manual exit works against a main-key counter order", async () => {
  const u = await s.trader(50_000n);
  const w = await s.trader(50_000n);
  const mm = await s.trader(50_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
  await s.order(u, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
  await s.settled();
  assert.equal(await s.position(u, ser.id), 1n);

  const sessionBid = await s.order(w, ser, { isBuy: true, lots: 1, price: 90 });
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 11 });
  const tk = await s.rpc("public/get_ticker", { instrument_name: ser.name });
  assert.equal(tk.mark_status, "index_stale");
  assert.equal((await s.order(u, ser, { isBuy: false, lots: 1, price: 90, tif: "ioc", reduceOnly: true })).reason, "mark_unavailable");
  // Only a session counter order: a main-key exit finds nothing executable.
  const none = await s.order(u, ser, { isBuy: false, lots: 1, price: 80, tif: "ioc", reduceOnly: true, main: true });
  assert.equal(none.fills.length, 0);
  assert.equal((await s.orderStatus(w, sessionBid.nonce)).order_status, "open"); // not filled, not cancelled
  // A main-key counter order is executable.
  await s.order(mm, ser, { isBuy: true, lots: 1, price: 85, main: true });
  const exit = await s.order(u, ser, { isBuy: false, lots: 1, price: 80, tif: "ioc", reduceOnly: true, main: true });
  assert.equal(exit.fills.length, 1);
  assert.equal(exit.fills[0].legs[0].price, 85);
  await s.settled();
  assert.equal(await s.position(u, ser.id), 0n);
  await s.rpc("private/cancel_all", {}, w.token);
});

test("S19 freshness: index 11 s and IV 6 min are stale, IV 4 min is fine, a model IV is never valid", async () => {
  const u = await s.trader(50_000n);
  const st = async () => (await s.rpc("public/get_ticker", { instrument_name: ser.name })).mark_status;
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 11 });
  assert.equal(await st(), "index_stale");
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { ivAge: 360 });
  assert.equal(await st(), "iv_stale");
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 100 })).reason, "mark_unavailable");
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { ivAge: 240 });
  assert.equal(await st(), "ok");
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { ivSource: "model" });
  assert.equal(await st(), "iv_model");
  assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 100 })).reason, "mark_unavailable");
  // Status follows the inputs' source time, not when the mark was recomputed.
  await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 9 });
  assert.equal(await st(), "ok");
  await sleep(2_500);
  assert.equal(await st(), "index_stale");
});

test("S20 band-blocked Close: manual exit fills at the user's own limit; out-of-band session counter is skipped", async () => {
  const u = await s.trader(50_000n);
  const w = await s.trader(50_000n);
  const m = await s.trader(50_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
  await s.order(u, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
  await s.settled();
  // Best bid 40 is below the floor 50: a normal Close at the floor does not fill.
  const low = await s.order(m, ser, { isBuy: true, lots: 3, price: 40 });
  const close = await s.order(u, ser, { isBuy: false, lots: 1, price: 50, tif: "ioc", reduceOnly: true });
  assert.equal(close.fills.length, 0);
  // A session bid at 250 is above the cap 200: it must not fill even though it is the best bid.
  const high = await s.order(m, ser, { isBuy: true, lots: 1, price: 300, main: true });
  await s.rpc("private/cancel", { nonce: high.nonce.toString() }, m.token);
  const outBand = await s.order(w, ser, { isBuy: true, lots: 1, price: 150 });
  await s.feed([{ name: ser.name, mark: 60 }]); // cap 120 < 150
  // Manual exit: main key, reduce-only IOC for 3 lots against a 1-lot position, worst price 40.
  const exit = await s.order(u, ser, { isBuy: false, lots: 3, price: 40, tif: "ioc", reduceOnly: true, main: true });
  assert.equal(exit.fills.length, 1);
  assert.deepEqual(exit.fills[0].legs.map((l: any) => [l.lots, l.price]), [[1, 40]]);
  assert.equal((await s.orderStatus(w, outBand.nonce)).cancel_reason, "price_band");
  await s.settled();
  assert.equal(await s.position(u, ser.id), 0n);
  assert.equal((await s.orderStatus(m, low.nonce)).filled_lots, 1);
  // Nothing to close any more: no executable exit.
  const again = await s.order(u, ser, { isBuy: false, lots: 1, price: 40, tif: "ioc", reduceOnly: true, main: true });
  assert.equal(again.reason, "nothing_to_close");
});
