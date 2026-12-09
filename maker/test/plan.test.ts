/**
 * The maker's order budget (maker/src/plan.ts): near level 1 first, then near
 * level 2, then the far series; only orders in the maker's durable records
 * (journal.ts) are cancelled, never by size; rejected quotes wait a growing
 * delay and keep their place in the budget.
 *
 *   cd maker && pnpm test        (node --test "test/*.test.ts")
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { KEEP_MS, OrderJournal, ownership, parseAdoptList } from "../src/journal.ts";

import {
  DRIFT,
  RETRY,
  GapLog,
  RetryBook,
  collateralLine,
  ladderBudget,
  nearRanks,
  plan,
  slotKey,
  statusReport,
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
/** Nonces the tests treat as recorded in the maker's journal: every order made with tag "auto". */
const journaled = new Set<string>();
const owns = (o: OpenOrder) => journaled.has(o.nonce) && !!o.client_order_id?.startsWith("mk.");
function order(instrument: string, direction: "buy" | "sell", lots: number, price: number, tag: string | null = "auto", extra: Partial<OpenOrder> = {}): OpenOrder {
  const nonce = String(++n);
  const kind = lots === 5 ? "L1" : lots === 10 ? "L2" : "P1";
  if (tag === "auto") journaled.add(nonce);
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
  return { instruments, tickers: tickers(instruments), open: [], p1: new Set<string>(), budget: 96, retry: new RetryBook(), now: 1_000_000, owns, ...over };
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
    const untaggedFar = order(name(E1, 61_000, true), "sell", 10, 1120, null);
    const manual = order(name(E1, 50_000, true), "buy", 2, 900, null);
    const viaWallet = order(name(E1, 50_000, true), "buy", 5, 900, null, { signed_by: "account" });
    const foreignTag = order(name(E1, 50_000, true), "buy", 5, 900, "my-bot-1");
    const open = [far, untaggedFar, manual, viaWallet, foreignTag];
    assert.equal(ladderBudget(open, new Set(), 100, 4, owns), 92);
    const p = plan(base({ open, budget: ladderBudget(open, new Set(), 100, 4, owns) }));
    assert.deepEqual(p.cancels.map((c) => c.order), [far]);
    assert.equal(p.places.length, 92);
  });

  test("P1 series are left out, and their quotes come off the budget", () => {
    const p1 = new Set([name(E1, 50_000, true)]);
    const p1Orders = [order(name(E1, 50_000, true), "sell", 1, 1000), order(name(E1, 50_000, true), "buy", 3, 900)];
    assert.equal(ladderBudget(p1Orders, p1, 100, 4, owns), 94);
    assert.equal(ladderBudget([], new Set([...p1, "x"]), 100, 4, owns), 92);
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

  test("slots of a series no longer listed are forgotten", () => {
    const retry = new RetryBook();
    retry.fail(slotKey("BTC-20261204-50000-C", "bid", 1), "x", 1000, 0);
    plan(base({ retry }));
    assert.equal(retry.entries.size, 0);
  });

  test("a balance rejection keeps its wait when the mark moves; a price rejection does not", () => {
    const retry = new RetryBook();
    const key = slotKey(name(E1, 50_000, true), "ask", 1);
    retry.fail(key, "insufficient_balance", 1000, 0);
    assert.ok(retry.waiting(key, 1100, 1), "10 % move: still waiting");
    assert.ok(retry.waiting(key, 900, 1), "10 % the other way: still waiting");
    assert.equal(retry.waiting(key, 1000, 15_000), null, "free again after its 15 s");
    retry.fail(key, "price_band", 1000, 0);
    assert.equal(retry.waiting(key, 1100, 1), null);
  });

  test("once parked, a slot is tried every 15 min, not with a new 15 s, 30 s, … series", () => {
    const retry = new RetryBook();
    const key = slotKey(name(E1, 50_000, true), "ask", 1);
    let now = 0;
    const delays: number[] = [];
    for (let i = 0; i < RETRY.attempts + 3; i++) {
      const e = retry.fail(key, "insufficient_balance", 1000, now);
      delays.push(e.nextAt - now);
      now = e.nextAt;
    }
    assert.deepEqual(delays, [15_000, 30_000, 60_000, 120_000, RETRY.parkMs, RETRY.parkMs, RETRY.parkMs, RETRY.parkMs]);
  });

  test("a slot that drops out of the budget and comes back keeps its count and its wait", () => {
    const retry = new RetryBook();
    const key = plan(base({ budget: 1 })).places[0].key;
    const t0 = 1_000_000;
    retry.fail(key, "insufficient_balance", 1000, t0 - 15_000);
    retry.fail(key, "insufficient_balance", 1000, t0);
    plan(base({ retry, now: t0 + 1_000, budget: 0 }));
    assert.equal(retry.entries.get(key)?.attempts, 2, "kept while out of the budget");
    const back = plan(base({ retry, now: t0 + 10_000, budget: 1 }));
    assert.equal(back.places.length, 0, "back in the budget, but its 30 s wait is not over");
    assert.ok(back.gaps.some((g) => g.includes("insufficient_balance, retry in 20s")));
    assert.equal(plan(base({ retry, now: t0 + 30_000, budget: 1 })).places[0]?.key, key);
    assert.equal(retry.fail(key, "insufficient_balance", 1000, t0 + 30_000).attempts, 3);
  });

  test("a waiting or parked slot keeps its place: no other slot is tried in it", () => {
    const retry = new RetryBook();
    const key = plan(base({ budget: 1 })).places[0].key;
    retry.fail(key, "insufficient_balance", 1000, 1_000_000);
    const p = plan(base({ retry, now: 1_000_001, budget: 1 }));
    assert.equal(p.places.length, 0);
    assert.equal(retry.entries.size, 1, "no second slot gets a retry entry of its own");
    for (let i = 1; i < RETRY.attempts; i++) retry.fail(key, "insufficient_balance", 1000, 1_000_000);
    assert.equal(retry.entries.get(key)?.parked, true);
    assert.equal(plan(base({ retry, now: 1_000_001, budget: 1 })).places.length, 0);
    assert.equal(retry.entries.size, 1);
  });

  test("37 min of balance rejections with the mark moving 6 % every round and the slot leaving the budget: 7 attempts", () => {
    // What the preview showed before this fix: 48 attempts on one slot in 37 min.
    const retry = new RetryBook();
    const key = plan(base({ budget: 1 })).places[0].key;
    let attempts = 0;
    for (let round = 0; round * 5 <= 37 * 60; round++) {
      const now = 1_000_000 + round * 5_000;
      const mark = round % 2 ? 1060 : 1000;
      const instruments = listing();
      const p = plan(base({ retry, now, budget: round % 3 === 2 ? 0 : 1, tickers: tickers(instruments, () => tick(mark)) }));
      for (const x of p.places) {
        assert.equal(x.key, key, "only the one slot is ever tried");
        attempts++;
        retry.fail(x.key, "insufficient_balance", x.mark, now);
      }
    }
    assert.equal(attempts, 7);
  });
});

