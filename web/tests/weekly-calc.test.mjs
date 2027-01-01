// node --test web/tests
//
// The weekly path's rules and sums (lib/early/weekly.ts, weeklyCalc.ts), with
// no database: the calendar, the 72 hours, the steps, the shares of a limit and
// the inviter's part. The limits here are made up for the tests.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import "./store-harness.mjs";

const w = await import("../lib/early/weekly.ts");
const c = await import("../lib/early/weeklyCalc.ts");

const WEEK = "2027-01-15";
const FIX = Date.UTC(2027, 0, 15, 8) / 1000;
const H = 3600;
const DAY = 24 * H;
const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const carried = (hoursBefore = 100) => ({ openedAt: FIX - hoursBefore * H, ended: "settled" });
const wallet = (n, over = {}) => ({
  address: addr(n), positions: [carried()], visits: [], learned: false, team: false, blocked: false, standing: "proven", source: "path_b", oldX: false, joined: "2026-10-02", before: 0, hadStart: false, hit: null, ...over,
});
/** On no list, with an X account that counts. */
const X = { standing: "unproven", source: null, oldX: true };
const NO_LIMIT = { pool: 1_000_000, caps: {} };
const one = (over, limits = NO_LIMIT) => c.workOut(WEEK, [wallet(1, over)], limits, true)[0];
const granted = (r) => r.week + r.bonus;

test("calendar: a week is its Friday, from Saturday 00:00 to the end of Friday, UTC", () => {
  assert.equal(w.expiryOf(WEEK), FIX);
  assert.equal(w.opensAt(WEEK), Date.UTC(2027, 0, 9) / 1000);
  assert.equal(w.closesAt(WEEK), Date.UTC(2027, 0, 16) / 1000);
  assert.equal(w.openBy(WEEK), FIX - 72 * H);
  assert.equal(w.weekAt(w.opensAt(WEEK)), WEEK);
  assert.equal(w.weekAt(w.opensAt(WEEK) - 1), "2027-01-08");
  assert.equal(w.weekAt(FIX), WEEK);
  assert.equal(w.weekAt(w.closesAt(WEEK) - 1), WEEK, "after the fixing it is still that week");
  assert.equal(w.weekAt(w.closesAt(WEEK)), "2027-01-22");
  for (let d = 0; d < 400; d++) {
    const at = Date.UTC(2026, 10, 1) / 1000 + d * DAY + 1234;
    const week = w.weekAt(at);
    assert.ok(w.isWeek(week) && at >= w.opensAt(week) && at < w.closesAt(week), week);
  }
  assert.equal(w.shiftWeek("2026-12-25", 1), "2027-01-01");
  for (const bad of ["2027-01-14", "2027-1-15", "2027-02-30", "", null, 5, "2027-01-15 "]) assert.equal(w.isWeek(bad), false, String(bad));
});

test("72 hours: opened exactly then counts, a second later does not", () => {
  assert.equal(one({ positions: [{ openedAt: FIX - 72 * H, ended: "settled" }] }).complete, true);
  const late = one({ positions: [{ openedAt: FIX - 72 * H + 1, ended: "settled" }], learned: true, visits: [WEEK] });
  assert.deepEqual([late.complete, granted(late), late.visit, late.learn], [false, 0, 0, 0]);
});

test("a position given up before the fixing, or still open, completes nothing; another one carried does", () => {
  const closed = { openedAt: FIX - 100 * H, ended: "closed" };
  assert.equal(one({ positions: [closed], learned: true }).complete, false);
  assert.equal(one({ positions: [{ openedAt: FIX - 100 * H, ended: null }] }).complete, false);
  assert.equal(granted(one({ positions: [closed, carried(80)] })), 60);
});

