// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  AdmissionRefused,
  FORGET_AFTER_S,
  MAX_VIEW_AGE_S,
  StaleView,
  _resetHolds,
  heldNeed,
  heldNotional,
  admit,
  noncesOf,
  outstanding,
  release,
  reserveFor,
  teamReserveRefusal,
  walletStanding,
} from "../lib/desk/admission.ts";

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const MAKER = "0x" + "9".repeat(40);
const W = (c) => "0x" + c.repeat(40);
const NOW = 1_800_000_000_000; // ms
const T = NOW / 1000; // the same moment, in seconds
let lastNonce = 0n;
const nonce = () => ++lastNonce;

// The maker has 1000 USDC and 1 BTC free; the floors leave 750 USDC and 0.95 BTC.
const view = (over = {}) => ({ at: T, makerUsdcFree: USDC(1000), makerBtcFree: BTC(1), writerOpen: 0, writerOpenNotional: 0n, used: new Set(), ...over });
const limits = (over = {}) => ({ floorUsdc: USDC(250), floorBtc: BTC(0.05), maxOpen: 1, ...over });
// What the maker gives up if the quote lands: a put its size in BTC and the
// premium in USDC, a call its notional and the premium, both in USDC.
const put = (writer, ticket, size, premium, deadline = T + 20) => ({ writer, maker: MAKER, ticket, btc: BTC(size), usdc: USDC(premium), deadline, notional: 0n });
const call = (writer, ticket, notional, premium, deadline = T + 20) => ({ writer, maker: MAKER, ticket, btc: 0n, usdc: USDC(notional + premium), deadline, notional: USDC(notional) });
const go = (ask, v = view(), l = limits(), now = NOW) => admit(ask, v, l, now, nonce);
const refused = (reason) => (err) => err instanceof AdmissionRefused && err.reason === reason;

beforeEach(() => {
  _resetHolds();
  lastNonce = 0n;
});

test("a refreshed ticket stays on one nonce, so at most one of its quotes can land", () => {
  // maxOpen 1. Each refresh used to replace the hold while carrying a new
  // nonce, and every earlier quote stayed usable until its deadline.
  const w = W("a");
  const nonces = [0, 1, 2].map(
    (i) => go(put(w, "put|60000|30000|1795483860", 0.0003, 0.01, T + 20 + i), view({ at: T + i }), limits(), NOW + i * 1000).nonce,
  );
  assert.equal(new Set(nonces).size, 1);
  assert.deepEqual(outstanding(NOW + 2_000), { slots: 1, quotes: 3 });
});

test("at its limit a wallet's new question shares its slot; under it, it gets one of its own", () => {
  const w = W("b");
  const a = go(put(w, "A", 0.0003, 0.01));
  const b = go(put(w, "B", 0.0003, 0.02));
  assert.equal(b.nonce, a.nonce, "maxOpen 1: the two quotes exclude each other");

  const v = W("c");
  const two = limits({ maxOpen: 2 });
  const x = go(put(v, "A", 0.0003, 0.01), view(), two);
  const y = go(put(v, "B", 0.0003, 0.01), view(), two);
  const z = go(put(v, "C", 0.0003, 0.01), view(), two);
  assert.notEqual(y.nonce, x.nonce);
  assert.ok(z.nonce === x.nonce || z.nonce === y.nonce, "the third shares one of the two");
  assert.equal(noncesOf(v).length, 2);
});

test("once a slot's quote lands it counts as an open position, and the wallet stops there", () => {
  const w = W("d");
  const a = go(put(w, "A", 0.0003, 0.01));
  // The chain now shows the nonce used and the position open.
  const landed = view({ at: T + 2, writerOpen: 1, used: new Set([a.nonce]) });
  assert.throws(() => go(put(w, "A", 0.0003, 0.01, T + 22), landed, limits(), NOW + 2_000), refused("wallet_limit"));
  assert.throws(() => go(put(w, "B", 0.0003, 0.01, T + 22), landed, limits(), NOW + 2_000), refused("wallet_limit"));
  // With room for two, the next question gets a new nonce.
  const b = go(put(w, "B", 0.0003, 0.01, T + 22), landed, limits({ maxOpen: 2 }), NOW + 2_000);
  assert.notEqual(b.nonce, a.nonce);
});

