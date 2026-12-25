// node --test trader/lib/ticket.test.ts   (from the repository root)
import assert from "node:assert/strict";
import { test } from "node:test";

import { freeLots, restingEnd, restingText, ticketEffect } from "./ticket.ts";

// Loaded by its path, out of the type checker's sight: the trader's image holds
// only matcher/shared, and its build checks this file too.
const { Engine } = await import(new URL("../../matcher/src/engine.ts", import.meta.url).href);

const N = "BTC-20261211-59000-C";
const order = (over: any = {}) => ({ order_id: "o1", instrument_name: N, direction: "sell", amount_lots: 5, filled_lots: 0, pending_lots: 0, ...over });
const trade = (over: any = {}) => ({ order_id: "o1", instrument_name: N, direction: "sell", lots: 2, status: "matched", ...over });
const sell = (lots: number, free: number, over: any = {}) => ticketEffect({ side: "sell", lots, price: 500, free, reduceOnly: false, collPerLot: 1180, ...over });

test("a long already used by a resting sell covers nothing: a second sell locks full collateral", () => {
  const free = freeLots(5, N, "sell", [order()], []);
  assert.equal(free, 0);
  assert.equal(sell(5, free).lock, 5900);
  assert.equal(sell(5, free).opens, 5);
});

test("only the lots still in use count: filled ones left the position, other contracts and buys do not matter", () => {
  assert.equal(freeLots(5, N, "sell", [order({ amount_lots: 5, filled_lots: 3 })], []), 3);
  assert.equal(freeLots(5, N, "sell", [order({ instrument_name: "BTC-20261211-60000-C" }), order({ direction: "buy" })], []), 5);
});

test("a matched sell uses its lots until the chain confirms it, also when its order is no longer open", () => {
  assert.equal(freeLots(5, N, "sell", [], [trade()]), 3);
  assert.equal(freeLots(5, N, "sell", [], [trade({ status: "confirmed" }), trade({ status: "reverted" })]), 5);
  // The same order in both lists is counted once; read at different moments, the larger number counts.
  assert.equal(freeLots(5, N, "sell", [order({ amount_lots: 3, pending_lots: 2 })], [trade()]), 2);
  assert.equal(freeLots(5, N, "sell", [order({ amount_lots: 3, pending_lots: 1 })], [trade()]), 1);
});

test("a short: resting buys hold cash and use none of it, matched ones do", () => {
  assert.equal(freeLots(-4, N, "buy", [order({ direction: "buy", amount_lots: 3 })], []), 4);
  assert.equal(freeLots(-4, N, "buy", [], [trade({ direction: "buy" })]), 2);
  assert.equal(freeLots(-4, N, "sell", [], []), 0);
});

test("a reduce-only order stops at the lots it can close and never opens a position", () => {
  const e = sell(5, 2, { reduceOnly: true });
  assert.deepEqual([e.acts, e.closes, e.opens, e.lock], [2, 2, 0, 0]);
  assert.equal(sell(5, 0, { reduceOnly: true }).acts, 0);
  const plain = sell(5, 2);
  assert.deepEqual([plain.acts, plain.closes, plain.opens, plain.lock], [5, 2, 3, 3540]);
});

test("what an order takes from the balance: collateral for a sell, premium for a buy", () => {
  assert.equal(sell(5, 2).needs, 3540);
  assert.equal(ticketEffect({ side: "buy", lots: 3, price: 587, free: 0, reduceOnly: false, collPerLot: 1180 }).needs, 17.61);
  // A reduce-only buy is paid from the collateral it releases.
  assert.equal(ticketEffect({ side: "buy", lots: 3, price: 587, free: 3, reduceOnly: true, collPerLot: 1180 }).needs, 0);
  // Never rounded down.
  assert.equal(sell(1, 0, { collPerLot: 610.001 }).lock, 610.01);
});