test("steps: 60, 30 and 30, no more for more positions, and the 30s only with the option", () => {
  const opened = w.dayOf(FIX - 100 * H); // Monday
  assert.equal(granted(one({})), 60);
  assert.equal(granted(one({ learned: true })), 90);
  assert.equal(granted(one({ visits: ["2027-01-13"] })), 90);
  assert.equal(granted(one({ visits: ["2027-01-13", "2027-01-14", WEEK], learned: true, positions: [carried(), carried(110), carried(120)] })), 120);
  assert.equal(granted(one({ positions: [], visits: [WEEK], learned: true })), 0);
  assert.equal(one({ visits: [opened] }).visit, 0, "the day it was opened is not another day");
  assert.equal(one({ visits: [WEEK] }).visit, 30, "Friday's result counts");
  assert.equal(one({ visits: ["2027-01-16", "2027-01-08"] }).visit, 0, "a day outside the week belongs to another");
  // Opened a month ahead: only a visit in the week it expires.
  assert.equal(one({ positions: [carried(24 * 20)], visits: ["2027-01-02"] }).visit, 0);
  assert.equal(one({ positions: [carried(24 * 20)], visits: ["2027-01-09"] }).visit, 30);
});

test("the start bonus comes with the second completed week, not the first or the third", () => {
  assert.deepEqual([0, 1, 2, 3].map((before) => one({ before }).bonus), [0, 200, 0, 0]);
  assert.equal(one({ before: 1, positions: [] }).bonus, 0, "a week not completed is not the second");
  for (const before of [0, 1, 2, 3]) assert.equal(one({ before, hadStart: true }).bonus, 0, "credited the first position's WP before: never");
  // Four full weeks of a proven wallet come to 680.
  const full = (before) => granted(one({ before, learned: true, visits: [WEEK] }));
  assert.equal([0, 1, 2, 3].reduce((n, b) => n + full(b), 0), 680);
});

test("a wallet that earns nothing is granted nothing and takes no part of the pool", () => {
  const rows = c.workOut(WEEK, [wallet(1, { blocked: true, before: 1, learned: true, standing: "unproven" }), wallet(2, { standing: "unproven" })], { pool: 60, caps: {} }, true);
  assert.deepEqual(rows.map((r) => [r.complete, granted(r)]), [[false, 0], [true, 60]]);
});

test("unproven wallets share the pool in proportion, their start bonus inside it", () => {
  const few = [wallet(1, { standing: "unproven" }), wallet(2, { standing: "unproven", before: 1 })];
  assert.deepEqual(c.workOut(WEEK, few, { pool: 320, caps: {} }, true).map(granted), [60, 260], "all of it fits exactly");
  const half = c.workOut(WEEK, few, { pool: 160, caps: {} }, true);
  assert.deepEqual(half.map((r) => [r.week, r.bonus]), [[30, 0], [30, 100]]);
  // Proven wallets are not in it.
  const mixed = c.workOut(WEEK, [...few, wallet(3), wallet(4, { before: 1 })], { pool: 160, caps: {} }, true);
  assert.deepEqual(mixed.map(granted), [30, 130, 60, 260]);
});

test("a wallet marked for review: the pool's share meanwhile, what its own line would give beside it, and it waits", () => {
  const caps = { path_a: 90, early: 70, manual: 80, new_x: 100 };
  const seen = (over, limits = { pool: 45, caps }) => {
    const r = one({ standing: "review", source: null, learned: true, ...over }, limits);
    return [r.fund, r.standing, r.review, granted(r), r.ownWeek + r.ownBonus].join(" ");
  };
  for (const source of ["x_list", "path_b"]) assert.equal(seen({ source }), `${source} review marked 45 90`);
  assert.deepEqual([seen({ source: "path_a" }), seen({ source: "early" })], ["path_a review marked 45 90", "early review marked 45 70"]);
  // The same order as without the mark, so clearing it later gives what it would have had.
  assert.equal(seen({ source: "early", oldX: true, before: 2 }), "new_x review marked 45 90");
  // Nothing of its own to give back, also for one a person would have to let in: that is its own decision.
  for (const over of [{}, { source: "manual" }, { source: "early", caps: {} }]) assert.match(seen(over, { pool: 45, caps: over.caps ?? caps }), /^pool review marked 45 45$/);
  assert.equal(seen({ source: "x_list", hit: "k1" }), "x_list review k1 45 90", "the check's name for it comes first");
  assert.equal(one({ standing: "review", source: "early", positions: [] }).review, null);
  // With a reserve it takes nothing of its limit from the others.
  const rows = c.workOut(WEEK, [wallet(1, { source: "early" }), wallet(2, { source: "early", standing: "review" })], { pool: 50, caps: { early: 60 }, reviewReserve: 0 }, true);
  assert.deepEqual(rows.map((r) => [granted(r), r.ownWeek]), [[60, 60], [50, 60]]);
});

