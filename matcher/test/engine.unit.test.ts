/**
 * Log replay rules with no chain: what a confirmed fill credits, and that an
 * IOC never stays open once nothing of it is pending (R5).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { TIF, orderToJson, type Address, type Order } from "../shared/orders.ts";
import { Engine } from "../src/engine.ts";

const A = "0x00000000000000000000000000000000000000aa" as Address;
const B = "0x00000000000000000000000000000000000000bb" as Address;
const order = (account: Address, nonce: number, isBuy: boolean, lots: number, tif: number, reduceOnly = false): Order => ({
  account,
  signer: account,
  seriesId: 0n,
  isBuy,
  lots: BigInt(lots),
  limitPrice: 100n,
  tif,
  reduceOnly,
  nonce: BigInt(nonce),
  epoch: 0n,
  expiry: 9_999_999_999n,
});

function engine() {
  const e = new Engine({} as any, {} as any, { now: () => 1_800_000_000 } as any, "0x0000000000000000000000000000000000000001");
  let seq = 0;
  const put = (kind: string, d: any) => e.apply(kind, d, ++seq, Date.now());
  return { e, put };
}

test("R5 a clipped reduce-only fill credits only what traded; the rest returns to the maker and the IOC is finished", () => {
  const { e, put } = engine();
  put("order_accepted", { order: orderToJson(order(B, 1, false, 3, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(A, 2, true, 2, TIF.IOC, true)), sig: "0x", instrument: "X" });
  put("fill_matched", { id: "fill-1", takerId: `${A}:2`, seriesId: 0, legs: [{ makerId: `${B}:1`, lots: "2", price: "100" }] });
  const maker = e.orders.get(`${B}:1`)!;
  const taker = e.orders.get(`${A}:2`)!;
  assert.equal(e.remaining(maker), 1n);
  put("fill_confirmed", { id: "fill-1", txHash: "0x1", actual: [{ makerId: `${B}:1`, lots: "1" }] });
  assert.equal(maker.filled, 1n);
  assert.equal(maker.pending, 0n);
  assert.equal(e.remaining(maker), 2n, "the unfilled planned lot is back on the book");
  assert.equal(taker.filled, 1n);
  assert.equal(taker.status, "cancelled");
  assert.equal(taker.reason, "ioc_remainder");
  const v = e.fillView(e.fills.get("fill-1")!);
  assert.deepEqual(v.legs.map((l) => [l.lots, l.planned_lots]), [[1, 2]]);
});

test("R5 an IOC is cancelled by the fill_reverted entry itself (no separate write to lose)", () => {
  const { e, put } = engine();
  put("order_accepted", { order: orderToJson(order(B, 1, false, 1, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(A, 2, true, 1, TIF.IOC)), sig: "0x", instrument: "X" });
  put("fill_matched", { id: "fill-1", takerId: `${A}:2`, seriesId: 0, legs: [{ makerId: `${B}:1`, lots: "1", price: "100" }] });
  put("fill_reverted", { id: "fill-1", reason: "dropped" });
  assert.equal(e.orders.get(`${A}:2`)!.status, "cancelled");
  assert.equal(e.orders.get(`${A}:2`)!.reason, "ioc_remainder");
  assert.equal(e.orders.get(`${B}:1`)!.status, "open");
  assert.equal(e.remaining(e.orders.get(`${B}:1`)!), 1n);
});

test("R5 an amended fill leaves an IOC open only while its kept leg is pending", () => {
  const { e, put } = engine();
  put("order_accepted", { order: orderToJson(order(B, 1, false, 1, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(B, 3, false, 1, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(A, 2, true, 2, TIF.IOC)), sig: "0x", instrument: "X" });
  put("fill_matched", {
    id: "fill-1",
    takerId: `${A}:2`,
    seriesId: 0,
    legs: [
      { makerId: `${B}:1`, lots: "1", price: "100" },
      { makerId: `${B}:3`, lots: "1", price: "100" },
    ],
  });
  put("fill_amended", { id: "fill-1", keep: [`${B}:1`] });
  const t = e.orders.get(`${A}:2`)!;
  assert.equal(t.status, "open");
  assert.equal(t.pending, 1n);
  put("fill_confirmed", { id: "fill-1", txHash: "0x1", actual: [{ makerId: `${B}:1`, lots: "1" }] });
  assert.equal(t.status, "cancelled");
  assert.equal(t.reason, "ioc_remainder");
  assert.equal(t.filled, 1n);
});

import { Api } from "../src/api.ts";
import { isTransportError } from "../src/chain.ts";

test("R14 trades and positions use the lots the chain filled; a leg clipped to zero is not a trade", () => {
  const { e, put } = engine();
  put("order_accepted", { order: orderToJson(order(B, 1, false, 3, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(B, 3, false, 3, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(A, 2, true, 4, TIF.IOC, true)), sig: "0x", instrument: "X" });
  put("fill_matched", {
    id: "fill-1",
    takerId: `${A}:2`,
    seriesId: 0,
    legs: [
      { makerId: `${B}:1`, lots: "2", price: "100" },
      { makerId: `${B}:3`, lots: "2", price: "100" },
    ],
  });
  put("fill_confirmed", { id: "fill-1", txHash: "0x1", actual: [{ makerId: `${B}:1`, lots: "2" }, { makerId: `${B}:3`, lots: "0" }] });
  const api = new Api({ local: true } as any, e, { stuck: new Map(), inFlight: null, recovering: false } as any, { cursor: 0n } as any);
  const trades = api.tradesOf(A);
  assert.deepEqual(trades.map((t: any) => t.lots), [2]);
  assert.equal(e.remaining(e.orders.get(`${B}:3`)!), 3n);
});

test("R20 transport errors are classified by error class and code, never by text in a viem message", () => {
  const viemRefusal = Object.assign(new Error("insufficient funds for gas * price + value\nURL: https://rpc.example.network\nRequest body: {...}"), {
    shortMessage: "insufficient funds for gas * price + value",
    version: "viem@2",
  });
  assert.equal(isTransportError(viemRefusal), false);
  assert.equal(isTransportError(Object.assign(new Error("HTTP request failed"), { name: "HttpRequestError" })), true);
  const native = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  assert.equal(isTransportError(native), true);
  assert.equal(isTransportError(new Error("execution reverted: InsufficientBalance")), false);
});

test("S25b team maker flags: per level, on either side of a fill, and null (unknown) when no team maker is set", () => {
  const put2 = (e: Engine) => {
    let seq = 0;
    return (kind: string, d: any) => e.apply(kind, d, ++seq, Date.now());
  };
  // B is the team maker. A rests 2 asks next to B's 3; then B takes A's bid as the taker.
  const e = new Engine({} as any, {} as any, { now: () => 1_800_000_000 } as any, "0x0000000000000000000000000000000000000001", B);
  const put = put2(e);
  put("order_accepted", { order: orderToJson(order(A, 1, false, 2, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(B, 2, false, 3, TIF.GTC)), sig: "0x", instrument: "X" });
  put("order_accepted", { order: orderToJson(order(A, 3, true, 1, TIF.GTC)), sig: "0x", instrument: "X" });
  assert.deepEqual(e.book(0).asks.map((l) => [l.lots, l.team_lots]), [[5, 3]]);
  assert.deepEqual(e.book(0).bids.map((l) => [l.lots, l.team_lots]), [[1, 0]]);
  put("order_accepted", { order: orderToJson(order(B, 4, false, 1, TIF.IOC)), sig: "0x", instrument: "X" });
  put("fill_matched", { id: "fill-1", takerId: `${B}:4`, seriesId: 0, legs: [{ makerId: `${A}:3`, lots: "1", price: "100" }] });
  assert.deepEqual(e.fillView(e.fills.get("fill-1")!).legs.map((l) => l.team_maker), [true], "the team maker as taker is flagged too");
  assert.equal(e.isTeam(A), false);

  // Without a team maker nothing is claimed either way.
  const u = new Engine({} as any, {} as any, { now: () => 1_800_000_000 } as any, "0x0000000000000000000000000000000000000001");
  const putU = put2(u);
  putU("order_accepted", { order: orderToJson(order(B, 1, false, 3, TIF.GTC)), sig: "0x", instrument: "X" });
  putU("order_accepted", { order: orderToJson(order(A, 2, true, 1, TIF.IOC)), sig: "0x", instrument: "X" });
  putU("fill_matched", { id: "fill-1", takerId: `${A}:2`, seriesId: 0, legs: [{ makerId: `${B}:1`, lots: "1", price: "100" }] });
  assert.deepEqual(u.book(0).asks.map((l) => [l.lots, l.team_lots]), [[2, null]]);
  assert.deepEqual(u.fillView(u.fills.get("fill-1")!).legs.map((l) => l.team_maker), [null]);
  assert.equal(u.isTeam(B), null);
});

test("R33 an account refresh reads only the series it can hold: its own orders, trades seen by the indexer, cached positions", () => {
  const { e, put } = engine();
  for (const id of [0, 1, 2, 3]) e.series.set(id, { id } as any);
  put("order_accepted", { order: orderToJson(order(A, 1, true, 1, TIF.GTC)), sig: "0x", instrument: "X" }); // series 0
  e.noteTrade(2, B, A);
  e.accounts.set(A.toLowerCase(), { positions: new Map([[3, -1n], [1, 0n]]), settled: new Map() } as any);
  assert.deepEqual(e.seriesIdsFor(A), [0, 2, 3]);
  assert.deepEqual(e.seriesIdsFor(B), [2]);
  assert.deepEqual(e.seriesIdsFor("0x00000000000000000000000000000000000000cc" as Address), [], "a new account: no series reads at all");
});
