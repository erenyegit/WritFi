// node --test trader/lib/market.test.ts   (from the repository root)
import assert from "node:assert/strict";
import { test } from "node:test";

import { BookOrder, indexFresh, markText, mergeTickers, mergeTrades, quoteFresh, shownTrades } from "./market.ts";

const T = 1_796_900_000_000;
const ticker = (over: any = {}) => ({ instrument_name: "A", timestamp: T, index_time: T / 1000 - 1, index_price: 60_000, mark_status: "ok", ...over });
const held = (over: any = {}) => ({ ...ticker(over), round: 1, received: T, ...over });

test("a slow answer to an earlier round of ticker reads does not replace a later one", () => {
  const second = mergeTickers({}, [held({ round: 2, index_price: 61_000 })]);
  const late = mergeTickers(second, [held({ round: 1, index_price: 60_000, received: T + 100 })]);
  assert.equal(late.A.index_price, 61_000);
  assert.equal(mergeTickers(late, [held({ round: 3, index_price: 62_000 })]).A.index_price, 62_000);
});

test("a failed read keeps the held ticker with its own arrival time", () => {
  assert.equal(mergeTickers({ A: held() }, [null]).A.received, T);
});

test("a ticker nobody refreshed for more than 10 s is not current", () => {
  assert.equal(quoteFresh(held(), T + 10_000), true);
  assert.equal(quoteFresh(held(), T + 10_001), false);
  assert.equal(indexFresh(held(), T + 10_001), false);
  assert.equal(quoteFresh(undefined, T), false);
});

test("the index is judged by its own time, not only by the ticker's arrival", () => {
  assert.equal(indexFresh(held(), T), true);
  assert.equal(indexFresh(held({ index_time: T / 1000 - 11, mark_status: "iv_stale" }), T), false);
  assert.equal(indexFresh(held({ mark_status: "index_stale" }), T), false);
  // 6 s old when answered, 5 s ago.
  assert.equal(indexFresh(held({ index_time: T / 1000 - 6 }), T + 5_000), false);
});

test("a wrong clock in the browser does not make a live index look old", () => {
  const skew = 3_600_000;
  assert.equal(indexFresh(held({ received: T + skew }), T + skew), true);
});

test("a matcher that does not send the times is judged by its mark status", () => {
  assert.equal(indexFresh(held({ timestamp: undefined, index_time: undefined }), T), true);
  assert.equal(indexFresh(held({ timestamp: undefined, index_time: undefined, mark_status: "index_stale" }), T), false);
  assert.equal(markText("index_stale"), "BTC index not updated");
});

test("a book read over HTTP is not shown once the socket has pushed one", () => {
  const o = new BookOrder();
  const usable = o.read();
  o.pushed();
  assert.equal(usable(), false);
  // Also without any push: an older read does not replace a newer one.
  const p = new BookOrder();
  const a = p.read();
  const b = p.read();
  assert.equal(b(), true);
  assert.equal(a(), false);
});

test("without a push since it was asked for, a read is shown", () => {
  const o = new BookOrder();
  o.pushed();
  assert.equal(o.read()(), true);
});

const fill = (id: string, status: string, at: number, lots = 3) => ({ fill_id: id, status, timestamp: at, legs: [{ lots, price: 500 }] });

test("a fill pushed when matched and again when confirmed is one trade", () => {
  let t = mergeTrades([], [fill("f1", "matched", 1)]);
  t = mergeTrades(t, [fill("f1", "confirmed", 1, 2)]);
  assert.deepEqual(t.map((x) => [x.fill_id, x.status, x.legs[0].lots]), [["f1", "confirmed", 2]]);
  // A late copy from before the confirmation does not bring the planned lots back.
  assert.equal(mergeTrades(t, [fill("f1", "matched", 1)])[0].legs[0].lots, 2);
});

test("history read after a reconnect adds what was missed and keeps what the socket brought", () => {
  const shown = [fill("f4", "matched", 4), fill("f1", "confirmed", 1)];
  const history = [fill("f3", "confirmed", 3), fill("f2", "confirmed", 2), fill("f1", "confirmed", 1)];
  assert.deepEqual(mergeTrades(shown, history).map((t) => t.fill_id), ["f4", "f3", "f2", "f1"]);
});

test("a reverted fill and a leg that ended with no lots are not trades", () => {
  const t = mergeTrades([fill("f1", "matched", 1), fill("f2", "matched", 2)], [fill("f1", "reverted", 1), fill("f2", "confirmed", 2, 0), fill("f3", "confirmed", 3)]);
  assert.deepEqual(shownTrades(t).map((x) => x.fill_id), ["f3"]);
});