test("one of the team's own: a row that says so, no part of any limit, total or joining week, whatever else it is", () => {
  const others = [wallet(1, { standing: "unproven", source: null }), wallet(2, { source: "path_a" }), wallet(3, { standing: "unproven", source: null, joined: "2026-12-25" })];
  // Held as well, as the label makes them: still the team's, and no wallet that was stopped.
  const team = [{}, { source: "path_a" }, { standing: "unproven", source: null, joined: "2026-10-09" }, { standing: "review", source: "early", hit: "k" }, { blocked: true }, { ...X, before: 3 }].map((over, i) => wallet(10 + i, { learned: true, ...over, team: true }));
  const limits = { pool: 70, caps: { path_a: 40, new_x: 10, early: 10 }, reviewReserve: 0, poolBy: "joined" };
  const [alone, both] = [others, [...others, ...team]].map((l) => c.workOut(WEEK, l, limits, true));
  assert.deepEqual(both.slice(0, 3), alone);
  for (const r of both.slice(3)) assert.deepEqual([r.standing, r.source, r.fund, r.complete, r.blocked, r.review, granted(r), r.ownWeek + r.ownBonus], ["team", null, "team", false, false, null, 0, 0]);
  assert.deepEqual(c.totals(both), { ...c.totals(alone), team: 6 });
  assert.equal(c.isProven("team"), false);
});

test("a source's weekly limit holds for its own wallets only", () => {
  const rows = c.workOut(WEEK, [
    wallet(1, { source: "path_a" }), wallet(2, { source: "path_a", before: 1 }), wallet(3, { source: "x_list" }), wallet(4, { source: "manual" }), wallet(5, { source: "path_b" }),
  ], { pool: 0, caps: { path_a: 160, x_list: 10, manual: 100 } }, true);
  assert.deepEqual(rows.map(granted), [30, 130, 10, 60, 60]);
  const t = c.totals(rows);
  assert.deepEqual(t.by.path_a, { wallets: 2, asked: 320, granted: 160 });
  assert.equal(t.granted, 290);
});

test("shares: whole WP, the whole limit and never more, no one above what they asked, the same in any order", () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 300; round++) {
    const demands = Array.from({ length: 1 + rnd(60) }, (_, i) => ({ address: addr(i + 1), wp: [60, 90, 120, 260, 290, 320][rnd(6)] }));
    const sum = demands.reduce((n, d) => n + d.wp, 0);
    const limit = rnd(sum + 50);
    const got = c.share(WEEK, demands, limit);
    const total = [...got.values()].reduce((a, b) => a + b, 0);
    assert.equal(total, Math.min(sum, limit));
    for (const d of demands) {
      const g = got.get(d.address);
      assert.ok(Number.isInteger(g) && g >= 0 && g <= d.wp);
      assert.ok(Math.abs(g - (d.wp * Math.min(1, limit / sum))) < 1, "within one WP of the exact share");
    }
    const other = c.share(WEEK, [...demands].reverse(), limit);
    for (const [a, g] of got) assert.equal(other.get(a), g);
  }
  assert.deepEqual([...c.share(WEEK, [], 100)], []);
  // Fewer WP than wallets: some get one, none gets part of one.
  const many = Array.from({ length: 1000 }, (_, i) => ({ address: addr(i + 1), wp: 120 }));
  const ones = (week) => [...c.share(week, many, 300)].filter(([, g]) => g > 0).map(([a]) => a).sort();
  assert.equal(ones(WEEK).length, 300);
  assert.notDeepEqual(ones(WEEK), ones("2027-01-22"), "not the same wallets every week");
});

