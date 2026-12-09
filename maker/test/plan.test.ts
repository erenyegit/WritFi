/**
 * The maker's order budget (maker/src/plan.ts): near level 1 first, then near
 * level 2, then the far series; only the maker's own orders are cancelled;
 * rejected quotes wait a growing delay and keep their place in the budget.
 *
 *   cd maker && pnpm test        (node --test "test/*.test.ts")
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DRIFT,
  RETRY,
  RetryBook,
  isMakerOrder,
  ladderBudget,
  nearRanks,
  plan,
  slotKey,
  tagFor,
  type Instrument,
  type OpenOrder,
  type Ticker,
} from "../src/plan.ts";

const E1 = 1796976000; // Fri Dec 11 2026, 08:00 UTC
const E2 = 1797580800; // Fri Dec 18 2026, 08:00 UTC
const INDEX = 49_600;
const name = (e: number, k: number, call: boolean) => `BTC-${e === E1 ? "20261211" : "20261218"}-${k}-${call ? "C" : "P"}`;

/** Two expiries of 47k–53k (the near window at 49,600), plus 58k–62k on Dec 11. */
function listing() {
  const out: Instrument[] = [];
  let id = 1;
  const add = (e: number, k: number) => {
    for (const call of [true, false]) out.push({ instrument_name: name(e, k, call), series_id: id++, strike: k, expiry: e, option_type: call ? "call" : "put" });
  };
  for (const e of [E1, E2]) for (let k = 47_000; k <= 53_000; k += 1000) add(e, k);
  for (let k = 58_000; k <= 62_000; k += 1000) add(E1, k);
  return out;
}
const tick = (mark: number, over: Partial<Ticker> = {}): Ticker => ({
  mark_price: mark,
  mark_status: "ok",
  index_price: INDEX,
  band: { floor: Math.ceil(mark * 0.5), cap: mark * 5 },
  ...over,
});
function tickers(list: Instrument[], f: (i: Instrument) => Ticker = () => tick(1000)) {
  return new Map(list.map((i) => [i.instrument_name, f(i)]));
}
let n = 0;
function order(instrument: string, direction: "buy" | "sell", lots: number, price: number, tag: string | null = "auto", extra: Partial<OpenOrder> = {}): OpenOrder {
  const nonce = String(++n);
  const kind = lots === 5 ? "L1" : lots === 10 ? "L2" : "P1";
  return {
    instrument_name: instrument,
    direction,
    amount_lots: lots,
    filled_lots: 0,
    pending_lots: 0,
    limit_price: price,
    nonce,
    signed_by: "session",
    client_order_id: tag === "auto" ? tagFor(kind, nonce) : tag,
    ...extra,
  };
}
const base = (over: Partial<Parameters<typeof plan>[0]> = {}) => {
  const instruments = listing();
  return { instruments, tickers: tickers(instruments), open: [], p1: new Set<string>(), budget: 96, retry: new RetryBook(), now: 1_000_000, ...over };
};

describe("near window", () => {
  test("the 7 strikes closest to the index, the lower one first on a tie", () => {
    const r = nearRanks([47_000, 48_000, 49_000, 50_000, 51_000, 52_000, 53_000, 58_000, 60_000], INDEX);
    assert.deepEqual([...r.keys()], [50_000, 49_000, 51_000, 48_000, 52_000, 47_000, 53_000]);
    assert.deepEqual([...nearRanks([49_000, 50_000], 49_500, 1).keys()], [49_000]);
    assert.equal(nearRanks([1, 2], null).size, 0);
  });
});