describe("ownership", () => {
  test("manual 5- and 10-lot orders on the maker's account, at the maker's own prices, are never cancelled and count against the budget", () => {
    const k = name(E1, 50_000, true);
    // Exactly what the old maker would have quoted: same sizes, same prices, session-signed, untagged.
    const manual = [
      order(k, "buy", 5, 940, null),
      order(k, "sell", 5, 1060, null),
      order(k, "buy", 10, 880, null),
      order(k, "sell", 10, 1120, null),
      order(name(E2, 49_000, false), "buy", 5, 940, null, { signed_by: "account" }),
      order(name(E1, 60_000, true), "sell", 10, 1120, null),
    ];
    const budget = ladderBudget(manual, new Set(), 100, 4, owns);
    assert.equal(budget, 90);
    const p = plan(base({ open: manual, budget }));
    assert.deepEqual(p.cancels, [], "no manual order is cancelled");
    assert.equal(p.places.length, 90, "the maker quotes beside them, within what is left");
    assert.ok(p.places.some((x) => x.instrument.instrument_name === k && x.side === "bid" && x.level === 1), "its own quote goes next to the manual one");
  });

  test("an mk. tag the journal did not record is not enough", () => {
    const fake = order(name(E1, 50_000, true), "buy", 5, 940, "mk.L1.123");
    const p = plan(base({ open: [fake] }));
    assert.deepEqual(p.cancels, []);
    assert.equal(ladderBudget([fake], new Set(), 100, 4, owns), 95);
  });

  test("an old maker order is the maker's only when the operator lists its nonce", () => {
    const dir = mkdtempSync(join(tmpdir(), "mk-journal-"));
    const j = new OrderJournal(join(dir, "orders.jsonl"), "0xAbC");
    const old = order(name(E1, 50_000, true), "buy", 5, 940, null);
    const manual = order(name(E1, 50_000, true), "buy", 5, 940, null);
    const ownsWith = ownership(j, parseAdoptList(` ${old.nonce}, `));
    assert.equal(ownsWith(old), true);
    assert.equal(ownsWith(manual), false);
    const p = plan(base({ open: [old, manual], owns: ownsWith, budget: ladderBudget([old, manual], new Set(), 100, 4, ownsWith) }));
    assert.deepEqual(p.cancels.map((c) => [c.order, c.why]), [[old, "not a ladder order"]], "replaced by a tagged order");
    assert.equal(p.places.length, 95);
    assert.throws(() => parseAdoptList("123,12a"), /"12a" is not an order nonce/);
    assert.equal(parseAdoptList(undefined).size, 0);
  });
});