test("the week's rows do not depend on the order wallets come in, and a wallet comes once", () => {
  const list = Array.from({ length: 40 }, (_, i) => wallet(i + 1, { standing: i % 3 ? "unproven" : "proven", source: i % 3 ? null : "path_a", before: i % 4, learned: i % 2 === 0 }));
  const limits = { pool: 777, caps: { path_a: 501 } };
  const a = c.workOut(WEEK, list, limits, true);
  assert.deepEqual(c.workOut(WEEK, [...list].reverse(), limits, true), a);
  assert.equal(c.totals(a).by.pool.granted, 777);
  assert.equal(c.totals(a).by.path_a.granted, 501);
  assert.throws(() => c.workOut(WEEK, [wallet(1), wallet(1)], limits, true), /twice/);
});

test("the inviter's part: a tenth, rounded down, up to the season's limit", () => {
  assert.deepEqual([120, 90, 60, 9, 0].map((p) => c.referralShare(p, 0)), [12, 9, 6, 0, 0]);
  assert.deepEqual([[120, 487], [120, 488], [120, 495], [120, 500], [120, 900]].map(([p, u]) => c.referralShare(p, u)), [12, 12, 5, 0, 0]);
});

test("who pays: path A and a new X account share limits of their own, and without one the pool pays", () => {
  const both = { path_a: 1, new_x: 1 };
  const fund = (over, caps = both) => c.placeOf(wallet(1, over), caps).fund;
  for (const source of ["x_list", "path_b"]) assert.equal(fund({ source }, {}), source);
  assert.deepEqual([fund({ source: "manual" }, { manual: 1 }), fund({ source: "manual" }, {})], ["manual", "pool"]);
  assert.deepEqual([fund({ source: "path_a" }), fund({ source: "path_a" }, {})], ["path_a", "pool"]);
  assert.deepEqual([0, 1, 2].map((before) => fund({ ...X, before })), ["pool", "new_x", "new_x"]);
  assert.equal(fund({ ...X, before: 5 }, {}), "pool");
  assert.deepEqual([fund({ source: "early" }, { early: 1 }), fund({ source: "early" }), fund({ standing: "unproven", source: "early" }, { early: 1 })], ["early", "pool", "pool"]);
  assert.deepEqual(["pool", "early", "path_a", "new_x", "manual"].map(c.isProven), [false, false, true, true, true]);
  assert.equal(fund({ standing: "unproven", source: "x_list" }), "pool");
  assert.equal(fund({ standing: "proven", source: null }), "pool");
  // Its second week, bonus included, comes out of its own limit and leaves the pool alone.
  const rows = c.workOut(WEEK, [wallet(1, { ...X, before: 1 }), wallet(2, X), wallet(3, { standing: "unproven" })], { pool: 60, caps: { new_x: 130 } }, true);
  assert.deepEqual(rows.map(granted), [130, 30, 30]);
});

test("who pays a wallet for which more than one thing is true: the first line of the rule, and one fund a week", () => {
  const all = { path_a: 1, new_x: 1, manual: 1, early: 1 };
  const place = (standing, source, oldX, before, caps = all) => {
    const p = c.placeOf({ standing, source, oldX, before }, caps);
    return `${p.fund} ${p.standing}:${p.source}`;
  };
  // On the early list with an X account that counts: its first week as early, the others as new_x.
  assert.deepEqual([0, 1, 2].map((n) => place("proven", "early", true, n)), ["early proven:early", "new_x proven:new_x", "new_x proven:new_x"]);
  assert.equal(place("proven", "early", false, 3), "early proven:early");
  // On no list, the first week is the pool's.
  assert.deepEqual([0, 1].map((n) => place("unproven", null, true, n)), ["pool proven:new_x", "new_x proven:new_x"]);
  assert.equal(place("unproven", null, false, 4), "pool unproven:null");
  // An X account changes nothing for the lines above it.
  for (const source of ["x_list", "path_b", "manual", "path_a"]) for (const n of [0, 5]) assert.equal(place("proven", source, true, n), `${source} proven:${source}`);
  // Said by a person not to be proven: no X account and no list takes it out of the pool.
  for (const source of ["x_list", "path_a", "manual", "early"]) assert.equal(place("unproven", source, true, 5), `pool unproven:${source}`);
  // Still to be looked at: the line it would have, and marked.
  for (const source of ["x_list", "path_a"]) assert.equal(place("review", source, true, 5), `${source} review:${source}`);
  assert.deepEqual([place("review", "early", true, 0), place("review", "early", true, 5), place("review", "manual", true, 5), place("review", "manual", false, 5)], ["early review:early", "new_x review:new_x", "new_x review:new_x", "pool review:null"]);
  // A line without its limit is passed over.
  assert.equal(place("proven", "path_a", true, 5, { new_x: 1 }), "new_x proven:new_x");
  assert.equal(place("proven", "manual", false, 5, { new_x: 1 }), "pool proven:manual");
  assert.equal(place("proven", "early", true, 5, { early: 1 }), "early proven:early");
  assert.equal(place("proven", "early", true, 5, {}), "pool proven:early");
});

