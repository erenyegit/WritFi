/**
 * Failure handling and abuse limits with no chain: what a refused order may
 * cost, which orders an old log brings back, what stays in memory, and what the
 * submitter does when a fill cannot be sent or can never be accepted.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { hashTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { ORDER_TYPES, TIF, eip712Domain, orderToJson, type Address, type Hex, type Order } from "../shared/orders.ts";
import { Api } from "../src/api.ts";
import { DEFAULT_IP_LIMITS } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { Engine, LIMITS } from "../src/engine.ts";
import { RateLimiter } from "../src/ratelimit.ts";

process.env.MATCHER_FUNDS_RETRY_MS = "60";
process.env.MATCHER_DROP_CHECK_MS = "50";
const { Submitter } = await import("../src/submitter.ts");

const C = "0x0000000000000000000000000000000000000001" as Address;
const NOW = Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = (fn: () => Promise<void>) => async () => {
  const { error } = console;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = error;
  }
};

/** An engine on an in-memory database with one open call series (id 0) and a chain that answers from maps. */
async function setup(db?: Db) {
  db ??= await Db.open(null);
  const balances = new Map<string, bigint>();
  const epochs = new Map<string, bigint>();
  const sessions = new Map<string, { expiry: number; revoked: boolean }>();
  const reads = { account: 0, session: 0 };
  const chain = {
    clearing: C,
    async readAccount(a: string) {
      reads.account++;
      const k = a.toLowerCase();
      return { balance: balances.get(k) ?? 0n, locked: 0n, epoch: epochs.get(k) ?? 0n, positions: new Map(), settled: new Map(), refreshedAt: 0 };
    },
    async session(a: string, k: string) {
      reads.session++;
      return sessions.get(`${a}:${k}`.toLowerCase()) ?? { expiry: 0, revoked: false };
    },
  };
  const clock = { now: NOW };
  const feeds = { now: () => clock.now, markFor: () => ({ status: "ok", band: { floor: 1, cap: 1_000_000 } }), index: null };
  const make = () => {
    const e = new Engine(db!, chain as any, feeds as any, C);
    e.logEvents = false;
    e.series.set(0, { id: 0, expiry: NOW + 86_400, strike: 60_000, isCall: true, state: 0, collateralPerLot: 1_200_000_000n } as any);
    return e;
  };
  return { db, e: make(), make, chain, balances, epochs, sessions, reads, clock };
}

let n = BigInt(Date.now()) * 1000n;
const build = (a: Address, o: Partial<Order> = {}): Order => ({
  account: a, signer: a, seriesId: 0n, isBuy: true, lots: 1n, limitPrice: 100n, tif: TIF.GTC, reduceOnly: false, nonce: n++, epoch: 0n, expiry: BigInt(NOW + 3_600), ...o,
});
const sign = (k: PrivateKeyAccount, o: Order) => k.signTypedData({ domain: eip712Domain(C), types: ORDER_TYPES, primaryType: "Order", message: o as any });
const key = () => privateKeyToAccount(generatePrivateKey());

// ------------------------------------------------------------------ rate limits