describe("same account", () => {
  test("a maker quote that would trade with an order on the account that is not the maker's is left out, with the reason", () => {
    const k = name(E1, 50_000, true);
    const manualSell = order(k, "sell", 10, 900, null); // under the maker's bids (940, 880 at mark 1000)
    const manualBuy = order(name(E1, 50_000, false), "buy", 5, 1100, null); // over the maker's level-1 ask (1060)
    const p = plan(base({ open: [manualSell, manualBuy], budget: 200 }));
    const at = (inst: string, side: string) => p.places.filter((x) => x.instrument.instrument_name === inst && x.side === side).map((x) => x.price);
    assert.deepEqual(at(k, "bid"), [880], "the 940 bid would fill the 900 sell; 880 does not");
    assert.deepEqual(at(name(E1, 50_000, false), "ask"), [1120], "the 1060 ask would fill the 1100 buy; 1120 does not");
    assert.ok(p.gaps.includes(`${k} (near) one-sided: bid: bid 940 would trade with order ${manualSell.nonce} (sell @ 900) on the same account`));
    assert.deepEqual(p.cancels, []);
  });

  test("the maker's own orders do not block its quotes", () => {
    const own = order(name(E1, 50_000, true), "sell", 5, 900);
    const p = plan(base({ open: [own], budget: 200 }));
    assert.ok(p.places.some((x) => x.instrument.instrument_name === name(E1, 50_000, true) && x.side === "bid" && x.price === 940));
  });
});

describe("journal", () => {
  test("orders recorded before a restart are recognised after it, by nonce and tag", () => {
    const dir = mkdtempSync(join(tmpdir(), "mk-journal-"));
    const file = join(dir, "sub", "orders.jsonl");
    const now = 1_800_000_000_000;
    const a = new OrderJournal(file, "0xAbC", now);
    a.record(111n, "mk.L1.111", "BTC-20261211-50000-C", now);
    a.record(222n, "mk.L2.222", "BTC-20261211-50000-C", now);

    // A new process opens the same file.
    const b = new OrderJournal(file, "0xabc", now + 60_000);
    assert.equal(b.size, 2);
    assert.equal(b.has({ nonce: "111", client_order_id: "mk.L1.111" }), true);
    assert.equal(b.has({ nonce: "222", client_order_id: "mk.L2.222" }), true);
    assert.equal(b.has({ nonce: "111", client_order_id: "mk.L2.111" }), false, "a different tag on the same nonce");
    assert.equal(b.has({ nonce: "111", client_order_id: null }), false);
    assert.equal(b.has({ nonce: "333", client_order_id: "mk.L1.333" }), false, "a tag alone");
    assert.equal(new OrderJournal(file, "0xdef", now).size, 0, "another account's file entries do not count");
  });

  test("old entries and a line cut short by a crash are dropped; later records still read back", () => {
    const dir = mkdtempSync(join(tmpdir(), "mk-journal-"));
    const file = join(dir, "orders.jsonl");
    const now = 1_800_000_000_000;
    const line = (nonce: string, at: number) => JSON.stringify({ account: "0xabc", nonce, tag: `mk.L1.${nonce}`, instrument: "x", at }) + "\n";
    writeFileSync(file, line("1", now - KEEP_MS - 1) + line("2", now - 1000));
    appendFileSync(file, '{"account":"0xabc","nonce":"3","ta');
    const j = new OrderJournal(file, "0xabc", now);
    assert.equal(j.size, 1);
    assert.equal(j.skipped, 1);
    assert.equal(readFileSync(file, "utf8"), line("2", now - 1000), "compacted on open");
    j.record(4n, "mk.L1.4", "x", now);
    const k = new OrderJournal(file, "0xabc", now);
    assert.deepEqual([k.has({ nonce: "2", client_order_id: "mk.L1.2" }), k.has({ nonce: "4", client_order_id: "mk.L1.4" })], [true, true]);
  });
});