test("in review: granted out of the pool, its own fund's grant beside it, and no limit passed either way", () => {
  const list = [wallet(1, { hit: "k1", learned: true }), wallet(2, { source: "path_a", hit: "k1" }), wallet(3, { source: "path_a" }), wallet(4, { standing: "unproven" }), wallet(5, { standing: "unproven", hit: "k2" }), wallet(6, { hit: "k1", positions: [] })];
  const rows = c.workOut(WEEK, list, { pool: 135, caps: { path_a: 60 } }, true);
  assert.deepEqual(rows.map(granted), [45, 30, 30, 30, 30, 0]);
  assert.deepEqual(rows.map((r) => r.ownWeek + r.ownBonus), [90, 30, 30, 30, 30, 0]);
  assert.deepEqual(rows.map((r) => r.review), ["k1", "k1", null, null, "k2", null]);
  const t = c.totals(rows);
  assert.deepEqual([t.review, t.onClear, t.by.pool.granted, t.by.path_a.granted], [3, 45, 135, 30]);
});

test("with a reserve: a thousand in review change nothing for the others, and each is owed what the others got", () => {
  const people = [...Array.from({ length: 5 }, (_, i) => wallet(i + 1, { ...X, before: 1, learned: i % 2 === 0 })), wallet(6, { source: "path_b" }), wallet(7, { standing: "unproven" })];
  const many = Array.from({ length: 1000 }, (_, i) => wallet(100 + i, { ...X, before: 1, learned: true, hit: "k" }));
  const limits = { pool: 500, caps: { new_x: 700 }, reviewReserve: 0 };
  const alone = c.workOut(WEEK, people, limits, true);
  const both = c.workOut(WEEK, [...people, ...many], limits, true);
  assert.deepEqual(both.slice(0, 6), alone.slice(0, 6), "all but the unproven one, who shares the pool with them");
  assert.equal(alone.slice(0, 5).reduce((n, r) => n + granted(r), 0), 700);
  // 290 asked, of 5 wallets asking 1390 for 700.
  for (const r of both.slice(7)) assert.equal(r.ownWeek + r.ownBonus, Math.floor((290 * 700) / 1390));
  assert.equal(c.totals(both).by.pool.granted, 500);
  // Without a reserve they take their part, as before.
  assert.ok(granted(c.workOut(WEEK, [...people, ...many], { pool: 500, caps: { new_x: 700 } }, true)[0]) < 10);
  // Everything fits: in full.
  const few = c.workOut(WEEK, [people[0], many[0]], limits, true);
  assert.deepEqual([granted(few[0]), few[1].ownWeek + few[1].ownBonus], [290, 290]);
});

