import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { clearingAbi } from "../shared/abi.ts";
import { Stack, later, sleep, type Actor } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;

before(async () => {
  s = await Stack.start("book");
  ser = await s.list(later(3 * 3600), 60_000, true);
  await s.feed([{ name: ser.name, mark: 100 }]);
});
after(async () => s?.stop());

const lotsOf = (book: any, side: "bids" | "asks") => book[side].map((l: any) => [l.price, l.lots, l.cumulative]);

test("S1 price-time priority, cumulative depth, partial fill, remainder rests", async () => {
  const m1 = await s.trader(10_000n);
  const m2 = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const a = await s.order(m1, ser, { isBuy: false, lots: 2, price: 101 });
  const b = await s.order(m2, ser, { isBuy: false, lots: 3, price: 101 });
  await s.order(m1, ser, { isBuy: false, lots: 4, price: 103 });
  assert.deepEqual(lotsOf(await s.book(ser.name), "asks"), [[101, 5, 5], [103, 4, 9]]);
  // Taker buys 6 at <= 102: m1 (earlier at 101) fills 2, then m2 fills 3; 103 does not cross.
  const r = await s.order(t, ser, { isBuy: true, lots: 6, price: 102 });
  assert.equal(r.fills.length, 1);
  assert.deepEqual(r.fills[0].legs.map((l: any) => [l.maker.toLowerCase(), l.lots, l.price]), [
    [m1.address.toLowerCase(), 2, 101],
    [m2.address.toLowerCase(), 3, 101],
  ]);
  await s.settled();
  // The taker's unfilled lot rests as a bid at its limit.
  const book = await s.book(ser.name);
  assert.deepEqual(lotsOf(book, "asks"), [[103, 4, 4]]);
  assert.deepEqual(lotsOf(book, "bids"), [[102, 1, 1]]);
  assert.equal(await s.position(t, ser.id), 5n);
  assert.equal((await s.orderStatus(m1, a.nonce)).order_status, "filled");
  assert.equal((await s.orderStatus(m2, b.nonce)).order_status, "filled");
  await s.rpc("private/cancel_all", {}, t.token);
  await s.rpc("private/cancel_all", {}, m1.token);
  await s.rpc("private/cancel_all", {}, m2.token);
});

test("S2 cancel before the match prevents the fill; after it, only the remainder is cancelled", async () => {
  const m = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const o = await s.order(m, ser, { isBuy: false, lots: 3, price: 99 });
  const c = await s.rpc("private/cancel", { nonce: o.nonce.toString() }, m.token);
  assert.equal(c.ok, true);
  const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 99, tif: "ioc" });
  assert.equal(r.fills.length, 0);
  assert.equal(r.order.order_status, "cancelled");
  assert.equal(r.order.cancel_reason, "ioc_remainder");

  const o2 = await s.order(m, ser, { isBuy: false, lots: 3, price: 99 });
  await s.order(t, ser, { isBuy: true, lots: 1, price: 99, tif: "ioc" });
  const c2 = await s.rpc("private/cancel", { nonce: o2.nonce.toString() }, m.token);
  assert.equal(c2.remaining_cancelled, "2");
  await s.settled();
  const st = await s.orderStatus(m, o2.nonce);
  assert.equal(st.order_status, "cancelled");
  assert.equal(st.filled_lots, 1);
});

test("S5 the same nonce or client_order_id twice is refused", async () => {
  const m = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const o = await s.order(m, ser, { isBuy: false, lots: 1, price: 150 });
  assert.equal(o.status, "open");
  const again = await s.order(m, ser, { isBuy: false, lots: 2, price: 151, nonce: o.nonce });
  assert.equal(again.status, "rejected");
  assert.equal(again.reason, "duplicate_nonce");
  await s.rpc("private/cancel_all", {}, m.token);
});

test("S6 self-match cancels the incoming remainder", async () => {
  const m = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  await s.order(m, ser, { isBuy: false, lots: 2, price: 120 });
  const r = await s.order(m, ser, { isBuy: true, lots: 2, price: 120 });
  assert.equal(r.fills.length, 0);
  assert.equal(r.order.order_status, "cancelled");
  assert.equal(r.order.cancel_reason, "self_match");
  await s.rpc("private/cancel_all", {}, m.token);
});

test("S7 buying power: oversized orders are refused; a withdrawal cancels uncovered orders", async () => {
  const m = await s.trader(1_300n); // one short lot needs 1,200
  await s.feed([{ name: ser.name, mark: 100 }]);
  const two = await s.order(m, ser, { isBuy: false, lots: 2, price: 180 });
  assert.equal(two.status, "rejected");
  assert.equal(two.reason, "insufficient_balance");
  const one = await s.order(m, ser, { isBuy: false, lots: 1, price: 180 });
  assert.equal(one.status, "open");
  const bal = await s.balance(m);
  assert.equal(bal.reserve, "1200.000000");
  assert.equal(bal.free, "100.000000");
  // The main wallet withdraws on-chain; the matcher sees Withdrawn and cancels.
  await s.mined(await s.write(m, s.clearing, clearingAbi, "withdraw", [1_000n * 1_000_000n]));
  for (let i = 0; i < 40; i++) {
    if ((await s.orderStatus(m, one.nonce)).order_status !== "open") break;
    await sleep(150);
  }
  const st = await s.orderStatus(m, one.nonce);
  assert.equal(st.order_status, "cancelled");
  assert.equal(st.cancel_reason, "insufficient_balance");
});