test("positions from elsewhere count too: a wallet at its limit gets no refresh", () => {
  const w = W("e");
  go(put(w, "A", 0.0003, 0.01));
  assert.throws(() => go(put(w, "A", 0.0003, 0.01), view({ writerOpen: 1 })), refused("wallet_limit"));
});

test("a request that fails releases only its own quote, not a parallel one on the same ticket", () => {
  const w = W("f");
  // Two requests for one ticket, both admitted before either is signed.
  const first = go(call(w, "C", 700, 1));
  const second = go(call(w, "C", 700, 1));
  assert.equal(second.nonce, first.nonce);
  release(first.id); // the first could not be signed
  // The second is still held: another wallet's call does not fit beside it.
  assert.throws(() => go(call(W("1"), "D", 100, 1)), refused("capacity"));
  assert.equal(noncesOf(w).length, 1);
  release(second.id);
  assert.equal(noncesOf(w).length, 0);
  go(call(W("1"), "D", 100, 1));
});

test("a call holds its notional and its premium", () => {
  // 50 USDC above the floor: the notional alone would fit, with the premium it does not.
  const v = view({ makerUsdcFree: USDC(300) });
  assert.throws(() => go(call(W("2"), "C", 49.99, 0.02), v), refused("capacity"));
  go(call(W("2"), "C", 49.99, 0.01), v);
});

test("a put holds its size in BTC and its premium in USDC", () => {
  // BTC to spare, and 0.01 USDC above the floor for premiums.
  const v = view({ makerUsdcFree: USDC(250.01) });
  assert.throws(() => go(put(W("3"), "P", 0.0003, 0.02), v), refused("capacity"));
  go(put(W("3"), "P", 0.0003, 0.01), v);
});

test("the BTC floor protects the maker on the put side", () => {
  assert.throws(() => go(put(W("4"), "Q", 0.96, 0.01)), refused("capacity"));
  go(put(W("4"), "Q", 0.95, 0.01));
});

test("parallel quotes from many wallets cannot share the same room", () => {
  // 750 USDC above the floor: four 180 USDC calls fit, the fifth does not.
  const results = Array.from({ length: 6 }, (_, i) => {
    try {
      go(call(W(String(i)), "C", 179, 1));
      return "held";
    } catch (e) {
      assert.ok(refused("capacity")(e));
      return "refused";
    }
  });
  assert.deepEqual(results, ["held", "held", "held", "held", "refused", "refused"]);
});

test("a slot holds the most any one of its quotes would take, not their sum", () => {
  // maxOpen 1: a put and then a call on one slot. Only one of them can land.
  const w = W("5");
  go(put(w, "P", 0.5, 0.1));
  go(call(w, "C", 599.9, 0.1));
  // Held: 0.5 BTC and 600 USDC, not 600.1. That leaves 150 USDC above the floor.
  go(call(W("6"), "D", 149, 1));
  assert.throws(() => go(call(W("7"), "E", 0.99, 0.01)), refused("capacity"));
});

test("a quote counts until the chain is read past its deadline, whatever this server's clock says", () => {
  go(call(W("a"), "C", 699, 1)); // deadline T + 20
  // 25 seconds later by this clock, but the read is of a block at T + 19: the quote may still land.
  assert.throws(() => go(call(W("b"), "D", 99, 1), view({ at: T + 19 }), limits(), NOW + 25_000), refused("capacity"));
  // A block at its deadline still counts; one past it does not.
  assert.throws(() => go(call(W("b"), "D", 99, 1), view({ at: T + 20 }), limits(), NOW + 25_000), refused("capacity"));
  go(call(W("b"), "D", 99, 1), view({ at: T + 21 }), limits(), NOW + 25_000);
});

test("a landed quote stops counting for everyone once a later read is past its block", () => {
  const a = go(call(W("c"), "C", 599, 1)); // holds 600
  // Its wallet asks again; that read shows the nonce used, at T + 3.
  const seen = view({ at: T + 3, writerOpen: 1, used: new Set([a.nonce]), makerUsdcFree: USDC(400) });
  assert.throws(() => go(call(W("c"), "C", 599, 1, T + 23), seen, limits(), NOW + 3_000), refused("wallet_limit"));
  // Another wallet, read a block later: the 600 has left the maker's free book, and is no longer held.
  go(call(W("d"), "D", 149, 1), view({ at: T + 4, makerUsdcFree: USDC(400) }), limits(), NOW + 4_000);
});