describe("budget", () => {
  test("28 near series: every level-1 bid and ask first, level 2 for the closest strikes across both expiries, nothing far", () => {
    const p = plan(base());
    assert.equal(p.places.length, 96);
    const l1 = p.places.filter((x) => x.level === 1);
    assert.equal(l1.length, 56, "both sides of level 1 on all 28 near series");
    assert.ok(p.places.slice(0, 56).every((x) => x.level === 1), "level 1 comes before any level 2");
    assert.ok(p.places.every((x) => x.instrument.strike <= 53_000), "no far series while the budget is short");
    const l2 = p.places.filter((x) => x.level === 2);
    assert.equal(l2.length, 40);
    // 40 level-2 orders = 20 series: ranks 0–4 (50k, 49k, 51k, 48k, 52k) on both expiries, calls and puts.
    assert.deepEqual([...new Set(l2.map((x) => x.instrument.strike))].sort(), [48_000, 49_000, 50_000, 51_000, 52_000]);
    assert.deepEqual([...new Set(l2.map((x) => x.instrument.expiry))].sort(), [E1, E2]);
    const gaps = p.gaps.filter((g) => g.includes("(near)"));
    assert.deepEqual(gaps, [], "no near series one-sided at level 1");
    assert.ok(p.gaps.some((g) => g.startsWith(name(E1, 60_000, false)) && g.includes("no quotes") && g.includes("order budget")));
  });

  test("prices are mark ± 6 % (5 lots) and ± 12 % (10 lots)", () => {
    const p = plan(base({ budget: 4 }));
    assert.deepEqual(
      p.places.map((x) => [x.side, x.level, x.lots, x.price]),
      [
        ["bid", 1, 5, 940],
        ["ask", 1, 5, 1060],
        ["bid", 1, 5, 940],
        ["ask", 1, 5, 1060],
      ],
    );
    assert.equal(plan(base({ budget: 200 })).places.filter((x) => x.level === 2 && x.side === "ask")[0].price, 1120);
  });

  test("far orders are cancelled to make room; orders that are not the maker's are never touched and count against the budget", () => {
    const far = order(name(E1, 60_000, false), "buy", 5, 940);
    const legacyFar = order(name(E1, 61_000, true), "sell", 10, 1120, null);
    const manual = order(name(E1, 50_000, true), "buy", 2, 900, null);
    const viaWallet = order(name(E1, 50_000, true), "buy", 5, 900, null, { signed_by: "account" });
    const foreignTag = order(name(E1, 50_000, true), "buy", 5, 900, "my-bot-1");
    const open = [far, legacyFar, manual, viaWallet, foreignTag];
    assert.equal(ladderBudget(open, new Set(), 100, 4), 93);
    const p = plan(base({ open, budget: ladderBudget(open, new Set(), 100, 4) }));
    const cancelled = p.cancels.map((c) => c.order);
    assert.ok(cancelled.includes(far) && cancelled.includes(legacyFar));
    for (const o of [manual, viaWallet, foreignTag]) assert.ok(!cancelled.includes(o), "not the maker's");
    assert.equal(p.places.length, 93);
  });

  test("P1 series are left out, and their quotes come off the budget", () => {
    const p1 = new Set([name(E1, 50_000, true)]);
    const p1Orders = [order(name(E1, 50_000, true), "sell", 1, 1000), order(name(E1, 50_000, true), "buy", 3, 900)];
    assert.equal(ladderBudget(p1Orders, p1, 100, 4), 94);
    assert.equal(ladderBudget([], new Set([...p1, "x"]), 100, 4), 92);
    const p = plan(base({ p1, open: p1Orders }));
    assert.ok(!p.places.some((x) => x.instrument.instrument_name === name(E1, 50_000, true)));
    assert.deepEqual(p.cancels, []);
  });
});