test("H1 malformed, badly signed and rate-limited orders are answered in full but leave no row and no memory", async () => {
  const { db, e, balances } = await setup();
  const k = key();
  balances.set(k.address.toLowerCase(), 10n ** 12n);
  await e.accountState(k.address);
  const junk = `0x${"00".repeat(65)}` as Hex;
  const bad: [Partial<Order>, string][] = [
    [{ lots: 0n }, "bad_amount"],
    [{ limitPrice: 0n }, "bad_price"],
    [{ tif: 7 }, "unsupported_tif"],
    [{ seriesId: 99n }, "unknown_instrument"],
    [{ expiry: 1n }, "order_expired"],
    [{}, "bad_signature"],
  ];
  for (const [o, reason] of bad) {
    const order = build(k.address, o);
    const r = await e.submit(order, junk);
    assert.equal(r.status, "rejected");
    assert.equal(r.reason, reason);
    assert.equal(r.order_id, `${k.address.toLowerCase()}:${order.nonce}`);
    const v = e.orderView(r.rec!);
    assert.equal(v.order_status, "rejected");
    assert.equal(v.cancel_reason, reason);
    assert.equal(v.nonce, order.nonce.toString());
  }
  // 6 attempts are used; 4 more fit in this second, the rest are over the limit.
  const answers = [];
  for (let i = 0; i < 12; i++) {
    const o = build(k.address);
    answers.push({ o, sig: await sign(k, o) });
  }
  const got = await Promise.all(answers.map((x) => e.submit(x.o, x.sig)));
  assert.deepEqual(got.map((r) => r.reason ?? r.status), [...Array(4).fill("open"), ...Array(8).fill("rate_limited")]);
  assert.deepEqual((await db.readLog()).map((r) => r.kind), Array(4).fill("order_accepted"));
  assert.equal(e.orders.size, 4);

  // A rate-limited order was not used up: the same bytes go through a second later.
  await sleep(1_050);
  assert.equal((await e.submit(answers[11].o, answers[11].sig)).status, "open");
  await db.close();
});

test("H2 a signed order that cannot be taken is recorded once, for accounts with something on the clearing, up to the limit per minute", async () => {
  const { db, e, balances } = await setup();
  const rich = key();
  const poor = key();
  balances.set(rich.address.toLowerCase(), 1_000_000n); // 1 USDC: too little for any of these
  const send = async (k: PrivateKeyAccount) => {
    const o = build(k.address, { lots: 100n, limitPrice: 60_000n });
    return { o, sig: await sign(k, o), r: await e.submit(o, await sign(k, o)) };
  };
  const p = await send(poor);
  assert.equal(p.r.reason, "insufficient_balance");
  assert.equal(p.r.rec!.status, "rejected");
  assert.equal((await db.readLog()).length, 0, "an account with nothing can be made for free: no row");

  const first = await send(rich);
  assert.equal(first.r.reason, "insufficient_balance");
  assert.deepEqual((await db.readLog()).map((r) => [r.kind, r.data.reason]), [["order_rejected", "insufficient_balance"]]);
  assert.equal(e.ordersOf(rich.address).length, 1, "and the account's history shows it");
  assert.equal((await e.submit(first.o, first.sig)).reason, "duplicate_nonce", "its nonce stays used");

  // Over the recorded limit the answer is the same, only not written down.
  (e as any).orderRate = new RateLimiter(0, 1_000);
  for (let i = 0; i < LIMITS.recordedRejectionsPerMinute + 5; i++) assert.equal((await send(rich)).r.reason, "insufficient_balance");
  assert.equal((await db.readLog()).length, LIMITS.recordedRejectionsPerMinute);
  await db.close();
});

test("H3 the limits never refuse the team maker: one order per 130 ms at the fastest, on one account and one address", () => {
  // maker.ts waits 130 ms before each order and sends the next only after the answer.
  let t = 0;
  const perAccount = new RateLimiter(LIMITS.ordersPerSecond, 1_000, () => t);
  const perIp = new RateLimiter(DEFAULT_IP_LIMITS.ordersPerSecond, 1_000, () => t);
  for (let i = 0; i < 1_000; i++, t += 130) assert.ok(perAccount.take("maker") && perIp.take("10.0.0.5"), `order ${i}`);
  // Its login: once a round (5 s) at worst, when every attempt fails.
  const logins = new RateLimiter(DEFAULT_IP_LIMITS.loginsPerMinute, 60_000, () => t);
  for (let i = 0; i < 500; i++, t += 5_000) assert.ok(logins.take("10.0.0.5"));
});