test("a read too old is refused, and a quote is forgotten only once no accepted read can need it", () => {
  assert.throws(() => go(call(W("e"), "C", 99, 1), view({ at: T - MAX_VIEW_AGE_S - 1 })), (e) => e instanceof StaleView);
  go(call(W("e"), "C", 99, 1)); // deadline T + 20
  assert.equal(noncesOf(W("e"), NOW + (20 + FORGET_AFTER_S) * 1000).length, 1);
  assert.equal(noncesOf(W("e"), NOW + (21 + FORGET_AFTER_S) * 1000).length, 0);
  assert.ok(FORGET_AFTER_S > MAX_VIEW_AGE_S);
});

// ------------------------------------------------------------- no wallet limit (the public)

// The public's quotes are held against the same capacity, with no wallet limit.
const open = (over = {}) => {
  const { maxOpen, ...rest } = limits(over);
  return rest;
};

test("without a wallet limit, two writers are not quoted the same room", () => {
  // 750 USDC above the floor: one 600 USDC call fits, a second one does not.
  go(call(W("a"), "C", 590, 10), view(), open());
  assert.throws(() => go(call(W("b"), "C", 590, 10), view(), open()), refused("capacity"));
});

test("without a wallet limit, one wallet holds several questions until the capacity runs out, not a wallet limit", () => {
  const w = W("a");
  // 0.95 BTC above the floor: three puts of 0.3 fit, a fourth does not.
  const nonces = ["A", "B", "C"].map((t) => go(put(w, t, 0.3, 0.01), view({ writerOpen: 5 }), open()).nonce);
  assert.equal(new Set(nonces).size, 3, "each question has a slot of its own");
  assert.throws(() => go(put(w, "D", 0.3, 0.01), view({ writerOpen: 5 }), open()), refused("capacity"));
});

test("without a wallet limit, a refreshed question stays on its slot and is held once", () => {
  const w = W("a");
  const nonces = [0, 1, 2].map(
    (i) => go(call(w, "C", 590, 10, T + 20 + i), view({ at: T + i }), open(), NOW + i * 1000).nonce,
  );
  assert.equal(new Set(nonces).size, 1);
  // Held once: 600 of the 750 above the floor, so a 140 USDC call from someone else still fits.
  go(call(W("b"), "C", 130, 10, T + 22), view({ at: T + 2 }), open(), NOW + 2000);
});

test("the cohort's and the public's quotes share one capacity", () => {
  go(call(W("a"), "C", 590, 10), view(), limits({ maxOpen: 1 }));
  assert.throws(() => go(call(W("b"), "C", 590, 10), view(), open()), refused("capacity"));
});

test("heldNeed sums the live quotes held against one maker, leaving out landed slots", () => {
  _resetHolds();
  const now = 1_800_000_000_000;
  const at = now / 1000;
  const view = { at, makerUsdcFree: USDC(10_000), makerBtcFree: BTC(10), writerOpen: 0, used: new Set() };
  const limits = { floorUsdc: USDC(250), floorBtc: BTC(0.05) };
  let n = 0n;
  const nonce = () => ++n;
  admit({ writer: W("a"), maker: MAKER, ticket: "p1", btc: BTC(0.01), usdc: USDC(19), deadline: at + 20 }, view, limits, now, nonce);
  // A refresh of the same question stays on its slot: the slot holds the larger of the two.
  admit({ writer: W("a"), maker: MAKER, ticket: "p1", btc: BTC(0.01), usdc: USDC(21), deadline: at + 25 }, view, limits, now, nonce);
  admit({ writer: W("b"), maker: MAKER, ticket: "c1", btc: 0n, usdc: USDC(500), deadline: at + 20 }, view, limits, now, nonce);
  admit({ writer: W("c"), maker: W("8"), ticket: "x", btc: BTC(1), usdc: USDC(1), deadline: at + 20 }, view, limits, now, nonce);
  assert.deepEqual(heldNeed(MAKER, now), { btc: BTC(0.01), usdc: USDC(521) });
  // Once a read shows writer a's nonce used, its slot is in the book, not held.
  admit({ writer: W("a"), maker: MAKER, ticket: "p2", btc: 0n, usdc: USDC(1), deadline: at + 20 }, { ...view, used: new Set([1n]) }, limits, now, nonce);
  assert.deepEqual(heldNeed(MAKER, now), { btc: 0n, usdc: USDC(501) });
  // Past every deadline nothing is held.
  assert.deepEqual(heldNeed(MAKER, now + 30_000), { btc: 0n, usdc: 0n });
});