test("the pool by joining week: equal parts, the smallest first, and a wave takes one of them", () => {
  const people = (n, joined, over = {}) => Array.from({ length: n }, (_, i) => wallet(Number(joined.slice(5, 7)) * 10000 + Number(joined.slice(8)) * 1000 + i, { standing: "unproven", source: null, joined, ...over }));
  const small = people(2, "2026-10-02");
  const middle = people(10, "2026-10-09");
  const wave = people(900, "2026-11-06", { learned: true });
  const limits = { pool: 1200, caps: { path_a: 60 }, poolBy: "joined" };
  const sum = (rows, of) => rows.filter((r) => of.some((w) => w.address === r.address)).reduce((n, r) => n + granted(r), 0);
  const rows = c.workOut(WEEK, [...wave, ...small, ...middle], limits, true);
  // 120 asked and given; then 540 for each of the two others.
  assert.deepEqual([small, middle, wave].map((l) => sum(rows, l)), [120, 540, 540]);
  assert.deepEqual(rows, c.workOut(WEEK, [...middle, ...wave, ...small].reverse(), limits, true));
  // One in review shares its own joining week's part.
  const seen = c.workOut(WEEK, [...wave, ...middle, wallet(1, { source: "path_a", hit: "k", joined: "2026-10-02" })], limits, true);
  assert.deepEqual([seen[0].week, seen[0].ownWeek, sum(seen, middle), sum(seen, wave)], [60, 60, 570, 570]);
  // Enough for everyone, or nothing at all.
  assert.equal(sum(c.workOut(WEEK, [...small, ...middle], { ...limits, pool: 720 }, true), [...small, ...middle]), 720);
  assert.equal(sum(c.workOut(WEEK, wave, { ...limits, pool: 0 }, true), wave), 0);
  // Two weeks that ask for the same: the odd WP is settled the same way every time.
  const even = c.workOut(WEEK, [...people(3, "2026-10-02"), ...people(3, "2026-10-09")], { ...limits, pool: 101 }, true);
  assert.equal(even.reduce((n, r) => n + granted(r), 0), 101);
});

test("a week with no check yet: what rests on an X account waits, the others do not", () => {
  const list = [wallet(1, { source: "x_list" }), wallet(2, { ...X, before: 2 }), wallet(3, X), wallet(4, { source: "path_a" }), wallet(5, { source: "path_b" }), wallet(6, { source: "manual" }), wallet(7, { standing: "unproven" })];
  const of = (checked) => c.workOut(WEEK, list, { pool: 1000, caps: { path_a: 500, new_x: 500, manual: 500 } }, checked).map((r) => r.review);
  assert.deepEqual(of(false), ["unchecked", "unchecked", null, null, null, null, null]);
  assert.deepEqual(of(true), Array(7).fill(null));
});

// ---------------------------------------------------------------- the settings

const named = () => Object.keys(process.env).filter((k) => k.startsWith("EARLY_WEEKLY"));
const settings = (over = {}) => {
  for (const k of named()) delete process.env[k];
  Object.assign(process.env, over);
};
afterEach(() => settings());

test("settings: off unless a mode and a Friday are set, live only from the first week on", (t) => {
  t.mock.method(console, "error", () => {});
  for (const v of [{}, { EARLY_WEEKLY: "on" }, { EARLY_WEEKLY: "live" }, { EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: "2027-01-14" }, { EARLY_WEEKLY_FROM: WEEK }]) {
    settings(v);
    assert.equal(w.weeklyRules(), null, JSON.stringify(v));
    assert.equal(w.weeklyLive(FIX * 1000), null);
  }
  settings({ EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: WEEK });
  assert.equal(w.weeklyLive(w.opensAt(WEEK) * 1000 - 1), null);
  assert.equal(w.weeklyLive(w.opensAt(WEEK) * 1000).startsAt, w.opensAt(WEEK));
  settings({ EARLY_WEEKLY: "shadow", EARLY_WEEKLY_FROM: WEEK });
  assert.equal(w.weeklyRules().mode, "shadow");
  assert.equal(w.weeklyLive(FIX * 1000), null, "shadow never pays");
  assert.equal(w.weeklyRules().comparedAt, w.opensAt(WEEK));
  const later = w.shiftWeek(WEEK, 3);
  settings({ EARLY_WEEKLY: "shadow", EARLY_WEEKLY_FROM: WEEK, EARLY_WEEKLY_SHADOW_FROM: later });
  assert.deepEqual([w.weeklyRules().startsAt, w.weeklyRules().comparedAt], [w.opensAt(WEEK), w.opensAt(later)]);
  for (const bad of ["2027-01-14", w.shiftWeek(WEEK, -1)]) {
    settings({ EARLY_WEEKLY: "shadow", EARLY_WEEKLY_FROM: WEEK, EARLY_WEEKLY_SHADOW_FROM: bad });
    assert.equal(w.weeklyRules(), null, bad);
    settings({ EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: WEEK, EARLY_WEEKLY_SHADOW_FROM: bad });
    assert.equal(w.weeklyRules().comparedAt, w.opensAt(WEEK), "live does not read it");
  }
});