test("S16 a terminal order never reopens; a seen nonce stays refused", async () => {
  const m: Actor = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const o = await s.order(m, ser, { isBuy: false, lots: 1, price: 110 });
  await s.order(t, ser, { isBuy: true, lots: 1, price: 110, tif: "ioc" });
  await s.settled();
  assert.equal((await s.orderStatus(m, o.nonce)).order_status, "filled");
  const c = await s.rpc("private/cancel", { nonce: o.nonce.toString() }, m.token);
  assert.equal(c.ok, false);
  const again = await s.order(m, ser, { isBuy: false, lots: 1, price: 110, nonce: o.nonce });
  assert.equal(again.reason, "duplicate_nonce");
  await s.kill9AndRestart();
  assert.equal((await s.orderStatus(m, o.nonce)).order_status, "filled");
  const after = await s.order(m, ser, { isBuy: false, lots: 1, price: 110, nonce: o.nonce });
  assert.equal(after.reason, "duplicate_nonce");
});

test("S8 orderbook channel: publish_id rises by one per change; after a gap a fresh snapshot equals the book", async () => {
  const m = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const ws = new WebSocket(s.matcherUrl.replace("http", "ws") + "/ws");
  const msgs: any[] = [];
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method === "subscription" && msg.params.channel === `orderbook.${ser.name}`) msgs.push(msg.params.data);
  });
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: [`orderbook.${ser.name}`] } }));
  await sleep(300);
  for (let i = 0; i < 4; i++) await s.order(m, ser, { isBuy: false, lots: 1, price: 140 + i });
  await sleep(500);
  ws.close();
  const ids = msgs.slice(1).map((x) => x.publish_id); // the first is the initial snapshot
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, "publish_id is contiguous");
  // A client that missed messages (keeps only the first) detects the gap and re-reads the book.
  const kept = [msgs[0], msgs[msgs.length - 1]];
  assert.ok(kept[1].publish_id > kept[0].publish_id + 1, "a gap is visible");
  const fresh = await s.book(ser.name);
  assert.deepEqual(fresh.asks, msgs[msgs.length - 1].asks, "the latest snapshot equals the book");
  assert.deepEqual(fresh.bids, msgs[msgs.length - 1].bids);
  await s.rpc("private/cancel_all", {}, m.token);
});

test("S25 book levels report the team maker's lots, and its trades name it as the counterparty", async () => {
  // The local deployment's maker key is the team maker (TEAM_MAKER_ADDRESS unset, local chain).
  const team = await s.withSession(await (async () => {
    const a = s.actor(2);
    await s.fund(a, 10_000n);
    return a;
  })());
  const other = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  await s.order(team, ser, { isBuy: false, lots: 2, price: 105 });
  await s.order(other, ser, { isBuy: false, lots: 3, price: 105 });
  await s.order(other, ser, { isBuy: false, lots: 1, price: 107 });
  await s.order(team, ser, { isBuy: true, lots: 1, price: 95 });
  const book = await s.book(ser.name);
  assert.deepEqual(
    book.asks.map((l: any) => [l.price, l.lots, l.team_lots]),
    [[105, 5, 2], [107, 1, 0]],
  );
  assert.deepEqual(book.bids.map((l: any) => [l.price, l.lots, l.team_lots]), [[95, 1, 1]]);

  // The taker lifts the team maker's 2 lots first (time priority), then 1 of the other's.
  const r = await s.order(t, ser, { isBuy: true, lots: 3, price: 105, tif: "ioc" });
  assert.equal(r.fills.length, 1);
  await s.settled();
  const mine = ((await s.rpc("private/get_trades", {}, t.token)) as any[]).filter((x) => x.instrument_name === ser.name);
  assert.deepEqual(
    mine.map((x) => [x.lots, x.counterparty_team_maker]).sort(),
    [[1, false], [2, true]],
  );
  // On the team maker's own row the counterparty is the taker, not the team maker.
  const teamRows = ((await s.rpc("private/get_trades", {}, team.token)) as any[]).filter((x) => x.instrument_name === ser.name);
  assert.equal(teamRows.length, 1);
  assert.equal(teamRows[0].counterparty_team_maker, false);
  assert.deepEqual((await s.book(ser.name)).asks.map((l: any) => [l.price, l.lots, l.team_lots]), [[105, 2, 0], [107, 1, 0]]);
  // The public trade history flags the leg with the team maker and not the other one.
  const hist = (await s.rpc("public/get_trade_history", { instrument_name: ser.name })) as any[];
  const legs = hist.flatMap((f: any) => f.legs ?? []).filter((l: any) => l.price === 105);
  assert.deepEqual(legs.map((l: any) => [l.lots, l.team_maker]).sort(), [[1, false], [2, true]]);
  // An exit quote against the team maker's bid carries the same per-level count.
  const q = await s.rpc("private/get_exit_quote", { instrument_name: ser.name, direction: "sell" }, t.token);
  assert.deepEqual(q.levels.map((l: any) => [l.price, l.lots, l.team_lots]), [[95, 1, 1]]);
  for (const a of [team, other, t]) await s.rpc("private/cancel_all", {}, a.token);
});