test("H4 the limiter forgets idle keys, does not count refused attempts, and 0 is no limit", () => {
  let t = 0;
  const r = new RateLimiter(2, 1_000, () => t);
  for (let i = 0; i < 5_000; i++) r.take(`k${i}`);
  assert.equal(r.size, 5_000);
  t = 1_000;
  assert.ok(r.take("a"));
  assert.equal(r.size, 1);
  assert.ok(r.take("a"));
  for (let i = 0; i < 10; i++, t += 90) assert.equal(r.take("a"), false);
  t = 2_000;
  assert.ok(r.take("a"), "asking while refused does not extend the wait");
  assert.ok(Array.from({ length: 100 }, () => new RateLimiter(0, 1_000).take("x")).every(Boolean));
});

// ------------------------------------------------------------------ replay and memory

test("H5 a log written before this change, with malformed and rate-limited rejections in it, replays to the same book", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writ-h5-"));
  try {
    const db = await Db.open(dir);
    const A = key().address;
    const B = key().address;
    const rows: [string, any][] = [];
    const accepted = (o: Order) => rows.push(["order_accepted", { order: orderToJson(o), sig: "0x", instrument: "X" }]);
    const rejected = (o: Order, reason: string) => rows.push(["order_rejected", { order: orderToJson(o), sig: "0x", reason, instrument: "X" }]);
    const ask = build(B, { isBuy: false, lots: 3n, limitPrice: 110n });
    const bid = build(A, { lots: 2n, limitPrice: 90n });
    const taker = build(A, { lots: 1n, limitPrice: 110n, tif: TIF.IOC });
    const limited = build(A);
    accepted(ask);
    rejected(limited, "rate_limited");
    rejected(build(A, { lots: 0n }), "bad_amount");
    rejected(build(A, { seriesId: 77n }), "unknown_instrument");
    accepted(bid);
    accepted(taker);
    const id = (o: Order) => `${o.account.toLowerCase()}:${o.nonce}`;
    rows.push(["fill_matched", { id: "fill-7", takerId: id(taker), seriesId: 0, legs: [{ makerId: id(ask), lots: "1", price: "110" }] }]);
    rows.push(["fill_confirmed", { id: "fill-7", txHash: "0x1", actual: [{ makerId: id(ask), lots: "1" }] }]);
    for (const [kind, data] of rows) await db.append(kind, data);
    await db.close();

    const { e, db: again } = await setup(await Db.open(dir));
    await e.rebuild();
    assert.equal((await again.readLog()).length, rows.length, "replaying writes nothing");
    assert.deepEqual(e.book(0).asks.map((l) => [l.price, l.lots]), [[110, 2]]);
    assert.deepEqual(e.book(0).bids.map((l) => [l.price, l.lots]), [[90, 2]]);
    assert.deepEqual(e.ordersOf(A).map((r) => r.reason ?? r.status), ["rate_limited", "bad_amount", "unknown_instrument", "open", "filled"]);
    assert.equal((await e.submit(limited, "0x")).reason, "duplicate_nonce", "a nonce the old log used up stays used");
    assert.deepEqual(e.fillsOf(B).map((f) => f.id), ["fill-7"]);
    await again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H6 the open-order and pending-fill indexes always match the full record", async () => {
  const { db, e } = await setup();
  const accts = [key().address, key().address, key().address];
  const check = (step: string) => {
    assert.deepEqual(e.openOrders().map((r) => r.id), [...e.orders.values()].filter((r) => r.status === "open").map((r) => r.id), step);
    assert.equal(e.oldestPendingFill()?.id, [...e.fills.values()].find((f) => f.status === "matched")?.id, step);
  };
  // A fixed pseudo-random walk over every kind of entry that opens or ends an order or a fill.
  let s = 7;
  const rnd = (m: number) => (s = (s * 48_271) % 2_147_483_647) % m;
  for (let i = 0; i < 1_500; i++) {
    const open = e.openOrders();
    const pending = [...e.fills.values()].filter((f) => f.status === "matched");
    const what = rnd(6);
    if (what <= 1 || open.length < 4) {
      const o = build(accts[rnd(3)], { isBuy: rnd(2) === 0, lots: BigInt(1 + rnd(5)), tif: rnd(4) === 0 ? TIF.IOC : TIF.GTC });
      await e.record(rnd(9) === 0 ? "order_rejected" : "order_accepted", { order: orderToJson(o), sig: "0x", instrument: "X", reason: "price_band" });
    } else if (what === 2) await e.close(open[rnd(open.length)], "cancelled", "user");
    else if (what === 3) {
      const free = open.filter((r) => e.remaining(r) > 0n);
      const taker = free.find((r) => r.order.isBuy);
      const makers = free.filter((r) => !r.order.isBuy && r.order.tif === TIF.GTC).slice(0, 2);
      if (taker && makers.length)
        await e.record("fill_matched", { id: `fill-${i}`, takerId: taker.id, seriesId: 0, legs: makers.slice(0, Number(e.remaining(taker)) > 1 ? 2 : 1).map((m) => ({ makerId: m.id, lots: "1", price: "100" })) });
    } else if (pending.length) {
      const f = pending[rnd(pending.length)];
      if (what === 4) await e.record("fill_confirmed", { id: f.id, txHash: "0x1" });
      else if (f.legs.length > 1) await e.record("fill_amended", { id: f.id, keep: [f.legs[0].makerId] });
      else await e.record("fill_reverted", { id: f.id, reason: "dropped" });
    }
    check(`step ${i}`);
  }
  assert.ok(e.fills.size > 50 && e.orders.size > 200, "the walk covered enough");
  await db.close();
});