describe("status", () => {
  test("counts by owner, near series on both sides per expiry, and the reason for each that is not", () => {
    const a = name(E1, 50_000, true);
    const b = name(E1, 50_000, false);
    const c = name(E2, 50_000, true);
    const open = [
      order(a, "buy", 5, 940),
      order(a, "sell", 5, 1060),
      order(b, "buy", 5, 940),
      order(name(E1, 50_000, true), "sell", 10, 2000, null), // left alone
      order("BTC-P1", "sell", 1, 1000, null),
    ];
    const lines = statusReport({
      open,
      owns,
      p1: new Set(["BTC-P1"]),
      near: [a, b, c],
      expiryOf: new Map([[a, E1], [b, E1], [c, E2]]),
      gaps: [`${b} (near) one-sided: ask: insufficient_balance, retry in 30s`, `${c} (near) no quotes: bid: order budget; ask: order budget`, `x (far) no quotes: bid: order budget; ask: order budget`],
      budget: 90,
      maxOrders: 100,
    });
    assert.deepEqual(lines, [
      "status: 5 of 100 open orders on the account: 3 ladder (budget 90), 1 P1, 1 left alone",
      "status: near series quoted on both sides: 1 of 3 (2026-12-11 1/2, 2026-12-18 0/1)",
      `status:   ${b} bid only: one-sided: ask: insufficient_balance, retry in 30s`,
      `status:   ${c} no quotes: no quotes: bid: order budget; ask: order budget`,
      "status: 1 far series not fully quoted (see the quote gap lines)",
    ]);
  });
});

test("gap lines are logged again only when their cause changes, not when prices move", () => {
  const log = new GapLog();
  const a = (bid: number, ask: number) => [
    `BTC-20261211-50000-P (near) one-sided: bid: bid ${bid} would trade with order 1796843133542343 (sell @ 1169) on the same account`,
    `BTC-20261218-48000-C (near) no quotes: bid: order budget; ask: ask ${ask} would trade with order 1796838063329270 (buy @ 3734) on the same account`,
  ];
  assert.deepEqual(log.update(a(1207, 3399)).added.length, 2);
  // Prices move with the mark: nothing new, nothing closed.
  assert.deepEqual(log.update(a(1215, 3405)), { added: [], closed: [] });
  // A retry's countdown is not a change either.
  log.update([...a(1215, 3405), "BTC-20261211-50000-C (near) one-sided: ask: insufficient_balance, retry in 15s"]);
  assert.deepEqual(log.update([...a(1172, 3462), "BTC-20261211-50000-C (near) one-sided: ask: insufficient_balance, retry in 30s"]), { added: [], closed: [] });
  // A different blocking order, or a different cause, is logged.
  const other = "BTC-20261211-50000-P (near) one-sided: bid: bid 1189 would trade with order 1796843133542999 (sell @ 1169) on the same account";
  assert.deepEqual(log.update([other, a(0, 3462)[1]]), { added: [other], closed: ["BTC-20261211-50000-C"] });
  const budget = "BTC-20261211-50000-P (near) one-sided: ask: order budget";
  assert.deepEqual(log.update([budget, a(0, 3462)[1]]).added, [budget]);
  // Closed only when the series has no gap at all.
  assert.deepEqual(log.update([]), { added: [], closed: ["BTC-20261211-50000-P", "BTC-20261218-48000-C"] });
});

describe("collateral status line", () => {
  test("labels each figure by what the matcher counts in it", () => {
    assert.equal(
      collateralLine({ ok: true, value: { currency: "tUSDC", balance: "5000.000000", locked: "1200.000000", reserve: "3700.500000", free: "99.500000", pending_credit: "0.000000" } }),
      "status: collateral (tUSDC, as the matcher counts it): balance 5000.000000 deposited in clearing; locked 1200.000000 by open short positions; reserve 3700.500000 held for open orders and pending fills; free 99.500000 left for new orders",
    );
    assert.match(collateralLine({ ok: true, value: { balance: "10.000000", locked: "0.000000", reserve: "12.000000", free: "-2.000000" } }), /free -2\.000000 left/);
  });

  test("a failed or malformed read shows no figures", () => {
    assert.equal(collateralLine({ ok: false, error: "fetch failed" }), "status: collateral: not read this time (fetch failed); no figures shown");
    for (const value of [null, {}, { balance: "1.0", locked: "0", reserve: "0" }, { balance: "x", locked: "0", reserve: "0", free: "0" }, { balance: 1, locked: "0", reserve: "0", free: "0" }])
      assert.equal(collateralLine({ ok: true, value }), "status: collateral: not read this time (unexpected answer from private/get_balance); no figures shown");
    assert.ok(collateralLine({ ok: false, error: "e".repeat(500) }).length < 200);
  });
});