const ALL = {
  EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: WEEK, EARLY_WEEKLY_POOL: "700", EARLY_WEEKLY_POOL_BY: "joined", EARLY_WEEKLY_CAPS: "path_a:300, new_x:50, early:40, manual:none", EARLY_WEEKLY_MANUAL_MONTH: "none",
  EARLY_WEEKLY_X_BEFORE: "2020-02-03", EARLY_WEEKLY_SEASON: "s2", EARLY_WEEKLY_REVIEW_DAYS: "9", EARLY_WEEKLY_CLAIM_DAYS: "11", EARLY_WEEKLY_REVIEW_RESERVE: "0",
};
const NONE = { ...ALL, EARLY_WEEKLY_POOL_BY: "none", EARLY_WEEKLY_CAPS: "path_a:none,new_x:none,early:none,manual:none", EARLY_WEEKLY_X_BEFORE: "none", EARLY_WEEKLY_REVIEW_DAYS: "none", EARLY_WEEKLY_CLAIM_DAYS: "none", EARLY_WEEKLY_REVIEW_RESERVE: "none", EARLY_WEEKLY_APPROVAL: "off" };

test("settings: all of them said, or refused by name; none is assumed", () => {
  settings(ALL);
  assert.deepEqual(w.payout(), { pool: 700, poolBy: "joined", caps: { path_a: 300, new_x: 50, early: 40 }, manualMonth: null, xBefore: Date.UTC(2020, 1, 3) / 1000, season: "s2", reviewDays: 9, claimDays: 11, reviewReserve: 0, approval: true });
  settings(NONE);
  assert.deepEqual(w.payout(), { pool: 700, poolBy: null, caps: {}, manualMonth: null, xBefore: null, season: "s2", reviewDays: null, claimDays: null, reviewReserve: null, approval: false });
  // Left out, or empty: named, all at once.
  for (const k of Object.keys(ALL).slice(2)) for (const v of [undefined, ""]) {
    settings({ ...ALL, ...(v === "" ? { [k]: "" } : {}) });
    if (v === undefined) delete process.env[k];
    assert.match(String(w.payout()), new RegExp(`${k}\\b`), `${k} ${v}`);
  }
  settings({ EARLY_WEEKLY: "live" });
  assert.match(w.payout(), /POOL, .*POOL_BY, .*CAPS, .*MANUAL_MONTH, .*X_BEFORE, .*SEASON, .*REVIEW_DAYS, .*CLAIM_DAYS, .*REVIEW_RESERVE/);
  // A name misspelt, or of a setting there is not.
  for (const k of ["EARLY_WEEKLY_POOLBY", "EARLY_WEEKLY_RESERVE", "EARLY_WEEKLY_REVIEW_DAY", "EARLY_WEEKLYS"]) {
    settings({ ...ALL, [k]: "1" });
    assert.match(w.payout(), new RegExp(`^${k}: there is no such setting`));
  }
  const bad = {
    EARLY_WEEKLY_POOL: ["-1", "1e3", "none", "7.5"],
    EARLY_WEEKLY_POOL_BY: ["week", "Joined", "asked"],
    EARLY_WEEKLY_CAPS: ["none", "path_a:300,new_x:50,early:40", "path_a:300", "path_a:300,new_x:50,early:40,manual", "path_a:300,new_x:50,early:40,manual:1,manual:2", "path_a:300,new_x:50,early:40,manual:1:2", "path_a:300,new_x:50,early:40,manual:none,path_c:5", "path_a:300,new_x:50,early:40,manual:"],
    EARLY_WEEKLY_MANUAL_MONTH: ["5", "x", "-1"],
    EARLY_WEEKLY_X_BEFORE: ["none", "3 Feb 2020", "2020-02-30"],
    EARLY_WEEKLY_SEASON: ["a b", "x".repeat(21)],
    EARLY_WEEKLY_REVIEW_DAYS: ["none", "0", "x", "11", "12"],
    EARLY_WEEKLY_CLAIM_DAYS: ["none", "9", "8", "x"],
    EARLY_WEEKLY_REVIEW_RESERVE: ["x", "-1"],
    EARLY_WEEKLY_APPROVAL: ["of", "no"],
  };
  for (const [k, values] of Object.entries(bad)) for (const v of values) {
    settings({ ...ALL, [k]: v });
    assert.equal(typeof w.payout(), "string", `${k}=${v}`);
  }
  // A limit for those let in by hand, and how many: both or neither.
  const byHand = { ...ALL, EARLY_WEEKLY_CAPS: "path_a:300,new_x:50,early:40,manual:60" };
  settings(byHand);
  assert.match(w.payout(), /EARLY_WEEKLY_MANUAL_MONTH/);
  settings({ ...byHand, EARLY_WEEKLY_MANUAL_MONTH: "3" });
  assert.deepEqual([w.payout().manualMonth, w.payout().caps.manual], [3, 60]);
  assert.match(w.inForce(w.weeklyRules(), w.payout()), /manual 60; early 40; let in by hand 3 a month at most;/);
  // A shadow says from when it is compared as well.
  settings({ ...ALL, EARLY_WEEKLY: "shadow" });
  assert.match(w.payout(), /EARLY_WEEKLY_SHADOW_FROM/);
  settings({ ...ALL, EARLY_WEEKLY: "shadow", EARLY_WEEKLY_SHADOW_FROM: WEEK });
  assert.equal(typeof w.payout(), "object");
});