test("H7 idle accounts are dropped from memory, never one with an open order, a pending fill, a position or a connection", async () => {
  const { db, e, balances, reads } = await setup();
  const [idle, withOrder, withPosition, online, inFill, maker] = Array.from({ length: 6 }, () => key().address);
  for (const a of [idle, withOrder, withPosition, online, inFill, maker]) {
    balances.set(a.toLowerCase(), 5_000_000n);
    await e.accountState(a);
  }
  await e.record("order_accepted", { order: orderToJson(build(withOrder)), sig: "0x", instrument: "X" });
  e.accounts.get(withPosition.toLowerCase())!.positions.set(0, -1n);
  const t = build(inFill, { tif: TIF.IOC });
  const m = build(maker, { isBuy: false });
  for (const o of [m, t]) await e.record("order_accepted", { order: orderToJson(o), sig: "0x", instrument: "X" });
  await e.record("fill_matched", { id: "fill-1", takerId: `${inFill.toLowerCase()}:${t.nonce}`, seriesId: 0, legs: [{ makerId: `${maker.toLowerCase()}:${m.nonce}`, lots: "1", price: "100" }] });
  e.sessions.set(`${idle}:${C}`.toLowerCase(), { expiry: 1, revoked: false });

  const connected = (a: string) => a === online.toLowerCase();
  assert.equal(e.evictIdle(connected), 0, "nobody has been idle long enough");
  assert.equal(e.evictIdle(connected, 0), 1);
  assert.equal(e.accounts.has(idle.toLowerCase()), false);
  assert.equal(e.accounts.size, 5);
  assert.equal(e.sessions.size, 0, "a session that ended and signs nothing open goes too");
  const before = reads.account;
  assert.equal((await e.accountState(idle)).balance, 5_000_000n, "it is read again when it comes back");
  assert.equal(reads.account, before + 1);
  await db.close();
});