// ------------------------------------------------------------------ wallet cap
// The maker has plenty of room here, so only the wallet cap can refuse.
const rich = (over = {}) => view({ makerUsdcFree: USDC(1_000_000), makerBtcFree: BTC(100), ...over });
const capped = (over = {}) => limits({ maxOpen: undefined, walletCapUsdc: USDC(2000), ...over });
// A put of `notional` USDC (strike x size): the maker gives up a little BTC and the premium.
const putN = (writer, ticket, notional, deadline = T + 20) => ({ ...put(writer, ticket, 0.01, 1, deadline), notional: USDC(notional) });
const capRefused = (room) => (err) =>
  err instanceof AdmissionRefused && err.reason === "wallet_cap" && err.walletCap?.roomUsdc === USDC(room) && err.walletCap?.capUsdc === USDC(2000);

test("wallet cap: open notional plus a new question over the cap is refused, with the room left", () => {
  const w = W("1");
  assert.throws(() => go(putN(w, "A", 600), rich({ writerOpenNotional: USDC(1500) }), capped()), capRefused(500));
  const ok = go(putN(w, "B", 500), rich({ writerOpenNotional: USDC(1500) }), capped());
  assert.equal(ok.walletRoomUsdc, USDC(500));
});

test("wallet cap: the smallest ticket has no exception", () => {
  const w = W("2");
  assert.throws(() => go(putN(w, "min", 1), rich({ writerOpenNotional: USDC(2000) }), capped()), capRefused(0));
  // Already above a lowered cap: the room reads zero, not negative.
  assert.throws(() => go(putN(w, "min", 1), rich({ writerOpenNotional: USDC(2500) }), capped()), capRefused(0));
});

test("wallet cap: two requests on the same read cannot both take the same room", () => {
  // The public: two tickets of one wallet, each a slot of its own.
  const w = W("3");
  const v = rich();
  go(putN(w, "A", 1200), v, capped());
  assert.throws(() => go(putN(w, "B", 1200), v, capped()), capRefused(800));
  go(putN(w, "C", 800), v, capped());
  assert.throws(() => go(putN(w, "D", 1), v, capped()), capRefused(0));
});

test("wallet cap: many requests in a row never hold more than the cap", () => {
  const w = W("4");
  const v = rich();
  let taken = 0n;
  for (let i = 0; i < 50; i++) {
    try {
      go(putN(w, `t${i}`, 150), v, capped());
      taken += USDC(150);
    } catch (err) {
      assert.ok(err instanceof AdmissionRefused && err.reason === "wallet_cap");
    }
  }
  assert.equal(taken, USDC(1950), "13 of 150 fit under 2000");
  assert.equal(walletStanding(w, v, USDC(2000), NOW).heldUsdc, USDC(1950));
});

test("wallet cap: a refresh of the same question is counted once", () => {
  const w = W("5");
  for (let i = 0; i < 5; i++) {
    const a = go(putN(w, "same", 1800, T + 20 + i), rich({ at: T + i }), capped(), NOW + i * 1000);
    assert.equal(a.walletRoomUsdc, USDC(2000), "its own slot is not counted against it");
  }
  assert.throws(() => go(putN(w, "other", 300, T + 30), rich({ at: T + 5 }), capped(), NOW + 5000), capRefused(200));
});

test("wallet cap: at the cohort's limit a new question shares the slot, so the two are not added", () => {
  const w = W("6");
  const l = capped({ maxOpen: 1 });
  const a = go(putN(w, "A", 1500), rich(), l);
  const b = go(putN(w, "B", 1900), rich(), l);
  assert.equal(b.nonce, a.nonce);
  assert.equal(b.walletRoomUsdc, USDC(2000));
});

test("wallet cap: a landed quote counts as its open position, not again as a quote", () => {
  const w = W("7");
  const a = go(putN(w, "A", 1500), rich(), capped());
  // The next read shows the nonce used and the position open.
  const landed = rich({ at: T + 1, used: new Set([a.nonce]), writerOpen: 1, writerOpenNotional: USDC(1500) });
  assert.throws(() => go(putN(w, "B", 600, T + 21), landed, capped(), NOW + 1000), capRefused(500));
  go(putN(w, "B", 500, T + 21), landed, capped(), NOW + 1000);
  // A later read no longer lists the nonce (or the cache missed it): still not counted twice.
  const later = rich({ at: T + 2, writerOpen: 1, writerOpenNotional: USDC(1500) });
  assert.equal(walletStanding(w, later, USDC(2000), NOW + 2000).heldUsdc, USDC(500));
  assert.equal(walletStanding(w, later, USDC(2000), NOW + 2000).roomUsdc, 0n);
});