/** The matcher's own reserve rule, over an account made of these rows. */
function reserve(position: number, rows: { isBuy: boolean; lots: number; pending: number; open: boolean }[], extra: any, coll: bigint) {
  const account = "0xabc";
  const orders = new Map<string, any>();
  const fills = new Map<string, any>();
  rows.forEach((r, i) => {
    const id = `o${i}`;
    orders.set(id, { id, seq: i, seriesId: 1, filled: 0n, pending: BigInt(r.pending), order: { account, isBuy: r.isBuy, reduceOnly: false, lots: BigInt(r.lots), limitPrice: 500n } });
    if (r.pending) {
      orders.set(`m${i}`, { id: `m${i}`, seriesId: 1, order: { account: "0xdef", isBuy: !r.isBuy, reduceOnly: false } });
      fills.set(`f${i}`, { takerId: id, legs: [{ makerId: `m${i}`, lots: BigInt(r.pending), price: 500n }] });
    }
  });
  const self = {
    accounts: new Map([[account, { positions: new Map([[1, BigInt(position)]]) }]]),
    pendingFills: fills,
    orders,
    series: new Map([[1, { collateralPerLot: coll }]]),
    seriesIds: () => [1],
    openOrdersOf: () => rows.flatMap((r, i) => (r.open ? [orders.get(`o${i}`)] : [])),
    remaining: (r: any) => r.order.lots - r.filled - r.pending,
  };
  return Engine.prototype.reserveOf.call(self, account, extra) as { cash: bigint; lots: { order: string; cash: bigint }[] };
}

test("the collateral shown is what the matcher reserves for the order", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let covered = 0;
  for (let i = 0; i < 3_000; i++) {
    const position = rnd(21) - 6;
    const rows = Array.from({ length: rnd(4) }, () => {
      const lots = 1 + rnd(6);
      const pending = rnd(2) ? rnd(lots + 1) : 0;
      return { isBuy: rnd(4) === 0, lots, pending, open: rnd(3) > 0 };
    });
    const lots = 1 + rnd(8);
    const reduceOnly = rnd(4) === 0;
    const got = reserve(position, rows, { isBuy: false, reduceOnly, lots: BigInt(lots), limitPrice: 500n, seriesId: 1n }, 1_180_000_000n).lots.find((l) => l.order === "candidate")!;
    const side = (r: { isBuy: boolean }) => (r.isBuy ? "buy" : "sell");
    const free = freeLots(
      position,
      N,
      "sell",
      rows.flatMap((r, k) => (r.open ? [order({ order_id: `o${k}`, direction: side(r), amount_lots: r.lots, pending_lots: r.pending })] : [])),
      rows.flatMap((r, k) => (r.pending ? [trade({ order_id: `o${k}`, direction: side(r), lots: r.pending })] : [])),
    );
    assert.equal(ticketEffect({ side: "sell", lots, price: 500, free, reduceOnly, collPerLot: 1180 }).lock * 1e6, Number(got.cash), JSON.stringify({ position, rows, lots, reduceOnly }));
    if (position > 0 && rows.some((r) => !r.isBuy)) covered++;
  }
  assert.ok(covered > 500, `${covered} cases had a long with own sells against it`);
});

test("a resting order ends with the first of 24 h, the session and the trading stop, and the text names it", () => {
  const now = 1_796_900_000;
  const stop = now + 200_000;
  assert.deepEqual(restingEnd(now, stop, now + 3_600), { at: now + 3_600, why: "session" });
  assert.deepEqual(restingEnd(now, now + 600, now + 3_600), { at: now + 600, why: "stop" });
  assert.deepEqual(restingEnd(now, stop, null), { at: now + 86_400, why: "day" });
  assert.equal(restingText(restingEnd(now, stop, null)), "for at most 24 h");
  assert.equal(restingText({ at: 1_796_975_935, why: "stop" }), "until Dec 11, 07:58:55 UTC at the latest, when trading stops");
  assert.match(restingText({ at: 1_796_975_935, why: "session" }), /when your session ends$/);
});