test("H8 after a restart, the open orders of a session that ended leave the book", async () => {
  const s = await setup();
  const a = key().address;
  const k = key().address;
  const o = build(a, { signer: k, lots: 3n });
  await s.e.record("order_accepted", { order: orderToJson(o), sig: "0x", instrument: "X" });
  s.sessions.set(`${a}:${k}`.toLowerCase(), { expiry: NOW + 100, revoked: false });
  const e = s.make();
  await e.rebuild();
  await e.loadOpenSessions();
  await e.sweepExpired();
  assert.equal(e.book(0).bids.length, 1, "the session still runs");
  s.clock.now += 200;
  await e.sweepExpired();
  assert.deepEqual(e.book(0).bids, []);
  assert.equal(e.ordersOf(a)[0].reason, "session_expired");
  const reads = s.reads.session;
  await e.loadOpenSessions();
  assert.equal(s.reads.session, reads, "nothing is read when nothing is missing");

  // The same for a key revoked while the matcher was down.
  await e.record("order_accepted", { order: orderToJson(build(a, { signer: C })), sig: "0x", instrument: "X" });
  s.sessions.set(`${a}:${C}`.toLowerCase(), { expiry: NOW + 9_999, revoked: true });
  const e2 = s.make();
  await e2.rebuild();
  await e2.loadOpenSessions();
  assert.equal(e2.ordersOf(a)[1].reason, "session_revoked");
  await s.db.close();
});

test("H9 an epoch bump holds although a lagging backend still answers the old epoch", async () => {
  const { db, e, epochs } = await setup();
  const a = key().address;
  epochs.set(a.toLowerCase(), 1n);
  await e.record("order_accepted", { order: orderToJson(build(a, { epoch: 1n })), sig: "0x", instrument: "X" });
  await e.onEpoch(a, 2n); // the event says 2; the read still says 1
  assert.equal(e.ordersOf(a)[0].reason, "invalidated");
  await e.refreshAccount(a);
  assert.equal((await e.accountState(a)).epoch, 2n);
  await db.close();
});

// ------------------------------------------------------------------ submitter

/** Two crossing orders and the fill between them, on a chain whose node answers `broadcast` as told. */
async function pair(over: Record<string, unknown> = {}) {
  const s = await setup();
  const a = key().address;
  const b = key().address;
  for (const x of [a, b]) s.balances.set(x.toLowerCase(), 10n ** 13n);
  const ask = build(b, { isBuy: false });
  const bid = build(a);
  for (const o of [ask, bid]) await s.e.record("order_accepted", { order: orderToJson(o), sig: "0x", instrument: "X" });
  let signed = 0;
  const node = { answer: { outcome: "sent" } as { outcome: string; message?: string }, sent: 0, receipt: null as any };
  Object.assign(s.chain, {
    fillCalldata: () => "0x",
    async simulate() { return null; },
    async signFill() { signed++; return { raw: `0x${signed}`, hash: `0x${signed}`, nonce: 5 }; },
    async broadcast() { node.sent++; return node.answer; },
    async receipt() { return node.receipt; },
    async confirmedNonce() { return 5; },
    async txKnown() { return true; },
    async orderStateOf() { return { hash: `0x${"00".repeat(32)}`, filled: 0n, closed: false }; },
    resetNonce() {},
    ...over,
  });
  const sub = new Submitter(s.e, s.chain as any, s.db);
  s.e.on((topic) => {
    if (topic === "fill") sub.kick();
  });
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 300; i++) {
      if (ok()) return;
      await sleep(20);
    }
    assert.fail(`timed out: ${what}`);
  };
  return { ...s, sub, node, ask, bid, until, order: (o: Order) => s.e.orders.get(`${o.account.toLowerCase()}:${o.nonce}`)! };
}
const kinds = async (db: Db, kind: string) => (await db.readLog()).filter((r) => r.kind === kind).length;