test("wallet cap: a quote past its deadline frees its room", () => {
  const w = W("8");
  go(putN(w, "A", 2000, T + 20), rich(), capped());
  assert.throws(() => go(putN(w, "B", 100, T + 40), rich({ at: T + 5 }), capped(), NOW + 5000), capRefused(0));
  go(putN(w, "B", 100, T + 60), rich({ at: T + 21 }), capped(), NOW + 21_000);
});

test("wallet cap: other wallets do not share one wallet's room", () => {
  go(putN(W("9"), "A", 2000), rich(), capped());
  go(putN(W("8"), "A", 2000), rich(), capped());
});

test("wallet cap: the cap is read from the limits, not fixed", () => {
  const w = W("a");
  assert.throws(() => go(putN(w, "A", 1001), rich(), capped({ walletCapUsdc: USDC(1000) })), (e) => e.reason === "wallet_cap");
  go(putN(w, "A", 1000), rich(), capped({ walletCapUsdc: USDC(1000) }));
});

test("wallet cap: without the open notional the check fails closed", () => {
  const w = W("b");
  assert.throws(() => go(putN(w, "A", 1), rich({ writerOpenNotional: undefined }), capped()), StaleView);
});

test("wallet cap: the capacity is still checked after the cap passes", () => {
  const w = W("c");
  assert.throws(() => go(call(w, "C", 900, 1), view(), capped()), refused("capacity"));
});

test("wallet cap: a refusal held up by the wallet's own earlier quotes says when they run out", () => {
  const w = W("d");
  go(putN(w, "A", 1500, T + 20), rich(), capped());
  go(putN(w, "B", 300, T + 25), rich(), capped());
  let err;
  try {
    go(putN(w, "C", 400, T + 30), rich({ at: T + 2 }), capped(), NOW + 2000);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof AdmissionRefused && err.reason === "wallet_cap");
  assert.equal(err.walletCap.roomUsdc, USDC(200));
  assert.equal(err.walletCap.freesAt, T + 21, "A, the first to run out, frees its room one second past its deadline");
  assert.match(err.message, /for up to 19s/);
  // Only open positions in the way: no time to wait for.
  try {
    go(putN(W("e"), "A", 100), rich({ writerOpenNotional: USDC(2000) }), capped());
  } catch (e) {
    assert.equal(e.walletCap.freesAt, undefined);
  }
});

test("wallet cap: walletStanding gives the room a new question finds, held quotes included", () => {
  const w = W("f");
  go(putN(w, "A", 1200, T + 20), rich(), capped());
  const s1 = walletStanding(w, rich(), USDC(2000), NOW);
  assert.equal(s1.roomUsdc, USDC(800));
  assert.equal(s1.heldUsdc, USDC(1200));
  assert.equal(s1.freesAt, T + 21);
  // The same answer admit gives a new question.
  assert.throws(() => go(putN(w, "B", 801), rich(), capped()), capRefused(800));
  // At the cohort's limit a new question shares the latest slot: nothing held counts against it.
  const c = W("g");
  go(putN(c, "A", 1200), rich(), capped({ maxOpen: 1 }));
  const s2 = walletStanding(c, rich(), USDC(2000), NOW, 1);
  assert.equal(s2.roomUsdc, USDC(2000));
  assert.equal(s2.freesAt, undefined);
  go(putN(c, "B", 2000), rich(), capped({ maxOpen: 1 }));
  // Past every deadline the room is the cap less the open notional.
  const s3 = walletStanding(w, rich({ at: T + 21, writerOpenNotional: USDC(300) }), USDC(2000), NOW + 21_000);
  assert.equal(s3.roomUsdc, USDC(1700));
});

// The put reserve: 1,200 USDC above the 250 floor that only puts may use.
const sided = (ask, isPut) => ({ ...ask, isPut });
const reserve = (over = {}) => limits({ maxOpen: undefined, putReserveUsdc: USDC(1_200), ...over });