describe("own orders", () => {
  test("a quote near its target stays; one a mark move pushed away is replaced; extras are cancelled", () => {
    const k = name(E1, 50_000, true);
    const keep = order(k, "buy", 5, 945);
    const dup = order(k, "buy", 5, 940);
    const moved = order(k, "sell", 5, 1060 + DRIFT * 1000 + 1);
    const p = plan(base({ open: [keep, dup, moved] }));
    const cancelled = p.cancels.map((c) => c.order);
    assert.ok(!cancelled.includes(keep));
    assert.ok(cancelled.includes(dup) && cancelled.includes(moved));
    const here = p.places.filter((x) => x.instrument.instrument_name === k && x.level === 1);
    assert.deepEqual(here.map((x) => x.side), ["ask"], "only the replaced ask is placed again");
    assert.equal(p.places.length, 95, "the kept bid uses one of the 96");
  });

  test("a mostly filled quote is topped up", () => {
    const k = name(E1, 50_000, true);
    const o = order(k, "buy", 5, 940, "auto", { filled_lots: 3 });
    const p = plan(base({ open: [o] }));
    assert.ok(p.cancels.some((c) => c.order === o));
    assert.ok(p.places.some((x) => x.instrument.instrument_name === k && x.side === "bid" && x.level === 1));
  });

  test("an invalid mark pulls the maker's quotes on that series and says why", () => {
    const k = name(E2, 49_000, false);
    const instruments = listing();
    const t = tickers(instruments, (i) => (i.instrument_name === k ? tick(0, { mark_price: null, mark_status: "stale", band: null }) : tick(1000)));
    const o = order(k, "sell", 5, 1060);
    const p = plan(base({ instruments, tickers: t, open: [o] }));
    assert.deepEqual(p.cancels.map((c) => [c.order, c.why]), [[o, "mark stale"]]);
    assert.ok(p.gaps.some((g) => g === `${k} (near) no quotes: bid: mark stale; ask: mark stale`));
  });

  test("a bid under the band floor leaves the series one-sided, with the reason", () => {
    const k = name(E1, 53_000, true);
    const instruments = listing();
    const t = tickers(instruments, (i) => (i.instrument_name === k ? tick(1000, { band: { floor: 945, cap: 5000 } }) : tick(1000)));
    const p = plan(base({ instruments, tickers: t, budget: 200 }));
    assert.ok(p.places.some((x) => x.instrument.instrument_name === k && x.side === "ask" && x.level === 1));
    assert.ok(!p.places.some((x) => x.instrument.instrument_name === k && x.side === "bid"));
    assert.ok(p.gaps.includes(`${k} (near) one-sided: bid: bid 940 below the band floor 945`));
  });
});

describe("retries", () => {
  test("a rejected quote waits 15 s, 30 s, … and is parked after 5 failures; it keeps its budget place meanwhile", () => {
    const retry = new RetryBook();
    const k = name(E1, 50_000, true);
    const key = slotKey(k, "ask", 1);
    let now = 1_000_000;
    const delays: number[] = [];
    for (let i = 0; i < RETRY.attempts; i++) {
      const e = retry.fail(key, "insufficient_balance", 1000, now);
      delays.push(e.nextAt - now);
      now = e.nextAt;
    }
    assert.deepEqual(delays, [15_000, 30_000, 60_000, 120_000, RETRY.parkMs]);
    assert.equal(retry.entries.get(key)!.parked, true);

    const p = plan(base({ retry, now: now - 1, budget: 56 }));
    assert.ok(!p.places.some((x) => x.key === key), "not tried while parked");
    assert.equal(p.places.length, 55, "the parked slot still holds its place: no far order takes it");
    assert.ok(p.gaps.some((g) => g.startsWith(`${k} (near) one-sided: ask: insufficient_balance, parked in`)));

    const later = plan(base({ retry, now, budget: 56 }));
    assert.ok(later.places.some((x) => x.key === key), "tried again once the park ends");
  });

  test("a mark move of 5 % clears the wait, and a success forgets the failures", () => {
    const retry = new RetryBook();
    const key = slotKey(name(E1, 50_000, true), "bid", 1);
    retry.fail(key, "price_band", 1000, 0);
    assert.ok(retry.waiting(key, 1049, 1));
    assert.equal(retry.waiting(key, 1050, 1), null);
    retry.fail(key, "price_band", 1000, 0);
    retry.ok(key);
    assert.equal(retry.waiting(key, 1000, 1), null);
    assert.equal(retry.fail(key, "price_band", 1000, 0).attempts, 1);
  });

  test("slots no longer planned are forgotten", () => {
    const retry = new RetryBook();
    retry.fail(slotKey("BTC-20261204-50000-C", "bid", 1), "x", 1000, 0);
    plan(base({ retry }));
    assert.equal(retry.entries.size, 0);
  });
});

describe("ownership", () => {
  test("tagged mk.* or an untagged session 5/10-lot order is the maker's; anything else is not", () => {
    assert.equal(isMakerOrder(order("a", "buy", 7, 1, "mk.L1.9")), true);
    assert.equal(isMakerOrder(order("a", "buy", 5, 1, null)), true);
    assert.equal(isMakerOrder(order("a", "buy", 3, 1, null)), false);
    assert.equal(isMakerOrder(order("a", "buy", 5, 1, null, { signed_by: "account" })), false);
    assert.equal(isMakerOrder(order("a", "buy", 5, 1, "ui-1")), false);
  });
});