test("H10 a filler that cannot pay: the fill stays queued and is reported stuck, no match/revert loop; it goes out once funded", quiet(async () => {
  const t = await pair();
  t.node.answer = { outcome: "rejected", message: "insufficient funds for gas * price + value" };
  await t.e.uncross();
  for (let i = 0; i < 10; i++) {
    await sleep(60);
    await t.e.uncross(); // what the server does every second
  }
  assert.equal(await kinds(t.db, "fill_matched"), 1);
  assert.equal(await kinds(t.db, "fill_reverted"), 0);
  assert.match(t.sub.stuck.get("fill-1") ?? "", /insufficient funds/);
  assert.equal(t.e.queue.length, 1);
  assert.ok(t.node.sent >= 3, "it is tried again");

  // A restart in this state keeps it queued as well.
  t.sub.stop();
  await sleep(100);
  const e2 = t.make();
  await e2.rebuild();
  const sub2 = new Submitter(e2, t.chain as any, t.db);
  await sub2.recover();
  assert.deepEqual(e2.queue, ["fill-1"]);

  t.node.answer = { outcome: "sent" };
  t.node.receipt = { status: "success", logs: [] };
  await t.until(() => e2.fills.get("fill-1")!.status === "confirmed", "the funded fill");
  assert.equal(sub2.stuck.size, 0);
  sub2.stop();
  await t.db.close();
}));

test("H11 a transaction the node calls invalid for another reason is signed afresh a few times, then the taker ends", quiet(async () => {
  const t = await pair();
  t.node.answer = { outcome: "rejected", message: "exceeds block gas limit" };
  await t.e.uncross();
  await t.until(() => t.e.fills.get("fill-1")!.status === "reverted", "giving up");
  await t.until(() => t.order(t.bid).status !== "open", "the taker's end");
  await t.e.uncross();
  assert.equal(t.order(t.bid).reason, "fill_failed");
  assert.equal(t.order(t.ask).status, "open");
  assert.equal(await kinds(t.db, "fill_matched"), 1);
  assert.equal(t.node.sent, 5);
  t.sub.stop();
  await t.db.close();
}));

test("H12 Overfill and NonceBoundToOtherOrder close the order the chain cannot match, not the other one", quiet(async () => {
  for (const [name, state] of [
    ["Overfill", (digest: Hex) => ({ hash: digest, filled: 1n, closed: false })],
    ["NonceBoundToOtherOrder", () => ({ hash: `0x${"ab".repeat(32)}`, filled: 0n, closed: false })],
  ] as const) {
    let ask!: Order;
    const t = await pair({
      async simulate() { return { name, args: [] }; },
      async orderStateOf(_: string, nonce: bigint) {
        const digest = hashTypedData({ domain: eip712Domain(C), types: ORDER_TYPES, primaryType: "Order", message: ask as any });
        return nonce === ask.nonce ? state(digest) : { hash: `0x${"00".repeat(32)}`, filled: 0n, closed: false };
      },
    });
    ask = t.ask;
    await t.e.uncross();
    await t.until(() => t.order(t.ask).status !== "open", `${name}: the maker's end`);
    assert.equal(t.order(t.ask).reason, "onchain_mismatch");
    assert.equal(t.order(t.bid).status, "open");
    await t.e.uncross();
    assert.equal(await kinds(t.db, "fill_matched"), 1, name);
    t.sub.stop();
    await t.db.close();
  }
}));

test("H13 after a restart a fill whose transaction was refused at the rebroadcast is followed, not given up", quiet(async () => {
  const t = await pair();
  t.sub.hold = true;
  await t.e.uncross();
  await t.db.putSubmission({ id: "0x1", fillId: "fill-1", raw: "0x1", hash: "0x1", nonce: 5, status: "broadcast" });
  await t.db.setSubmissionStatus("0x1", "refused", "insufficient funds");
  assert.deepEqual((await t.db.openSubmissions()).map((s) => s.id), ["0x1"]);
  const e = t.make();
  await e.rebuild();
  const sub = new Submitter(e, t.chain as any, t.db);
  const done = sub.recover();
  await sleep(500);
  assert.equal(e.fills.get("fill-1")!.status, "matched", "the filler's nonce is unused and the node knows the transaction");
  t.node.receipt = { status: "success", logs: [] };
  await done;
  assert.equal(e.fills.get("fill-1")!.status, "confirmed");
  sub.stop();
  await t.db.close();
}));