test("with a put reserve, a call must leave the floor plus the reserve; a put only the floor", () => {
  // 2,000 free: a call may take 2,000 - 250 - 1,200 = 550, a put's premium up to 1,750.
  const v = view({ makerUsdcFree: USDC(2_000) });
  assert.throws(() => go(sided(call(W("a"), "c600", 590, 10), false), v, reserve()), refused("capacity"));
  go(sided(call(W("b"), "c550", 540, 10), false), v, reserve()); // exactly 1,450 left
  _resetHolds();
  go(sided(put(W("c"), "p", 0.0003, 1_750), true), v, reserve()); // exactly 250 left
  _resetHolds();
  assert.throws(() => go(sided(put(W("d"), "p", 0.0003, 1_751), true), v, reserve()), refused("capacity"));
});

test("held quotes of both sides count against the call's room, once each", () => {
  const v = view({ makerUsdcFree: USDC(2_000) });
  // A put quote still able to land holds its 100 USDC premium: the call's room is 450.
  go(sided(put(W("a"), "p", 0.0003, 100), true), v, reserve());
  assert.throws(() => go(sided(call(W("b"), "c", 451, 0), false), v, reserve()), refused("capacity"));
  go(sided(call(W("b"), "c", 450, 0), false), v, reserve());
  // The call's own refresh stays on its slot and is counted once, not added again.
  go(sided(call(W("b"), "c", 450, 0, T + 25), false), v, reserve());
  // Now 2,000 - 100 - 450 = 1,450 is left: another call has no room, a put still has 1,200.
  assert.throws(() => go(sided(call(W("c"), "c2", 1, 0), false), v, reserve()), refused("capacity"));
  go(sided(put(W("d"), "p2", 0.0003, 1_200), true), v, reserve());
  assert.throws(() => go(sided(put(W("e"), "p3", 0.0003, 1), true), v, reserve()), refused("capacity"));
});

test("a held quote past its deadline frees the call's room again", () => {
  const v = view({ makerUsdcFree: USDC(2_000) });
  go(sided(put(W("a"), "p", 0.0003, 100, T + 20), true), v, reserve());
  assert.throws(() => go(sided(call(W("b"), "c", 500, 0), false), v, reserve()), refused("capacity"));
  // A read of a block past the put quote's deadline: it can no longer land.
  go(sided(call(W("b"), "c", 500, 0, T + 50), false), view({ makerUsdcFree: USDC(2_000), at: T + 21 }), reserve(), NOW + 21_000);
});

test("without a reserve the floor alone applies to calls, as before", () => {
  const v = view({ makerUsdcFree: USDC(2_000) });
  go(sided(call(W("a"), "c", 1_740, 10), false), v, limits({ maxOpen: undefined })); // 250 left
  _resetHolds();
  go(sided(call(W("a"), "c", 1_740, 10), false), v, reserve({ putReserveUsdc: 0n }));
});

test("a missing or inconsistent side cannot skip the reserve", () => {
  const v = view({ makerUsdcFree: USDC(2_000) });
  // No side at all: held to the call's rule.
  assert.throws(() => go(call(W("a"), "c", 590, 10), v, reserve()), refused("capacity"));
  assert.throws(() => go({ ...call(W("a"), "c", 590, 10), isPut: undefined }, v, reserve()), refused("capacity"));
  assert.throws(() => go({ ...call(W("a"), "c", 590, 10), isPut: "true" }, v, reserve()), refused("capacity"));
  // Says put but reserves no BTC, as a call: still held to the call's rule.
  assert.throws(() => go(sided(call(W("a"), "c", 590, 10), true), v, reserve()), refused("capacity"));
  // A real put with the same USDC need passes: the reserve is for it.
  go(sided(put(W("b"), "p", 0.0003, 600), true), v, reserve());
});