test("settings: the line that says which are in force names every one of them", () => {
  settings({ ...ALL, EARLY_WEEKLY: "shadow", EARLY_WEEKLY_SHADOW_FROM: w.shiftWeek(WEEK, 2) });
  const line = () => w.inForce(w.weeklyRules(), w.payout());
  assert.equal(line(), "shadow; weeks from 2027-01-15; compared from 2027-01-29; pool 700 by joining week; x_list in full; path_a 300; path_b in full; new_x 50; manual takes no part; early 40; nobody let in by hand; X accounts from before 2020-02-03; review 9 days, late after 11; reserve 0; season s2; approved by a person");
  settings(NONE);
  assert.equal(line(), "live; weeks from 2027-01-15; pool 700 by what is asked; x_list in full; path_a takes no part; path_b in full; new_x takes no part; manual takes no part; early takes no part; nobody let in by hand; no X date; a review waits for a person; no reserve; season s2; paid without approval");
  // Whichever one is changed, the line changes.
  settings(ALL);
  const was = line();
  for (const [k, v] of Object.entries({ EARLY_WEEKLY_FROM: "2027-01-22", EARLY_WEEKLY_POOL: "701", EARLY_WEEKLY_POOL_BY: "none", EARLY_WEEKLY_CAPS: "path_a:300,new_x:50,early:41,manual:none", EARLY_WEEKLY_X_BEFORE: "2020-02-04", EARLY_WEEKLY_SEASON: "s3", EARLY_WEEKLY_REVIEW_DAYS: "10", EARLY_WEEKLY_CLAIM_DAYS: "12", EARLY_WEEKLY_REVIEW_RESERVE: "1", EARLY_WEEKLY_APPROVAL: "off" })) {
    settings({ ...ALL, [k]: v });
    assert.notEqual(line(), was, k);
  }
});

test("settings: a mode, a Friday or a first compared week that cannot be read is said, not passed over", (t) => {
  t.mock.method(console, "error", () => {});
  for (const off of [{}, { EARLY_WEEKLY: "" }, { EARLY_WEEKLY: "off" }]) {
    settings(off);
    assert.deepEqual([w.weeklyRules(), w.weeklyTrouble()], [null, null]);
  }
  for (const [over, why] of [[{ EARLY_WEEKLY: "shadwo" }, /shadow, live or off/], [{ EARLY_WEEKLY_FROM: "2027-01-14" }, /EARLY_WEEKLY_FROM/], [{ EARLY_WEEKLY: "shadow", EARLY_WEEKLY_SHADOW_FROM: "2027-01-08" }, /SHADOW_FROM/]]) {
    settings({ ...ALL, ...over });
    assert.equal(w.weeklyRules(), null);
    assert.match(w.weeklyTrouble(), why);
  }
  settings(ALL);
  assert.equal(w.weeklyTrouble(), null);
});