// ------------------------------------------------------------------ /health

test("H14 /health: ok turns false only while feeds, the indexer or the keeper are really down, and says which", async () => {
  const { db, e } = await setup();
  const feeds = e.feeds as any;
  Object.assign(feeds, { index: { value: 60_000, time: NOW - 5, source: "pyth" }, ivFetchedAt: NOW - 60, lastError: "iv: deribit 503" });
  (e.chain as any).filler = { address: C };
  const indexer = { cursor: 1n, head: 1n, backoffMs: 5_000, holdersComplete: false, backfill: null, lastReadAt: Date.now() - 60_000 };
  let keeper: any = { last_error: "normal proof for series 3: hermes 404", last_progress_age_s: 20, unfinalized: { 3: 30 } };
  const cfg = { local: false, indexSource: "pyth", ivSource: "deribit" };
  const api = new Api(cfg as any, e, { stuck: new Map(), inFlight: null, inFlightSince: null, recovering: false } as any, indexer as any, { status: () => keeper } as any);
  const read = () => {
    const s = api.status();
    return [s.ok, s.down];
  };
  assert.deepEqual(read(), [true, []], "retries, a backoff and a fresh settlement are not down");
  feeds.index.time = NOW - 90;
  assert.deepEqual(read(), [false, ["feeds"]]);
  feeds.index.time = NOW;
  feeds.ivFetchedAt = NOW - 400;
  assert.deepEqual(read(), [false, ["feeds"]]);
  feeds.ivFetchedAt = NOW;
  indexer.lastReadAt = Date.now() - 130_000;
  assert.deepEqual(read(), [false, ["indexer"]]);
  indexer.lastReadAt = Date.now();
  keeper = { ...keeper, unfinalized: { 3: 1_000 } };
  assert.deepEqual(read(), [false, ["keeper"]]);
  await db.close();
});

// ------------------------------------------------------------------ WebSocket

test("H15 a socket that answers no ping, or does not read, is ended; an account with a live socket is not dropped from memory", async () => {
  const { db, e } = await setup();
  (e.chain as any).filler = { address: C };
  const api = new Api({ local: true, indexSource: "manual", ivSource: "manual" } as any, e, { stuck: new Map() } as any, { lastReadAt: Date.now() } as any, null);
  const socket = () => ({ OPEN: 1, readyState: 1, bufferedAmount: 0, sent: 0, pings: 0, ended: false, send() { this.sent++; }, ping() { this.pings++; }, terminate() { this.ended = true; } });
  const add = (ws: any, auth?: Address) => {
    const st = { channels: new Set(["orderbook.X"]), auth: auth && { account: auth }, ip: "x", alive: true };
    (api as any).subs.set(ws, st);
    return st;
  };
  const [good, silent, slow] = [socket(), socket(), socket()];
  const online = key().address;
  const goodState = add(good, online);
  add(silent);
  add(slow);

  slow.bufferedAmount = 5 * 1024 * 1024;
  (api as any).publish("orderbook.X", {});
  assert.deepEqual([good.sent, silent.sent, slow.sent], [1, 1, 0]);
  assert.deepEqual([good.ended, silent.ended, slow.ended], [false, false, true]);

  api.pingSockets();
  goodState.alive = true; // its pong
  api.pingSockets();
  assert.deepEqual([good.pings, good.ended, silent.pings, silent.ended], [2, false, 1, true]);

  const away = key().address;
  for (const a of [online, away]) await e.accountState(a);
  for (const a of e.accounts.keys()) (e as any).accountUsedAt.set(a, 0);
  (api as any).tokens.set("old", { account: away, expiresAt: 1 });
  api.dropIdle();
  assert.deepEqual([...e.accounts.keys()], [online.toLowerCase()]);
  assert.equal((api as any).tokens.size, 0);
  await db.close();
});