test("the team's unheld calls leave the floor plus the reserve; its puts and a zero reserve are as before", () => {
  const l = { floorUsdc: USDC(250), putReserveUsdc: USDC(1_200) };
  const free = USDC(2_000);
  const teamCall = (usdc) => ({ isPut: false, btc: 0n, usdc: USDC(usdc) });
  // 2,000 free: a call may take 550 (leaves 1,450), not 550.000001.
  assert.equal(teamReserveRefusal(teamCall(550), free, 0n, l), null);
  assert.match(teamReserveRefusal({ ...teamCall(550), usdc: USDC(550) + 1n }, free, 0n, l), /put premiums/);
  // Held quotes of both sides count: a held 300 leaves the call 250.
  assert.equal(teamReserveRefusal(teamCall(250), free, USDC(300), l), null);
  assert.notEqual(teamReserveRefusal(teamCall(251), free, USDC(300), l), null);
  // A missing or inconsistent side is a call.
  assert.notEqual(teamReserveRefusal({ btc: 0n, usdc: USDC(600) }, free, 0n, l), null);
  assert.notEqual(teamReserveRefusal({ isPut: "true", btc: 0n, usdc: USDC(600) }, free, 0n, l), null);
  assert.notEqual(teamReserveRefusal({ isPut: true, btc: 0n, usdc: USDC(600) }, free, 0n, l), null);
  // The team keeps its privileges: a put is never refused here, even below the floor,
  assert.equal(teamReserveRefusal({ isPut: true, btc: BTC(0.01), usdc: USDC(1_990) }, free, 0n, l), null);
  // and with no reserve a call may use the floor as before.
  assert.equal(teamReserveRefusal(teamCall(1_990), free, 0n, { floorUsdc: USDC(250) }), null);
  assert.equal(teamReserveRefusal(teamCall(1_990), free, 0n, { ...l, putReserveUsdc: 0n }), null);
});

test("reserveFor spares only a real put", () => {
  const r = USDC(1_200);
  assert.equal(reserveFor({ isPut: true, btc: 1n }, r), 0n);
  for (const a of [{ isPut: false, btc: 0n }, { btc: 0n }, { isPut: true, btc: 0n }, { isPut: "true", btc: 1n }, { isPut: 1, btc: 1n }]) {
    assert.equal(reserveFor(a, r), r);
  }
  assert.equal(reserveFor({ isPut: false, btc: 0n }, undefined), 0n);
});

// The public's limits (access.ts holdLimits): no wallet limit, two live slots, the wallet cap.
const publicLimits = (over = {}) => limits({ maxOpen: undefined, floorUsdc: 0n, shareAfter: 2, walletCapUsdc: USDC(2_000), ...over });
const deep = (over = {}) => view({ makerUsdcFree: USDC(1_000_000), ...over });

test("quotes someone else asks for in a wallet's name cannot use up its cap", () => {
  const w = W("a");
  // A stranger holds the whole cap for this wallet; the wallet's own question still gets a quote.
  const theirs = go(call(w, "stranger", 2_000, 1), deep(), publicLimits());
  const own = go(call(w, "own", 2_000, 1), deep(), publicLimits());
  assert.equal(own.nonce, theirs.nonce, "one nonce: only one of the two can land, so the cap holds");
  assert.equal(own.shared, true);
  assert.equal(walletStanding(w, deep(), USDC(2_000), NOW, undefined, MAKER, true).roomUsdc, USDC(2_000));
  // Open positions still count: nothing is shared past the cap itself.
  assert.throws(() => go(call(w, "more", 2_000, 1), deep({ writerOpenNotional: USDC(1) }), publicLimits()), refused("wallet_cap"));
});

test("a public wallet holds the maker's room on two nonces at most", () => {
  const w = W("a");
  const asked = Array.from({ length: 30 }, (_, i) => go(call(w, `q${i}`, 100, 1), deep(), publicLimits()));
  assert.equal(new Set(asked.map((a) => a.nonce)).size, 2);
  assert.deepEqual(asked.slice(0, 3).map((a) => a.shared), [false, false, true]);
  assert.equal(heldNeed(MAKER, NOW).usdc, USDC(202));
  // A question asked again: its nonce is another's too, or its own alone.
  assert.equal(go(call(w, "q0", 100, 1), deep(), publicLimits()).shared, true);
  assert.equal(go(call(W("b"), "q0", 100, 1), deep(), publicLimits()).shared, false);
  assert.equal(go(call(W("b"), "q0", 100, 1), deep(), publicLimits()).shared, false);
});

test("held quotes count against the open-interest cap, and a landed one is counted once", () => {
  const oi = publicLimits({ maxTotalNotional: USDC(10_000) });
  const v = deep({ totalOpenNotional: USDC(7_000) });
  const first = go(call(W("a"), "A", 2_000, 1), v, oi);
  assert.throws(() => go(call(W("b"), "B", 1_500, 1), v, oi), (e) => refused("capacity")(e) && /open-interest/.test(e.message));
  go(call(W("b"), "B", 1_000, 1), v, oi);
  release(first.id);
  go(call(W("c"), "C", 2_000, 1), v, oi);
  assert.equal(heldNotional(NOW), USDC(3_000));
});
