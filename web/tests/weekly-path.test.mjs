// node --test web/tests
//
// The weekly path (lib/early/weeklyStore.ts) through the site's own store and
// routes on a real Postgres engine: what is sent in, a week worked out once and
// paid once, whatever is asked twice, at once or half way through, who is left
// out, the inviter's part, and where the earlier rules end.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import "./store-harness.mjs";

const store = await import("../lib/early/store.ts");
const { getDb } = await import("../lib/early/db.ts");
const wk = await import("../lib/early/weekly.ts");
const ws = await import("../lib/early/weeklyStore.ts");
const stop = await import("../lib/early/wpStop.ts");
const { startSession } = await import("../lib/early/session.ts");
const { deployment } = await import("../lib/deployments.ts");
const { NextRequest, NextResponse } = await import("next/server");

const db = await getDb();
// A plain list whichever engine answers (WRIT_TEST_PG, store-harness.mjs).
const q = async (text, params) => [...(await db.query(text, params))];
const C = { chainId: deployment.chainId, address: deployment.core.toLowerCase() };
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
// Three weeks that are over, and the one running.
const RUNNING = wk.weekAt(now());
const [W1, W2, W3] = [-3, -2, -1].map((n) => wk.shiftWeek(RUNNING, n));
const START = wk.opensAt(W1);

/** The caps, with none said for those left out: the settings have to name every one. */
const caps = (some) => ["path_a", "new_x", "early", "manual"].reduce((all, s) => (all.includes(`${s}:`) ? all : `${all}${all && ","}${s}:none`), some);

let n = 0;
const wallet = () => `0x${(++n).toString(16).padStart(40, "b")}`;
let id = 0;
const points = async (a) => (await q(`select points from early_users where address = $1`, [a]))[0]?.points;
const quests = async (a) => Object.fromEntries((await q(`select quest, points from early_quests where address = $1`, [a])).map((r) => [r.quest, r.points]));
/** Joined before the weekly path began, with an even balance to read against. */
const join = async (inviter) => {
  const a = wallet();
  await q(`insert into early_users (address, code, points, joined_at, referred_by) values ($1, $2, 1000, $3, $4)`, [a, `T${String(n).padStart(5, "0").replace(/\d/g, (d) => "ABCDEFGHJK"[d])}`, new Date((START - 30 * DAY) * 1000).toISOString(), inviter ?? null]);
  return a;
};
const send = (feed) => db.tx((t) => ws.recordFeed(t, C, ws.readFeed({ chainId: C.chainId, contract: C.address, ...feed }, C)));
/** A position opened `hours` before the week's fixing, carried to it unless said otherwise. */
const position = async (a, week, { hours = 100, ended = "settled" } = {}) => {
  const expiry = wk.expiryOf(week);
  const p = String(++id);
  await send({ positions: [{ id: p, writer: a, openedAt: expiry - hours * 3600, expiry }], endings: ended ? [{ id: p, ended, endedAt: ended === "settled" ? expiry + 300 : expiry - 60 }] : [] });
  return p;
};
const visit = (a, day) => q(`insert into early_week_visits (address, day) values ($1, $2) on conflict do nothing`, [a, day]);
const learned = (a, week) => q(`insert into early_week_learned (address, week) values ($1, $2)`, [a, week]);
const full = async (a, week) => {
  await position(a, week);
  await visit(a, week);
  await learned(a, week);
};
const by = { by: "team", note: "looked at by hand" };
const list = (source, state, ...wallets) => db.tx((t) => ws.listStanding(t, { source, state, wallets, ...by }));
const decide = (address, action, more = {}) => db.tx((t) => ws.standingOf(t, { address, action, ...by, ...more }));
const proven = async (...a) => list("path_b", "proven", ...a);
const readAll = () => send({ from: START - DAY, through: now() - 60 });
const run = (over = {}, d = db) => ws.finalise(d, C, { apply: true, ...over });
const approve = (week) => db.tx((t) => ws.decideWeek(t, { week, action: "approve", by: "team" }));
const result = async (a, week, mode = "live") => (await q(`select * from early_week_results where mode = $1 and week = $2 and address = $3`, [mode, week, a]))[0];
const stopIt = (address) =>
  db.tx((t) => stop.recordStops(t, stop.readStops({ stops: [{ address, rule: "A", version: "wp-gates/1", source: "watch", evidence: { sample: 1 }, evidenceTxs: [`0x${"ab".repeat(32)}`], finalBlock: 100, detectedAt: now() - 60 }] })));
/** Works a week out and pays it, all the way. */
const finish = async () => {
  const r = await run();
  if (process.env.EARLY_WEEKLY_APPROVAL !== "off" && r.status === "kept") await approve(r.week);
  let p = { left: 1 };
  while (p.left) p = (await run({ week: r.week })).pay;
  return r;
};

beforeEach(async () => {
  for (const t of ["early_week_hits", "early_week_checks", "early_week_referrals", "early_week_rests", "early_week_reserves", "early_week_results", "early_week_runs", "early_week_positions", "early_week_feed", "early_week_visits", "early_week_learned",
    "early_week_tasks", "early_week_standing", "early_week_standing_log", "early_wp_stops", "early_wp_checked", "early_trades", "early_wp_pending", "early_referral_rewards", "early_quests", "early_users"]) await q(`delete from ${t}`);
  ws._forgetBoundary();
  globalThis.__positions.clear();
  for (const k of Object.keys(process.env)) if (/^EARLY_(WEEK|WP_STOPS|FIRST)/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: W1, EARLY_WEEKLY_SHADOW_FROM: W1, EARLY_WEEKLY_POOL: "700", EARLY_WEEKLY_CAPS: caps("path_a:300"), EARLY_WEEKLY_X_BEFORE: "2025-01-01", EARLY_WEEKLY_APPROVAL: "off",
    EARLY_WEEKLY_POOL_BY: "none", EARLY_WEEKLY_MANUAL_MONTH: "none", EARLY_WEEKLY_SEASON: "1", EARLY_WEEKLY_REVIEW_DAYS: "none", EARLY_WEEKLY_CLAIM_DAYS: "none", EARLY_WEEKLY_REVIEW_RESERVE: "none",
    EARLY_WEEK_TOKEN: "w".repeat(40), EARLY_ADMIN_TOKEN: "a".repeat(40),
  });
});
afterEach(async () => {
  await q(`drop trigger if exists no_wp on early_users`);
  await q(`drop function if exists public.writ_wp_held_20261218(text)`);
  await q(`drop function if exists public.writ_is_team_wallet(text)`);
  await q(`drop table if exists public.writ_team_wallets`);
});
/** The label as the operator's SQL makes it: the team's own wallets, the function that says so, and a hold's function that says yes to them too. */
const team_ = async (...wallets) => {
  await q(`create table if not exists public.writ_team_wallets (address text primary key, label text, note text, added_at timestamptz not null default now(), removed_at timestamptz)`);
  await q(`create or replace function public.writ_is_team_wallet(a text) returns boolean language sql stable as 'select exists (select 1 from public.writ_team_wallets t where t.address = lower(a) and t.removed_at is null)'`);
  await q(`create or replace function public.writ_wp_held_20261218(a text) returns boolean language sql stable as 'select public.writ_is_team_wallet(a)'`);
  for (const a of wallets) await q(`insert into public.writ_team_wallets (address, label) values ($1, 'test')`, [a]);
};
const quiet = (t) => t.mock.method(console, "error", () => {});

// ---------------------------------------------------------------- what is sent in

test("the feed: the same again changes nothing, and what disagrees is refused whole", async () => {
  const a = await join();
  const expiry = wk.expiryOf(W1);
  const p = { id: "7001", writer: a, openedAt: expiry - 100 * 3600, expiry };
  assert.deepEqual(await send({ positions: [p], from: START - 60, through: START + 60 }), { added: 1, ended: 0, through: new Date((START + 60) * 1000).toISOString() });
  assert.equal((await send({ positions: [p] })).added, 0);
  assert.equal((await send({ endings: [{ id: "7001", ended: "settled", endedAt: expiry }] })).ended, 1);
  assert.equal((await send({ endings: [{ id: "7001", ended: "settled", endedAt: expiry }] })).ended, 0);
  const no = [
    { positions: [{ ...p, id: "7002" }, { ...p, openedAt: p.openedAt - 1 }] },
    { positions: [{ ...p, writer: wallet() }] },
    { endings: [{ id: "7001", ended: "closed", endedAt: expiry - 5 }] },
    { positions: [{ ...p, id: "7003" }], endings: [{ id: "7003", ended: "settled", endedAt: expiry - 1 }] },
    { positions: [{ ...p, id: "7003" }], endings: [{ id: "7003", ended: "closed", endedAt: expiry }] },
    { positions: [{ ...p, id: "7004" }], from: START + 61, through: START + 90 },
  ];
  for (const f of no) await assert.rejects(send(f), ws.WeekRefused, JSON.stringify(f));
  assert.deepEqual((await q(`select position from early_week_positions order by position`)).map((r) => r.position), ["7001"], "nothing of a refused call stays");
  assert.equal((await send({ endings: [{ id: "99", ended: "settled", endedAt: expiry }] })).ended, 0, "one from before the feed is passed over");
  for (const bad of [
    { contract: `0x${"1".repeat(40)}` }, { positions: [{ ...p, id: "0" }] }, { positions: [p, p] }, { positions: [{ ...p, writer: "0x1" }] },
    { positions: [{ ...p, expiry: p.openedAt }] }, { positions: [{ ...p, openedAt: now() + 3600, expiry: now() + 7200 }] }, { through: now() + 60, from: START }, { through: START }, { positions: {} },
  ]) assert.throws(() => ws.readFeed({ chainId: C.chainId, contract: C.address, ...bad }, C), ws.WeekRefused, JSON.stringify(bad));
});

test("the feed: a position the site read for another wallet is refused", async () => {
  const [a, b] = [await join(), await join()];
  await q(`insert into early_trades (chain_id, contract, position, address) values ($1, $2, '7100', $3)`, [C.chainId, C.address, a]);
  const expiry = wk.expiryOf(W1);
  const p = { id: "7100", openedAt: expiry - 100 * 3600, expiry };
  await assert.rejects(send({ positions: [{ ...p, writer: b }] }), ws.WeekRefused);
  assert.equal((await send({ positions: [{ ...p, writer: a }] })).added, 1);
});

// ---------------------------------------------------------------- working a week out

test("a week waits for its end, its positions, their settlement, the review and the week before", async () => {
  const a = await join();
  await proven(a);
  await position(a, W1, { ended: null });
  assert.match((await run()).waitingFor.join(), /have not been read from the start/);
  await send({ from: START - DAY, through: wk.expiryOf(W1) - 1 });
  assert.match((await run()).waitingFor.join(), /read up to/);
  await readAll();
  assert.match((await run()).waitingFor.join(), /1 positions for it have not been settled/);
  await send({ endings: [{ id: String(id), ended: "settled", endedAt: wk.expiryOf(W1) + 200 }] });
  process.env.EARLY_WP_STOPS = "on";
  assert.match((await run()).waitingFor.join(), /review of new positions/);
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  assert.match((await run({ week: W2 })).waitingFor.join(), new RegExp(`${W1} has not been worked out`));
  assert.match((await run({ week: RUNNING })).waitingFor.join(), /is not over/);
  assert.equal((await q(`select 1 from early_week_runs`)).length, 0);
  const r = await run();
  assert.deepEqual([r.week, r.status, r.pay.paid, await points(a)], [W1, "kept", 1, 1060]);
  await assert.rejects(run({ week: wk.shiftWeek(W1, -1) }), ws.WeekRefused);
  await assert.rejects(run({ week: "2027-01-02" }), ws.WeekRefused);
  delete process.env.EARLY_WEEKLY_POOL;
  await assert.rejects(run(), ws.WeekRefused);
});

test("four rules of a week, three weeks in a row: 60, 30, 30, and 200 with the second", async () => {
  const a = await join();
  await proven(a);
  for (const w of [W1, W2, W3]) await full(a, w);
  await readAll();
  const seen = [];
  for (let i = 0; i < 3; i++) {
    await finish();
    seen.push(await points(a));
  }
  assert.deepEqual(seen, [1120, 1440, 1560]);
  assert.deepEqual(await quests(a), { [`week:${W1}`]: 120, [`week:${W2}`]: 120, "week-start": 200, [`week:${W3}`]: 120 });
  assert.equal((await run()).status, "none", "nothing is left to work out");
  assert.equal(await points(a), 1560);
});

test("without apply nothing is kept or paid, and it says what would be", async () => {
  const a = await join();
  await proven(a);
  await full(a, W1);
  await readAll();
  const r = await run({ apply: false });
  assert.deepEqual([r.status, r.week, r.totals.granted, r.pay], ["preview", W1, 120, null]);
  assert.deepEqual([(await q(`select 1 from early_week_runs`)).length, (await q(`select 1 from early_week_results`)).length, await points(a)], [0, 0, 1000]);
});

test("shadow: results are kept for the team, worked out anew when asked, and never paid", async () => {
  process.env.EARLY_WEEKLY = "shadow";
  const [a, b] = [await join(), await join()];
  await proven(a);
  await full(a, W1);
  await position(b, W1);
  await readAll();
  let r = await run();
  assert.deepEqual([r.mode, r.status, r.pay, r.totals.granted], ["shadow", "kept", null, 180]);
  await visit(b, W1);
  r = await run({ week: W1 });
  assert.equal(r.totals.granted, 210);
  await run();
  await run();
  assert.equal((await run()).status, "none");
  assert.deepEqual([await points(a), await points(b), Object.keys(await quests(a)).length], [1000, 1000, 0]);
  assert.equal((await result(a, W1, "shadow")).outcome, null);
  await assert.rejects(approve(W1), ws.WeekRefused, "a shadow week cannot be approved");
  // Going live starts afresh: what was completed in shadow does not count towards the second week.
  process.env.EARLY_WEEKLY = "live";
  await full(a, W2);
  await finish();
  await finish();
  assert.equal(await points(a), 1000 + 120 + 320);
});

test("a position opened before the start completes no week", async () => {
  const a = await join();
  await proven(a);
  const p = { id: "8001", writer: a, openedAt: START - 1, expiry: wk.expiryOf(W1) };
  await send({ positions: [p], endings: [{ id: "8001", ended: "settled", endedAt: p.expiry }] });
  await readAll();
  assert.equal((await run()).totals.wallets, 0);
  assert.equal(await points(a), 1000);
});

test("a position counts by when it was opened on chain, whenever the site learns of it", async () => {
  // Opened in one week, all alike: one the site never counted, one it counts only now, weeks later.
  const [never, late] = [await join(), await join()];
  // On either side of midnight, UTC: Monday's visit is another day only for the one opened on Sunday.
  const [sunday, monday] = [await join(), await join()];
  await proven(never, late, sunday, monday);
  await position(never, W1);
  const p = await position(late, W1);
  const midnight = wk.expiryOf(W1) - 104 * 3600;
  for (const [a, openedAt] of [[sunday, midnight - 1], [monday, midnight]]) {
    const own = String(++id);
    await send({ positions: [{ id: own, writer: a, openedAt, expiry: wk.expiryOf(W1) }], endings: [{ id: own, ended: "settled", endedAt: wk.expiryOf(W1) + 300 }] });
    await visit(a, wk.dayOf(midnight));
  }
  await readAll();
  globalThis.__positions.set(late, [Number(p)]);
  assert.equal((await store.syncTrades(late)).points, 0);
  const [row] = await q(`select counted_at, credited from early_trades where address = $1`, [late]);
  assert.ok(new Date(row.counted_at).getTime() / 1000 > wk.closesAt(W1), "counted long after its week");
  assert.equal((await finish()).week, W1);
  assert.deepEqual([await points(never), await points(late), await points(sunday), await points(monday)], [1060, 1060, 1090, 1060]);
  // And in no later week.
  assert.equal((await finish()).week, W2);
  assert.deepEqual([await points(never), await points(late)], [1060, 1060]);
});

test("switched on late: a position that has earned under the earlier rules does not earn twice", async () => {
  const [a, b] = [await join(), await join()];
  await proven(a, b);
  for (const [w, credited] of [[a, true], [b, false]]) {
    const p = await position(w, W1);
    await q(`insert into early_trades (chain_id, contract, position, address, credited, wp) values ($1, $2, $3, $4, $5, $6)`, [C.chainId, C.address, p, w, credited, credited ? 50 : 0]);
  }
  await readAll();
  process.env.EARLY_WEEKLY = "shadow";
  assert.equal((await run()).totals.complete, 2, "shadow runs beside the earlier rules, and counts both");
  process.env.EARLY_WEEKLY = "live";
  assert.equal((await run()).totals.complete, 1);
  assert.deepEqual([await points(a), await points(b)], [1000, 1060]);
});

// ---------------------------------------------------------------- standing and limits

test("unproven wallets are paid from the pool, bonus included, and never past it", async () => {
  process.env.EARLY_WEEKLY_POOL = "300";
  const some = [];
  for (let i = 0; i < 7; i++) some.push(await join());
  for (const a of some) for (const w of [W1, W2]) await full(a, w);
  await readAll();
  await finish();
  const first = await Promise.all(some.map(points));
  assert.equal(first.reduce((x, y) => x + y - 1000, 0), 300);
  assert.ok(first.every((p) => p === 1042 || p === 1043));
  await finish();
  const second = await Promise.all(some.map(points));
  assert.equal(second.reduce((x, y) => x + y - 1000, 0), 600, "with seven bonuses asked for, the week still pays 300");
});

test("the pool by joining week, from when each wallet joined", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "200", EARLY_WEEKLY_POOL_BY: "joined" });
  const old = await join();
  const wave = [];
  for (let i = 0; i < 4; i++) wave.push(await join());
  // A second before the week's Saturday, and from it on.
  await q(`update early_users set joined_at = $2 where address = $1`, [old, new Date((START - 7 * DAY - 1) * 1000).toISOString()]);
  await q(`update early_users set joined_at = $2 where address = any($1::text[])`, [wave, new Date((START - 7 * DAY) * 1000).toISOString()]);
  for (const w of [old, ...wave]) await full(w, W1);
  await readAll();
  await finish();
  assert.deepEqual(await Promise.all([old, ...wave].map(points)), [1100, 1025, 1025, 1025, 1025]);
});

test("path A has a weekly limit of its own; the others and the pool are not touched by it", async () => {
  const [a1, a2, b, u] = [await join(), await join(), await join(), await join()];
  await list("path_a", "proven", a1, a2);
  await proven(b);
  process.env.EARLY_WEEKLY_CAPS = caps("path_a:100");
  for (const a of [a1, a2, b, u]) await full(a, W1);
  await readAll();
  await finish();
  assert.deepEqual([await points(a1), await points(a2), await points(b), await points(u)], [1050, 1050, 1120, 1120]);
});

const old = "2020-01-01T00:00:00Z";
const link = (w, created) => q(`update early_users set x_id = $1::text, x_handle = 'h', x_created_at = $2, x_snapshot_at = '2026-12-01T00:00:00Z' where address = $1`, [w, created]);
const check = (week, hits = [], done = true) => db.tx((t) => ws.recordCheck(t, { week, hits: hits.map((address) => ({ address, code: "k1" })), done }));
const review = (week, action, ...wallets) => db.tx((t) => ws.decideReview(t, { week, wallets, action, ...by }));

test("an X account alone: the first week from the pool, later ones from a limit of its own; on a list, in full", async () => {
  process.env.EARLY_WEEKLY_POOL = "240";
  process.env.EARLY_WEEKLY_CAPS = caps("path_a:120,new_x:160");
  const [listed, both, fresh, young] = [await join(), await join(), await join(), await join()];
  for (const w of [listed, both, fresh]) await link(w, old);
  await link(young, "2026-11-20T00:00:00Z");
  await list("x_list", "proven", listed);
  await list("path_a", "proven", both);
  for (const w of [listed, both, fresh, young]) for (const k of [W1, W2]) await full(w, k);
  await check(W1);
  await check(W2);
  await readAll();
  await finish();
  const paid = () => Promise.all([listed, both, fresh, young].map(points));
  assert.deepEqual(await paid(), [1120, 1120, 1120, 1120]);
  await finish();
  // With an old X account as well, path A stays within its own limit.
  assert.deepEqual(await paid(), [1440, 1240, 1280, 1360]);
  assert.deepEqual(await Promise.all([listed, both, fresh, young].map(async (w) => (await result(w, W2)).fund)), ["x_list", "path_a", "new_x", "pool"]);
});

test("an X account linked after the week's check counts for nothing that week", async () => {
  process.env.EARLY_WEEKLY_POOL = "50";
  process.env.EARLY_WEEKLY_CAPS = caps("new_x:5000");
  const [before, after] = [await join(), await join()];
  for (const w of [before, after]) for (const k of [W1, W2]) await full(w, k);
  await link(before, old);
  await readAll();
  await finish();
  await check(W2);
  await link(after, old);
  await q(`update early_users set x_snapshot_at = now() + interval '1 minute' where address = $1`, [after]);
  await finish();
  assert.deepEqual([(await result(before, W2)).fund, (await result(after, W2)).fund, (await result(after, W2)).week_paid + (await result(after, W2)).start_paid], ["new_x", "pool", 50]);
});

test("the first position's 200 WP and the start bonus: never both, whichever came first", async () => {
  const [had, none, waits, late, first] = [await join(), await join(), await join(), await join(), await join()];
  const step = (a, wp) => q(`insert into early_quests (address, quest, points, detail) values ($1, 'testnet', $2, 'position #1')`, [a, wp]);
  await step(had, 200);
  await step(none, 0); // on record, but it brought nothing
  await q(`insert into early_wp_pending (address, points, due_at) values ($1, 200, now())`, [waits]);
  const all = [had, none, waits, late, first];
  await proven(...all);
  for (const w of all) for (const k of [W1, W2]) await full(w, k);
  // Opened before the weekly path began, and not counted yet.
  const early = [late, first, none].map((writer, i) => ({ id: String(900001 + i), writer, openedAt: START - 3600, expiry: wk.expiryOf(W1) }));
  await send({ positions: early, endings: early.map((p) => ({ id: p.id, ended: "settled", endedAt: p.expiry })) });
  await readAll();
  const view = async (a) => (await store.weeklyFor(a)).start;
  assert.deepEqual(await Promise.all(all.map(view)), [false, true, false, true, true], "the page promises it to nobody who cannot get it");
  await finish();
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  assert.equal((await run()).status, "kept");
  assert.deepEqual(await Promise.all(all.map(async (a) => (await result(a, W2)).start_grant)), [0, 200, 0, 200, 200]);
  // Counted between the working out and the payment, from before the weekly path: the 200 are on the pass by then.
  globalThis.__positions.set(late, [early[0].id]);
  await store.syncTrades(late);
  assert.equal((await quests(late)).testnet, 200);
  await approve(W2);
  await run();
  const start = async (a) => (await quests(a))["week-start"] ?? 0;
  assert.deepEqual(await Promise.all(all.map(start)), [0, 200, 0, 0, 200]);
  assert.deepEqual([(await result(late, W2)).start_paid, await points(late), await points(had)], [0, 1000 + 240 + 200, 1000 + 240]);
  // And the other way round: a position from before it, counted after the start bonus.
  const full_ = await points(first);
  globalThis.__positions.set(first, [early[1].id]);
  assert.equal((await store.syncTrades(first)).points, 0);
  assert.deepEqual([await points(first), (await quests(first)).testnet, await view(first)], [full_, 0, false]);
  // Also with first positions waiting for their check, and with the weekly path turned off again.
  delete process.env.EARLY_WEEKLY;
  process.env.EARLY_FIRST_OPTION_PENDING = "on";
  globalThis.__positions.set(none, [early[2].id]);
  assert.equal((await store.syncTrades(none)).pending, 0);
  assert.equal(await points(none), 1000 + 240 + 200);
});

test("shadow: the 200 WP the earlier rules go on paying beside it do not take the start bonus away", async () => {
  process.env.EARLY_WEEKLY = "shadow";
  const [before, during] = [await join(), await join()];
  for (const [a, day] of [[before, -5], [during, 2]]) await q(`insert into early_quests (address, quest, points, done_at) values ($1, 'testnet', 200, $2)`, [a, new Date((START + day * DAY) * 1000).toISOString()]);
  await proven(before, during);
  for (const w of [before, during]) for (const k of [W1, W2]) await full(w, k);
  await readAll();
  await run();
  await run();
  assert.deepEqual([(await result(before, W2, "shadow")).start_wp, (await result(during, W2, "shadow")).start_wp], [0, 200]);
});

test("shadow with past weeks: they count, the 200 WP paid in them takes the start bonus away, and what is paid beside the compared weeks does not", async () => {
  Object.assign(process.env, { EARLY_WEEKLY: "shadow", EARLY_WEEKLY_SHADOW_FROM: W2 });
  const people = [];
  // Paid in a past week, paid in the first compared one, never paid.
  for (const day of [2, 8, null]) {
    const a = await join();
    if (day) await q(`insert into early_quests (address, quest, points, done_at) values ($1, 'testnet', 200, $2)`, [a, new Date((START + day * DAY) * 1000).toISOString()]);
    // Opened in the week before the one it is for, as many are.
    await position(a, W1);
    await position(a, W2, { hours: 200 });
    people.push(a);
  }
  await proven(...people);
  await readAll();
  await run();
  await run();
  assert.deepEqual(await Promise.all(people.map(async (a) => (await result(a, W2, "shadow")).start_wp)), [0, 200, 200]);
  assert.deepEqual(await Promise.all(people.map(points)), [1000, 1000, 1000]);
});

test("an inviter's part is of the week alone: the start bonus is not in it", async () => {
  const inviter = await join();
  const a = await join(inviter);
  await proven(inviter, a);
  for (const k of [W1, W2]) await full(a, k);
  await readAll();
  await finish();
  await finish();
  assert.equal(await points(a), 1000 + 240 + 200);
  const parts = await q(`select week, base_wp, wp from early_week_referrals where referred = $1 order by week`, [a]);
  assert.deepEqual(parts.map((r) => [r.week, r.base_wp, r.wp]), [[W1, 120, 12], [W2, 120, 12]]);
  assert.equal(await points(inviter), 1024);
});

test("the check names a wallet: nothing until a person decides, then its own amount, or nothing", async () => {
  process.env.EARLY_WEEKLY_POOL = "150";
  const [a, b, c, clean] = [await join(), await join(), await join(), await join()];
  await list("x_list", "proven", a, b, clean);
  for (const w of [a, b, c, clean]) await full(w, W1);
  assert.deepEqual(await check(W1, [a], false), { hits: 1, done: false, cleared: 0, late: 0 });
  assert.equal((await check(W1, [b, c])).hits, 2);
  await assert.rejects(check(W1, [clean]), ws.WeekRefused, "done is done");
  await readAll();
  const r = await run();
  assert.deepEqual([r.totals.review, r.totals.onClear, r.pay.paid, r.pay.left], [3, 140, 1, 0]);
  await run();
  assert.deepEqual([await points(a), await points(b), await points(c), await points(clean)], [1000, 1000, 1000, 1120]);
  assert.deepEqual(await review(W1, "clear", a, c, clean), { given: 3, decided: 2 });
  assert.equal((await review(W1, "refuse", b, a)).decided, 1, "a decision stands");
  await run();
  await run();
  assert.deepEqual([await points(a), await points(b), await points(c)], [1120, 1000, 1050], "c is unproven: the pool's share is its own");
  assert.equal((await result(b, W1)).outcome, "denied");
});

test("nobody decides in time: the pool's share and never the full amount, and nothing to its inviter until it is cleared", async () => {
  process.env.EARLY_WEEKLY_POOL = "100";
  const inviter = await join();
  const a = await join(inviter);
  await proven(inviter);
  await list("path_b", "proven", a);
  await full(a, W1);
  await check(W1, [a]);
  await readAll();
  await run();
  const aged = (days) => q(`update early_week_runs set worked_out = now() - $1::int * interval '1 day'`, [days]);
  await aged(400);
  await run();
  assert.equal(await points(a), 1000, "with no time set it waits");
  Object.assign(process.env, { EARLY_WEEKLY_REVIEW_DAYS: "10", EARLY_WEEKLY_CLAIM_DAYS: "20" });
  await aged(9);
  await run();
  assert.equal(await points(a), 1000);
  await aged(11);
  await Promise.all([run(), run(), run()]);
  const r = await result(a, W1);
  assert.deepEqual([await points(a), r.decision, r.week_paid, r.own_week, await points(inviter)], [1100, "expired", 100, 120, 1000]);
  assert.equal((await review(W1, "clear", a)).decided, 1);
  await run();
  await run();
  assert.deepEqual([await points(a), await points(inviter)], [1120, 1012]);
});

/** A run on a later day: the reserve is of the weeks that are over by then. */
const later = (days) => ws.finalise(db, C, { apply: true }, monday() + days * DAY * 1000);
/** Noon on the Monday of this week (Saturday 00:00 to Friday, UTC), so that 7, 8 and 9 days later are one week whatever day the tests run. */
const monday = () => {
  const day = new Date().setUTCHours(12, 0, 0, 0);
  return day + (2 - ((new Date(day).getUTCDay() + 1) % 7)) * DAY * 1000;
};
const reserves = async () => (await q(`select asked, granted from early_week_reserves order by week`)).map((r) => [r.asked, r.granted]);

test("a reserve: cleared, the pool's share at once and the rest from the week's reserve, in proportion, until it is all paid once", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "80", EARLY_WEEKLY_CAPS: caps("path_a:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "100" });
  const inviter = await join();
  const [a, b, refused, clean] = [await join(inviter), await join(), await join(), await join()];
  const [closed] = [await join()];
  await proven(inviter, closed);
  await list("path_a", "proven", a, b, refused, clean);
  for (const w of [a, b, refused, clean, closed]) await full(w, W1);
  await check(W1, [a, b, refused, closed]);
  await readAll();
  await run();
  await run();
  assert.equal(await points(clean), 1120);
  await review(W1, "clear", a, b, closed);
  await review(W1, "refuse", refused);
  await run();
  // 80 between four in review: 20 each. The closed list has no limit, so it is paid in full and at once.
  assert.deepEqual(await Promise.all([a, b, refused, closed].map(points)), [1020, 1020, 1000, 1120]);
  assert.equal(await points(inviter), 1000, "its part is of the whole week, once that is paid");
  assert.deepEqual([(await result(a, W1)).rest, (await result(a, W1)).owed_week, (await result(closed, W1)).rest], ["due", 100, null]);
  assert.deepEqual(await reserves(), [[0, 0]], "the last week was over before anybody was cleared");
  await later(7);
  assert.deepEqual(await Promise.all([a, b].map(points)), [1070, 1070]);
  await Promise.all([later(7), later(8), later(9)]);
  assert.deepEqual(await reserves(), [[0, 0], [200, 100]], "once a week, whoever asks");
  assert.equal(await points(inviter), 1000);
  await later(14);
  assert.deepEqual(await Promise.all([a, b].map(points)), [1120, 1120]);
  await later(21);
  await later(28);
  assert.deepEqual(await Promise.all([a, b, refused, clean, closed].map(points)), [1120, 1120, 1000, 1120, 1120]);
  assert.deepEqual(await reserves(), [[0, 0], [200, 100], [100, 100], [0, 0], [0, 0]], "what is not used is not kept for later");
  assert.deepEqual([(await result(a, W1)).rest, await points(inviter)], ["paid", 1012]);
  const own = await quests(a);
  assert.equal(Object.entries(own).filter(([k]) => k.startsWith(`week:${W1}`)).reduce((n, [, p]) => n + p, 0), 120);
});

test("a reserve: the start bonus owed is paid under a key of its own, and never beside the first position's WP", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "32", EARLY_WEEKLY_CAPS: caps("path_a:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "1000" });
  const [a, b] = [await join(), await join()];
  await list("path_a", "proven", a, b);
  for (const w of [a, b]) for (const k of [W1, W2]) await full(w, k);
  await readAll();
  await run();
  await check(W2, [a, b]);
  await run();
  await review(W2, "clear", a, b);
  await run();
  assert.deepEqual([(await result(a, W2)).start_paid, (await result(a, W2)).owed_start], [10, 190]);
  // A position from before the weekly path is counted before the rest is paid.
  await q(`insert into early_quests (address, quest, points) values ($1, 'testnet', 200)`, [b]);
  await later(7);
  assert.deepEqual([(await result(a, W2)).rest_start, (await result(b, W2)).rest_start], [190, 0]);
  const start = async (w) => Object.entries(await quests(w)).filter(([k]) => k.startsWith("week-start")).reduce((n, [, p]) => n + p, 0);
  assert.deepEqual([await start(a), await start(b), await ws.startPaid(q, a)], [200, 10, true]);
  assert.equal(await points(a), 1000 + 120 + 320);
  assert.equal((await q(`select sum(rest_week + rest_start)::int as n from early_week_results`))[0].n + 0, 190 + 2 * 114);
});

/** As if the week had been worked out so many days ago. */
const age = (week, days) => q(`update early_week_runs set worked_out = now() - $2::int * interval '1 day' where week = $1`, [week, days]);

test("cleared after the pool's share, however late: the difference once, with its inviter's part; refused, no more", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "80", EARLY_WEEKLY_CAPS: caps("path_a:400"), EARLY_WEEKLY_REVIEW_DAYS: "3", EARLY_WEEKLY_CLAIM_DAYS: "6" });
  const inviter = await join();
  await proven(inviter);
  const [a, b, refused, waits] = [await join(inviter), await join(inviter), await join(inviter), await join(inviter)];
  await list("path_a", "proven", a, refused, waits);
  await list("x_list", "proven", b);
  for (const w of [a, b, refused, waits]) await full(w, W1);
  await check(W1, [a, b, refused, waits]);
  await readAll();
  await run();
  await run();
  await age(W1, 4);
  await run();
  await run();
  assert.deepEqual(await Promise.all([a, b, refused, waits, inviter].map(points)), [1020, 1020, 1020, 1020, 1000]);
  const r = await result(a, W1);
  assert.deepEqual([r.decision, r.rest, r.owed_week], ["expired", "open", 100]);
  assert.equal((await review(W1, "clear", a, b)).decided, 2);
  assert.equal((await review(W1, "refuse", refused, a)).decided, 1, "a decision stands");
  await Promise.all([run(), run(), run()]);
  await run();
  assert.deepEqual(await Promise.all([a, b, refused, waits, inviter].map(points)), [1120, 1120, 1020, 1020, 1024]);
  // Long past every day in the settings: the team is late, and the claim is as good as on the first day.
  const late = async () => (await db.tx((t) => ws.weekRecord(t, {}))).runs.find((x) => x.week === W1).overdue;
  assert.equal(await late(), 0);
  await age(W1, 400);
  await run();
  assert.equal(await late(), 1);
  assert.equal((await result(waits, W1)).rest, "open");
  assert.equal((await review(W1, "clear", waits, refused)).decided, 1, "what a person refused stays refused");
  await run();
  await run();
  assert.deepEqual([(await result(waits, W1)).rest, (await result(refused, W1)).rest, (await result(a, W1)).rest, await late()], ["paid", "refused", "paid", 0]);
  assert.deepEqual(await Promise.all([waits, refused, inviter].map(points)), [1120, 1020, 1036]);
});

test("cleared late with a reserve that is short: week after week from it until all is paid, long after the days are over", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "40", EARLY_WEEKLY_CAPS: caps("path_a:400"), EARLY_WEEKLY_REVIEW_DAYS: "3", EARLY_WEEKLY_CLAIM_DAYS: "12", EARLY_WEEKLY_REVIEW_RESERVE: "30" });
  const inviter = await join();
  const a = await join(inviter);
  const b = await join();
  await proven(inviter, b);
  await list("path_a", "proven", a);
  for (const w of [a, b]) await full(w, W1);
  await check(W1, [a, b]);
  await readAll();
  await run();
  await age(W1, 40);
  await run();
  assert.equal((await review(W1, "clear", a, b)).decided, 2);
  await run();
  assert.deepEqual([await points(a), await points(b)], [1020, 1120], "a source with no limit does not wait for the reserve");
  const seen = [];
  for (const days of [7, 14, 21, 28, 35]) {
    await later(days);
    seen.push(await points(a));
  }
  assert.deepEqual(seen, [1050, 1080, 1110, 1120, 1120]);
  assert.deepEqual([(await result(a, W1)).rest, await points(inviter)], ["paid", 1012]);
});

test("a reserve: who was cleared in an earlier week is paid before who was cleared later, and nobody twice", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "0", EARLY_WEEKLY_CAPS: caps("path_a:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "150" });
  const [a, b, c, d] = [await join(), await join(), await join(), await join()];
  await list("path_a", "proven", a, b, c, d);
  for (const w of [a, b, c, d]) await full(w, W1);
  await check(W1, [a, b, c, d]);
  await readAll();
  await run();
  await review(W1, "clear", a, b, c, d);
  await run();
  // a and b were cleared in this week, c and d in the next one.
  await q(`update early_week_results set decided_at = decided_at + interval '7 days' where address = any($1::text[])`, [[c, d]]);
  const all = () => Promise.all([a, b, c, d].map(points));
  await later(7);
  assert.deepEqual(await all(), [1075, 1075, 1000, 1000]);
  await later(14);
  assert.deepEqual(await all(), [1120, 1120, 1030, 1030], "the 90 still owed first, then what is left");
  await later(21);
  await later(28);
  assert.deepEqual(await all(), [1120, 1120, 1120, 1120]);
  assert.deepEqual((await reserves()).slice(1), [[240, 150], [330, 150], [180, 150], [30, 30]]);
});

test("a reserve: stopped, denied or on hold before the rest is paid", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "80", EARLY_WEEKLY_CAPS: caps("path_a:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "1000" });
  const [a, b, c, d] = [await join(), await join(), await join(), await join()];
  await list("path_a", "proven", a, b, c, d);
  for (const w of [a, b, c, d]) await full(w, W1);
  await check(W1, [a, b, c, d]);
  await readAll();
  await run();
  await review(W1, "clear", a, b, c, d);
  await run();
  process.env.EARLY_WP_STOPS = "on";
  await stopIt(a);
  await decide(b, "deny");
  await decide(c, "hold");
  const r = await later(7);
  assert.equal(r.pay.left, 0);
  assert.deepEqual(await Promise.all([a, b, c, d].map(points)), [1020, 1020, 1020, 1120]);
  assert.deepEqual([(await result(a, W1)).rest, (await result(b, W1)).rest, (await result(c, W1)).rest], ["blocked", "refused", "due"]);
  await decide(c, "lift");
  await later(7);
  assert.equal(await points(c), 1120);
});

test("no check yet: what rests on an X account waits and the others are paid; the check then settles it", async () => {
  process.env.EARLY_WEEKLY_CAPS = caps("");
  const inviter = await join();
  const [clean, named, b, u] = [await join(), await join(), await join(inviter), await join()];
  await list("x_list", "proven", clean, named, inviter);
  await proven(b);
  for (const w of [clean, named, b, u]) await full(w, W1);
  await readAll();
  await run();
  const now_ = () => Promise.all([clean, named, b, u, inviter].map(points));
  assert.deepEqual(await now_(), [1000, 1000, 1120, 1120, 1000]);
  // A week still waiting for its check does not stop the next one.
  assert.doesNotMatch((await run({ week: W2 })).waitingFor.join(), /not been paid/);
  assert.deepEqual(await check(W1, [named, u]), { hits: 2, done: true, cleared: 1, late: 1 });
  await run({ week: W1 });
  assert.deepEqual(await now_(), [1120, 1000, 1120, 1120, 1012]);
  await review(W1, "clear", named);
  await run({ week: W1 });
  assert.equal(await points(named), 1120);
});

test("an inviter the check names gets its part only once its own week is cleared", async () => {
  const [i1, i2] = [await join(), await join()];
  const [f1, f2] = [await join(i1), await join(i2)];
  await proven(i1, i2, f1, f2);
  for (const w of [i1, i2, f1, f2]) await position(w, W1);
  await check(W1, [i1, i2]);
  await readAll();
  await run();
  assert.deepEqual([await points(i1), await points(i2), await points(f1)], [1000, 1000, 1060]);
  await review(W1, "clear", i1);
  await review(W1, "refuse", i2);
  await run();
  await run();
  assert.deepEqual([await points(i1), await points(i2)], [1066, 1000]);
});

test("marked for review by a list: it waits, the word on the wallet settles its weeks, and clearing gives back all of it", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "80", EARLY_WEEKLY_CAPS: caps("early:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "1000", EARLY_WEEKLY_REVIEW_DAYS: "10", EARLY_WEEKLY_CLAIM_DAYS: "20" });
  const [good, bad, late, unlike, plain] = [await join(), await join(), await join(), await join(), await join()];
  await list("early", "proven", plain, good);
  await list("early", "review", good, bad, late, unlike);
  for (const a of [good, bad, late, unlike, plain]) await full(a, W1);
  await check(W1, []);
  await readAll();
  const r = await run();
  assert.deepEqual([r.totals.review, r.totals.by.pool.wallets, r.totals.by.early.wallets, r.totals.onClear], [4, 4, 1, 400]);
  await run();
  const now_ = () => Promise.all([good, bad, late, unlike, plain].map(points));
  assert.deepEqual(await now_(), [1000, 1000, 1000, 1000, 1120], "nothing is paid while it waits");
  // Looked at in time: proven has all of its own, unproven what everyone in the pool had.
  await decide(good, "decide", { state: "proven" });
  await decide(bad, "decide", { state: "unproven" });
  await run();
  await later(1);
  await later(8);
  assert.deepEqual(await now_(), [1120, 1020, 1000, 1000, 1120]);
  assert.deepEqual([(await result(good, W1)).rest, (await result(bad, W1)).rest], ["paid", null]);
  // Nobody in time: the pool's share, and the rest is still owed however late, or refused with the word on the wallet.
  await q(`update early_week_runs set worked_out = now() - interval '11 days'`);
  await run();
  assert.deepEqual([(await now_())[2], (await result(late, W1)).rest], [1020, "open"]);
  await decide(late, "decide", { state: "proven" });
  await decide(unlike, "decide", { state: "unproven" });
  assert.deepEqual([(await result(late, W1)).rest, (await result(unlike, W1)).rest], ["due", "refused"]);
  for (let i = 1; i < 5; i++) await later(i * 7);
  assert.deepEqual(await now_(), [1120, 1020, 1120, 1020, 1120]);
  const said = await q(`select address, action from early_week_standing_log where action like 'review:clear%' order by id`);
  assert.deepEqual(said, [good, late].map((address) => ({ address, action: `review:clear:${W1}` })));
});

test("an inviter marked for review gets its part once it is proven, and none if it is not", async () => {
  process.env.EARLY_WEEKLY_CAPS = caps("path_a:1000");
  const [i1, i2] = [await join(), await join()];
  const [f1, f2] = [await join(i1), await join(i2)];
  await proven(f1, f2);
  await list("path_a", "review", i1, i2);
  for (const w of [f1, f2]) await position(w, W1);
  await check(W1, []);
  await readAll();
  await run();
  await run();
  assert.deepEqual(await Promise.all([i1, i2, f1, f2].map(points)), [1000, 1000, 1060, 1060]);
  await decide(i1, "decide", { state: "proven" });
  await decide(i2, "decide", { state: "unproven" });
  assert.equal((await run()).pay.left, 0);
  assert.deepEqual(await Promise.all([i1, i2].map(points)), [1006, 1000]);
});

test("the team's own: nothing in any mode, on no list, in no count, and nothing to or through an invite", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "90", EARLY_WEEKLY_POOL_BY: "joined" });
  const inviter = await join();
  const [mine, plain] = [await join(inviter), await join()];
  const friend = await join(mine);
  await proven(inviter, friend, mine);
  for (const a of [inviter, mine, friend, plain]) await full(a, W1);
  await check(W1, [mine]);
  await readAll();
  // Before the label there is nothing to ask, and it is as it was.
  let r = await run({ apply: false });
  assert.deepEqual([r.totals.wallets, r.totals.team, r.totals.complete, r.totals.review], [4, 0, 4, 1]);
  await team_(mine);
  await assert.rejects(list("early", "proven", plain, mine), /1 of these are the team's own/);
  for (const state of ["proven", "unproven", "review"]) await assert.rejects(decide(mine, "decide", { state }), /team's own/);
  for (const mode of ["shadow", "live"]) {
    process.env.EARLY_WEEKLY = mode;
    r = await run();
    assert.deepEqual([r.totals.wallets, r.totals.team, r.totals.blocked, r.totals.complete, r.totals.review, r.totals.by.pool.granted], [3, 1, 0, 3, 0, 90], mode);
    const row = await result(mine, W1, mode);
    assert.deepEqual([row.standing, row.source, row.fund, row.outcome, row.complete, row.week_grant, row.own_week, row.inviter], ["team", null, "team", "team", false, 0, 0, null]);
    assert.equal((await result(friend, W1, mode)).inviter, null);
    const [{ settings }] = await q(`select settings from early_week_runs where mode = $1`, [mode]);
    const { createHash } = await import("node:crypto");
    const print = (...of) => createHash("sha256").update(of.sort().join(",")).digest("hex");
    assert.deepEqual([settings.team, settings.lists.path_b.wallets, settings.lists.path_b.fingerprint], [{ wallets: 1, fingerprint: print(mine) }, 2, print(inviter, friend)]);
  }
  await run();
  assert.deepEqual(await Promise.all([inviter, mine, friend, plain].map(points)), [1120, 1000, 1120, 1090]);
  // It is no user, and nothing says so to whoever looks.
  assert.deepEqual([(await weekly(mine)).last, (await weekly(mine)).earned], [null, 0]);
  // Taken off again, it stands as it did.
  await q(`update public.writ_team_wallets set removed_at = now()`);
  await full(mine, W3);
  await check(W3, []);
  await finish();
  assert.equal(await points(mine), 1120);
});

test("the team's own that keep their WP and are not held: left out just the same, and what they have stays", async () => {
  process.env.EARLY_WEEKLY_POOL = "90";
  const [mine, plain] = [await join(), await join()];
  // On a list from before it was labelled: the label comes first.
  await list("path_b", "proven", mine);
  await team_(mine);
  // The label alone: the hold says no to it, and nothing keeps its points from changing.
  await q(`create or replace function public.writ_wp_held_20261218(a text) returns boolean language sql stable as 'select false'`);
  for (const a of [mine, plain]) await full(a, W1);
  await check(W1, [mine]);
  await readAll();
  const r = await run();
  assert.deepEqual([r.totals.wallets, r.totals.team, r.totals.blocked, r.totals.review, r.totals.granted], [1, 1, 0, 0, 90]);
  await run();
  assert.deepEqual([await points(mine), await points(plain)], [1000, 1090]);
  assert.deepEqual([(await result(mine, W1)).outcome, (await result(mine, W1)).week_grant, (await weekly(mine)).earned], ["team", 0, 0]);
});

test("said to be the team's own after its week was worked out: nothing is paid, also of a rest or an invite", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_APPROVAL: "on", EARLY_WEEKLY_POOL: "60", EARLY_WEEKLY_CAPS: caps("path_a:1000"), EARLY_WEEKLY_REVIEW_RESERVE: "500" });
  const [inviter, inviter2] = [await join(), await join()];
  const [a, cleared, friend] = [await join(inviter), await join(), await join(inviter2)];
  await list("path_a", "proven", a, cleared, inviter, inviter2, friend);
  for (const w of [a, cleared, friend]) await full(w, W1);
  await check(W1, [cleared]);
  await readAll();
  await run();
  await approve(W1);
  await review(W1, "clear", cleared);
  await team_(a, inviter2);
  // The rest of the cleared one is due once this week is over; its label comes in between.
  const { pay } = await run({ week: W1 });
  assert.deepEqual([pay.team, pay.blocked, pay.paid], [1, 0, 2]);
  assert.deepEqual([(await result(a, W1)).outcome, await points(a), await points(inviter)], ["team", 1000, 1000]);
  assert.deepEqual([await points(cleared), (await result(cleared, W1)).rest], [1060, "due"]);
  await team_(cleared);
  await later(8);
  await later(8);
  assert.deepEqual([await points(cleared), (await result(cleared, W1)).rest, await points(inviter2)], [1060, "team", 1000]);
  assert.deepEqual(await q(`select inviter, wp, outcome from early_week_referrals`), [{ inviter: inviter2, wp: 0, outcome: "team" }]);
});

test("stopped while in review: nothing, also when it is cleared", async () => {
  process.env.EARLY_WP_STOPS = "on";
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  const a = await join();
  await proven(a);
  await full(a, W1);
  await check(W1, [a]);
  await readAll();
  await run();
  await stopIt(a);
  await review(W1, "clear", a);
  await run();
  assert.deepEqual([await points(a), (await result(a, W1)).outcome], [1000, "blocked"]);
});

test("the check: a week, addresses and short codes, or nothing is taken", async () => {
  const a = wallet();
  for (const bad of [{ week: "x" }, { hits: {} }, { hits: [{ address: "0x1", code: "k" }] }, { hits: [{ address: a }] }, { hits: [{ address: a, code: "Two words" }] }, { hits: [{ address: a, code: "unchecked" }] }, { hits: [{ address: a, code: "marked" }] }, { hits: [null] }, { week: wk.shiftWeek(RUNNING, 1) }])
    await assert.rejects(db.tx((t) => ws.recordCheck(t, { week: W1, hits: [], done: true, ...bad })), ws.WeekRefused, JSON.stringify(bad));
  assert.equal((await q(`select 1 from early_week_checks`)).length, 0);
  for (const bad of [{ action: "pay" }, { by: "" }, { note: "" }, { wallets: [] }])
    await assert.rejects(db.tx((t) => ws.decideReview(t, { week: W1, action: "clear", wallets: [a], ...by, ...bad })), ws.WeekRefused);
});

test("lists: a mark for review is never undone by a list, and a decision by none", async () => {
  const [a, b, c] = [wallet(), wallet(), wallet()];
  const state = async (w) => { const s = await db.tx((t) => ws.standingOf(t, { address: w })); return `${s.state}:${s.source}:${s.decided}`; };
  assert.deepEqual(await list("path_a", "review", a, a), { given: 1, changed: 1, kept: 0 });
  assert.deepEqual(await list("path_b", "proven", a, b), { given: 2, changed: 1, kept: 1 });
  assert.deepEqual([await state(a), await state(b)], ["review:path_a:false", "proven:path_b:false"]);
  await list("path_b", "review", b);
  assert.equal(await state(b), "review:path_b:false", "a listed wallet can be marked later");
  await decide(a, "decide", { state: "proven" });
  await list("path_a", "review", a);
  assert.equal(await state(a), "proven:path_a:true");
  await decide(c, "decide", { state: "unproven" });
  await list("path_b", "proven", c);
  assert.equal(await state(c), "unproven:manual:true");
  // On two lists: the same whichever came first, and a mark for review over both.
  const [d, e] = [wallet(), wallet()];
  await list("path_a", "proven", d);
  await list("x_list", "proven", d, e);
  await list("path_a", "proven", e);
  assert.deepEqual([await state(d), await state(e)], ["proven:x_list:false", "proven:x_list:false"]);
  for (const bad of [{ source: "manual" }, { source: "new_x" }, { source: "x_list", state: "unproven" }, { wallets: ["0x1"] }, { wallets: [] }, { by: "" }, { note: "" }])
    await assert.rejects(db.tx((t) => ws.listStanding(t, { source: "x_list", state: "proven", wallets: [a], ...by, ...bad })), ws.WeekRefused, JSON.stringify(bad));
  assert.equal((await db.tx((t) => ws.standingOf(t, { address: a }))).log.length, 2, "every change is on record");
});

// ---------------------------------------------------------------- once, whatever happens

test("asked twice, or many times at once, a week is worked out once and paid once", async () => {
  const people = [];
  for (let i = 0; i < 12; i++) people.push(await join(i > 5 ? people[0] : undefined));
  await proven(...people.slice(0, 9));
  for (const a of people) for (const w of [W1, W2]) await full(a, w);
  await readAll();
  for (let i = 0; i < 4; i++) {
    const all = await Promise.all(Array.from({ length: 6 }, () => run()));
    assert.ok(all.every((r) => r.pay.failed === 0), JSON.stringify(all));
  }
  assert.equal((await q(`select 1 from early_week_runs where week in ($1, $2)`, [W1, W2])).length, 2);
  const paid = await Promise.all(people.map(points));
  // Three proven friends: a tenth of 120 each, for two weeks. The unproven share a pool of 700 (360, then 960 asked).
  assert.deepEqual(paid.slice(0, 9), [1440 + 72, ...Array(8).fill(1440)]);
  assert.equal(paid.slice(9).reduce((x, y) => x + y - 1000, 0), 360 + 700);
  const [sum] = await q(`select sum(week_paid + start_paid)::int as wp from early_week_results`);
  const [ref] = await q(`select sum(wp)::int as wp, count(*)::int as n from early_week_referrals`);
  assert.deepEqual(ref, { wp: 72, n: 6 });
  assert.equal(paid.reduce((x, y) => x + y - 1000, 0), sum.wp + ref.wp, "every WP added is on record");
});

/** The database going away at the first write matching `at`, `times` times. */
const breaking = (at, times = 1) => ({
  query: db.query,
  tx: (fn) => db.tx((t) => fn(async (text, params) => {
    if (at.test(text) && times-- > 0) throw new Error("connection lost");
    return t(text, params);
  })),
});

test("a crash between any two writes leaves a wallet unpaid, not half paid, and the next run pays it", async (t) => {
  quiet(t);
  for (const at of [/insert into early_quests/, /update early_users set points/, /update early_week_results set outcome/]) {
    const a = await join();
    await proven(a);
    await full(a, W1);
    await readAll();
    process.env.EARLY_WEEKLY_APPROVAL = "on";
    await run();
    await approve(W1);
    const r = await run({}, breaking(at));
    assert.deepEqual([r.pay.failed, r.pay.left, await points(a), await quests(a)], [1, 1, 1000, {}], String(at));
    assert.equal((await result(a, W1)).error, "connection lost");
    assert.equal((await run({ week: W1 })).pay.paid, 1);
    await run({ week: W1 });
    assert.equal(await points(a), 1120);
    await q(`delete from early_week_results`);
    await q(`delete from early_week_runs`);
    await q(`delete from early_week_positions`);
  }
});

test("a crash while a week is worked out leaves nothing of it; one while an inviter is paid pays that part once", async (t) => {
  quiet(t);
  const inviter = await join();
  const friend = await join(inviter);
  await proven(inviter, friend);
  await full(friend, W1);
  await readAll();
  await assert.rejects(run({}, breaking(/insert into early_week_results/)), /connection lost/);
  assert.equal((await q(`select 1 from early_week_runs`)).length, 0);
  // The friend is paid, and the inviter's own transaction breaks after its row is written.
  let writes = 0;
  const later = { query: db.query, tx: (fn) => db.tx((q2) => fn(async (text, params) => {
    if (/update early_users set points = points \+ \$2/.test(text) && ++writes === 2) throw new Error("connection lost");
    return q2(text, params);
  })) };
  const r = await run({}, later);
  assert.deepEqual([r.pay.paid, r.pay.failed, await points(friend), await points(inviter)], [1, 1, 1120, 1000]);
  assert.equal((await q(`select 1 from early_week_referrals`)).length, 0);
  await run();
  await run();
  assert.equal(await points(inviter), 1012);
});

// ---------------------------------------------------------------- who earns nothing

test("a wallet the database refuses holds nobody else up, and is dealt with once it reads as held", async (t) => {
  quiet(t);
  const [a, bad, b] = [await join(), await join(), await join()];
  await proven(a, bad, b);
  for (const w of [a, bad, b]) for (const k of [W1, W2]) await full(w, k);
  await readAll();
  await q(`create or replace function no_wp() returns trigger language plpgsql as $$ begin
    if new.address = tg_argv[0] and new.points <> old.points then raise exception 'points are held'; end if; return new; end $$`);
  await q(`create trigger no_wp before update on early_users for each row execute function no_wp('${bad}')`);
  let r = await run();
  assert.deepEqual([r.pay.paid, r.pay.failed, r.pay.left], [2, 1, 1]);
  assert.deepEqual([await points(a), await points(bad), await points(b)], [1120, 1000, 1120]);
  assert.deepEqual(await quests(bad), {}, "nothing says it was credited");
  // It does not keep the next week from being worked out and paid.
  r = await run();
  assert.equal(r.week, W2);
  assert.deepEqual([await points(a), await points(bad)], [1440, 1000]);
  await q(`create function public.writ_wp_held_20261218(who text) returns boolean language sql stable as $$ select lower(who) = '${bad}' $$`);
  r = await run();
  assert.deepEqual([r.pay.blocked, r.pay.failed, r.pay.left], [2, 0, 0]);
  await q(`drop trigger no_wp on early_users`);
  await q(`drop function public.writ_wp_held_20261218(text)`);
  await run();
  assert.equal(await points(bad), 1000, "released, it is not paid for those weeks");
});

test("a stopped wallet is out before the sums; one stopped before its payment gets nothing, then or later", async () => {
  process.env.EARLY_WP_STOPS = "on";
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  process.env.EARLY_WEEKLY_POOL = "120";
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  const [before, after, fine] = [await join(), await join(), await join()];
  await stopIt(before);
  for (const w of [before, after, fine]) await full(w, W1);
  await readAll();
  await run();
  assert.equal((await result(before, W1)).outcome, "blocked");
  assert.deepEqual([(await result(after, W1)).week_grant, (await result(fine, W1)).week_grant], [60, 60], "the stopped one takes no part of the pool");
  await stopIt(after);
  await approve(W1);
  const r = await run({ week: W1 });
  assert.deepEqual([r.pay.paid, r.pay.blocked], [1, 1]);
  await db.tx((t) => stop.releaseStops(t, { address: after, ...by }));
  await run({ week: W1 });
  assert.deepEqual([await points(before), await points(after), await points(fine)], [1000, 1000, 1060]);
  // A blocked week is not one of the two that bring the start bonus.
  await full(after, W2);
  await full(fine, W2);
  process.env.EARLY_WEEKLY_POOL = "1000";
  await run();
  assert.deepEqual([(await result(after, W2)).start_wp, (await result(fine, W2)).start_wp], [0, 200]);
});

test("on hold, a grant waits; lifted it is paid, denied it never is", async () => {
  const [a, b, c] = [await join(), await join(), await join()];
  await proven(a, b, c);
  await decide(a, "hold");
  await decide(b, "hold");
  for (const w of [a, b, c]) await full(w, W1);
  await readAll();
  const r = await run();
  assert.deepEqual([r.pay.paid, r.pay.left, await points(a), await points(b), await points(c)], [1, 0, 1000, 1000, 1120]);
  await decide(a, "lift");
  await decide(b, "deny");
  await decide(b, "lift");
  await run();
  await run();
  assert.deepEqual([await points(a), await points(b)], [1120, 1000]);
  assert.equal((await result(b, W1)).outcome, "denied");
  const s = await decide(a, "hold");
  assert.deepEqual([s.state, s.source, s.payHold], ["proven", "path_b", true], "a hold leaves the standing as it is");
});

test("a week is paid only once a person approves it; dropped before that, it is worked out again", async () => {
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  const a = await join();
  await full(a, W1);
  await readAll();
  assert.equal((await run()).status, "kept");
  const r = await run();
  assert.deepEqual([r.week, r.status, r.pay.paid, await points(a)], [W2, "waiting", 0, 1000]);
  assert.match(r.waitingFor.join(), /has not been approved/);
  await proven(a);
  await db.tx((t) => ws.decideWeek(t, { week: W1, action: "discard", by: "team" }));
  await run();
  assert.equal((await result(a, W1)).standing, "proven");
  await approve(W1);
  await run({ week: W1 });
  assert.equal(await points(a), 1120);
  await assert.rejects(db.tx((t) => ws.decideWeek(t, { week: W1, action: "discard", by: "team" })), ws.WeekRefused, "a paid week stays");
});

// ---------------------------------------------------------------- the inviter's part

test("referral: a tenth of the friend's paid weekly WP, both proven, direct friends only, not of the start bonus", async () => {
  const top = await join();
  const inviter = await join(top);
  const [friend, unproven] = [await join(inviter), await join(inviter)];
  const alone = await join();
  const guest = await join(alone);
  await proven(top, inviter, friend, guest);
  for (const w of [friend, unproven, guest]) for (const k of [W1, W2]) await full(w, k);
  await readAll();
  await finish();
  await finish();
  assert.equal(await points(friend), 1440);
  assert.equal(await points(inviter), 1000 + 12 + 12, "one friend of the two is proven; the 200 brings nothing");
  assert.deepEqual([(await weekly(inviter)).earned, (await weekly(inviter)).friends], [0, 24], "the page keeps friends' weeks apart from its own");
  assert.equal(await points(top), 1000, "a friend's friend brings nothing");
  assert.equal(await points(alone), 1000, "the inviter is not proven");
});

const enter = (w, until = RUNNING) => decide(w, "decide", { state: "proven", source: "manual", until });
const lastWeek = (w, week) => q(`update early_week_standing set until = $2 where address = $1`, [w, week]);

test("let in by a person, up to a last week, within the limit of all who are, and on record", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_CAPS: caps("manual:100,early:30"), EARLY_WEEKLY_MANUAL_MONTH: "5" });
  const inviter = await join();
  await proven(inviter);
  const [a, b, e] = [await join(inviter), await join(), await join()];
  await list("early", "proven", e);
  for (const w of [a, b]) for (const k of [W1, W2]) await full(w, k);
  await full(e, W2);
  for (const until of [W1, "2099-01-01", wk.shiftWeek(RUNNING, 1).replace(/-/g, "/")]) await assert.rejects(enter(a, until), ws.WeekRefused, until);
  await assert.rejects(decide(a, "decide", { state: "proven" }), /last week/, "never without an end");
  await assert.rejects(decide(a, "decide", { state: "unproven", until: RUNNING }), ws.WeekRefused);
  const r = await enter(a);
  assert.deepEqual([r.until, r.log.at(-1).action, r.log.at(-1).by], [RUNNING, `decide:proven:manual:new:until:${RUNNING}`, "team"]);
  await enter(b);
  await enter(e);
  // As it stands once the last week is behind.
  await lastWeek(a, W1);
  await lastWeek(b, W2);
  await lastWeek(e, W1);
  await readAll();
  await finish();
  await finish();
  assert.deepEqual([(await result(a, W1)).fund, (await result(a, W1)).week_paid, (await result(b, W1)).week_paid, await points(inviter)], ["manual", 50, 50, 1005]);
  assert.deepEqual([(await result(a, W2)).fund, (await result(b, W2)).fund, (await result(b, W2)).week_grant + (await result(b, W2)).start_grant], ["pool", "manual", 100]);
  assert.deepEqual([(await result(e, W2)).fund, (await result(e, W2)).week_paid], ["early", 30], "back on the list it was on");
});

test("let in by a person: so many a month and not one more, also at once; taking one out gives no place back", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_CAPS: caps("manual:1000,early:1"), EARLY_WEEKLY_MANUAL_MONTH: "3" });
  const some = [];
  for (let i = 0; i < 8; i++) some.push(await join());
  const all = await Promise.allSettled(some.map((w) => enter(w)));
  assert.deepEqual([all.filter((r) => r.status === "fulfilled").length, (await q(`select 1 from early_week_standing where source = 'manual' and state = 'proven'`)).length], [3, 3]);
  const no = all.find((r) => r.status === "rejected").reason;
  assert.ok(no instanceof ws.WeekRefused);
  assert.match(no.message, /^3 wallets have been let in this month, and 3 is the most \(EARLY_WEEKLY_MANUAL_MONTH\)\. The next can be from \d{4}-\d{2}-01, 00:00 UTC\.$/);
  const inside = some.filter((_, i) => all[i].status === "fulfilled");
  const outside = some.find((_, i) => all[i].status === "rejected");
  // Another end for one that is in, and in again after being taken out: the same place.
  assert.equal((await enter(inside[0], wk.shiftWeek(RUNNING, 2))).until, wk.shiftWeek(RUNNING, 2));
  await decide(inside[1], "decide", { state: "unproven" });
  await assert.rejects(enter(outside), ws.WeekRefused);
  await enter(inside[1]);
  // No other door: a list's name for a wallet that is not on it, whatever is decided first.
  for (const source of ["x_list", "path_b", "path_a", "early"]) for (const state of ["proven", "review", "unproven"]) await assert.rejects(decide(outside, "decide", { state, source }), /not on/);
  await decide(outside, "decide", { state: "review" });
  await assert.rejects(enter(outside), ws.WeekRefused);
  // The next month has places of its own; those of the last one stay in.
  await q(`update early_week_standing_log set at = at - interval '32 days'`);
  await enter(outside);
  assert.equal((await q(`select 1 from early_week_standing where source = 'manual' and state = 'proven'`)).length, 4);
  // Its end is behind: to be let in again is to be let in.
  await lastWeek(inside[2], W3);
  await enter(inside[2]);
  await enter(await join());
  await assert.rejects(enter(await join()), ws.WeekRefused);
  // Fewer places than were given: nobody more. None set: nobody at all.
  process.env.EARLY_WEEKLY_MANUAL_MONTH = "0";
  await assert.rejects(enter(await join()), ws.WeekRefused);
  Object.assign(process.env, { EARLY_WEEKLY_CAPS: caps(""), EARLY_WEEKLY_MANUAL_MONTH: "none" });
  await assert.rejects(enter(await join()), /MANUAL_MONTH is none/);
});

test("a closed list: nobody is added once a live week has been approved; one on it can still be marked, and path_a grows", async () => {
  const [on, off] = [await join(), await join()];
  await list("x_list", "proven", on);
  await full(on, W1);
  await readAll();
  process.env.EARLY_WEEKLY = "shadow";
  await run();
  assert.equal((await list("x_list", "proven", off)).changed, 1, "a shadow closes nothing");
  process.env.EARLY_WEEKLY = "live";
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  await run();
  assert.equal((await list("x_list", "proven", await join())).changed, 1, "it can still be dropped and worked out again");
  await approve(W1);
  for (const source of ["x_list", "path_b", "early"]) for (const state of ["proven", "review"]) await assert.rejects(list(source, state, await join()), /closed/, `${source} ${state}`);
  await assert.rejects(list("path_b", "proven", on), /closed/);
  assert.equal((await list("x_list", "review", on)).changed, 1);
  assert.equal((await decide(on, "decide", { state: "proven" })).source, "x_list", "a wallet of the list, cleared by a person, is no new one");
  assert.equal((await list("path_a", "proven", await join())).changed, 1);
});

test("early: a limit of its own beside the pool, and no invites either way; a proof takes its place", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "60", EARLY_WEEKLY_CAPS: caps("early:200,new_x:1000") });
  const inviter = await join();
  const [byProven, plain] = [await join(inviter), await join()];
  const friend = await join(byProven);
  await proven(inviter, friend);
  await list("early", "proven", byProven, plain, inviter);
  assert.equal((await q(`select source from early_week_standing where address = $1`, [inviter]))[0].source, "path_b", "a proof is not undone by it");
  const pooled = await join();
  for (const w of [inviter, byProven, plain, friend, pooled]) for (const k of [W1, W2]) await full(w, k);
  await readAll();
  await run();
  assert.deepEqual([(await result(byProven, W1)).fund, (await result(plain, W1)).week_paid, (await result(pooled, W1)).week_paid], ["early", 100, 60]);
  // friend is proven, but its inviter is not; the inviter is, but its friend is not.
  assert.deepEqual(await q(`select * from early_week_referrals`), []);
  // An X account that counts: the second week is that limit's, and the invites count.
  await link(plain, old);
  await check(W2, []);
  await finish();
  assert.deepEqual([(await result(plain, W2)).fund, (await result(byProven, W2)).fund], ["new_x", "early"]);
  await list("path_a", "proven", byProven);
  assert.equal((await q(`select source from early_week_standing where address = $1`, [byProven]))[0].source, "path_a");
});

test("early with an X account that counts from the start: its first week as early, the next as new_x, and never from both", async () => {
  Object.assign(process.env, { EARLY_WEEKLY_POOL: "60", EARLY_WEEKLY_CAPS: caps("early:100,new_x:90") });
  const [a, b, c] = [await join(), await join(), await join()];
  await list("early", "proven", a, b);
  for (const w of [a, c]) await link(w, old);
  for (const w of [a, b, c]) for (const k of [W1, W2]) await full(w, k);
  await check(W1);
  await check(W2);
  await readAll();
  await finish();
  await finish();
  const of = async (w, k) => [(await result(w, k)).fund, (await result(w, k)).week_paid + (await result(w, k)).start_paid];
  assert.deepEqual([await of(a, W1), await of(b, W1), await of(c, W1)], [["early", 50], ["early", 50], ["pool", 60]]);
  assert.deepEqual([await of(a, W2), await of(b, W2), await of(c, W2)], [["new_x", 45], ["early", 100], ["new_x", 45]]);
});

test("referral: up to 500 a season, and a new season counts from 0", async () => {
  const inviter = await join();
  const friends = [];
  for (let i = 0; i < 30; i++) friends.push(await join(inviter));
  await proven(inviter, ...friends);
  for (const f of friends) for (const w of [W1, W2, W3]) await full(f, w);
  await readAll();
  await finish();
  assert.equal(await points(inviter), 1360);
  await finish();
  assert.equal(await points(inviter), 1500);
  process.env.EARLY_WEEKLY_SEASON = "2";
  await finish();
  assert.equal(await points(inviter), 1860);
  const rows = await q(`select season, sum(wp)::int as wp, count(*)::int as n from early_week_referrals group by season order by season`);
  assert.deepEqual(rows, [{ season: "1", wp: 500, n: 60 }, { season: "2", wp: 360, n: 30 }]);
});

test("referral: nothing from a week that was not paid, to an inviter who earns none, or twice", async () => {
  process.env.EARLY_WP_STOPS = "on";
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  const [i1, i2] = [await join(), await join()];
  const [f1, f2] = [await join(i1), await join(i2)];
  await proven(i1, i2, f1, f2);
  await full(f1, W1);
  await full(f2, W1);
  await readAll();
  await run();
  await stopIt(f1);
  await stopIt(i2);
  await approve(W1);
  await run({ week: W1 });
  for (const w of [f1, i2]) await db.tx((t) => stop.releaseStops(t, { address: w, ...by }));
  await run({ week: W1 });
  assert.deepEqual([await points(i1), await points(i2), await points(f2)], [1000, 1000, 1120]);
  assert.deepEqual((await q(`select outcome, wp from early_week_referrals`)), [{ outcome: "blocked", wp: 0 }]);
});

// ---------------------------------------------------------------- where the earlier rules end

const LIVE_NOW = () => (process.env.EARLY_WEEKLY_FROM = RUNNING);

test("positions opened before the start earn as before; later ones are counted with no WP", async () => {
  LIVE_NOW();
  const start = wk.opensAt(RUNNING);
  const a = await join();
  const other = await join();
  const expiry = wk.expiryOf(wk.shiftWeek(RUNNING, 1));
  await send({ positions: [["11", start - 500], ["12", start - 400], ["13", start]].map(([p, openedAt]) => ({ id: p, writer: other, openedAt, expiry })) });
  globalThis.__positions.set(a, [10, 12, 14]);
  // Read only up to before the start: 14 may still be an earlier position, so it waits.
  await send({ from: start - DAY, through: start - 100 });
  let t = await store.syncTrades(a);
  assert.deepEqual([t.points, t.counted, t.capped, await points(a)], [250, 2, 0, 1250]);
  await send({ from: start - 200, through: Math.min(start + 50, now()) });
  t = await store.syncTrades(a);
  assert.deepEqual([t.points, t.counted, t.capped, await points(a)], [0, 3, 0, 1250]);
  assert.equal((await q(`select credited, wp from early_trades where position = '14'`))[0].wp, 0);
  // Found late, an earlier position still earns what it would have.
  globalThis.__positions.set(a, [9, 10, 12, 14]);
  assert.equal((await store.syncTrades(a)).points, 50);
  // Only later positions: no first-option step, now or on asking again.
  const b = await join();
  globalThis.__positions.set(b, [15, 16]);
  assert.equal((await store.syncTrades(b)).points, 0);
  assert.equal((await store.syncTrades(b)).points, 0);
  assert.deepEqual([await points(b), await quests(b)], [1000, {}]);
  // One late, one early at once: the early one is the wallet's first.
  const c = await join();
  globalThis.__positions.set(c, [17]);
  await store.syncTrades(c);
  globalThis.__positions.set(c, [8, 17]);
  assert.deepEqual([(await store.syncTrades(c)).points, (await quests(c)).testnet], [200, 200]);
});

test("joining under the weekly path brings nothing, and its pass is an ordinary one", async () => {
  LIVE_NOW();
  const a = wallet();
  await store.signIn(a, null);
  const me = await store.getAccount(a);
  assert.deepEqual([me.points, me.breakdown, me.done], [0, true, []]);
  process.env.EARLY_WEEKLY = "shadow";
  const b = wallet();
  await store.signIn(b, null);
  assert.equal((await store.getAccount(b)).points, 100, "in shadow the earlier rules hold");
});

test("a friend who joined under the weekly path pays the inviter by the week; one from before, as before", async () => {
  LIVE_NOW();
  const x = (a) => ({ id: `x:${a}`, username: "h", followers: 20000, verified: true, createdAt: "2020-01-01T00:00:00.000Z" });
  const inviter = await join();
  const early = await join(inviter);
  assert.equal(await store.linkX(early, x(early)), "qualified");
  assert.equal(await points(inviter), 1545);
  const fresh = wallet();
  const [{ code }] = await q(`select code from early_users where address = $1`, [inviter]);
  await store.signIn(fresh, code);
  assert.equal(await store.linkX(fresh, x(fresh)), null);
  assert.equal(await points(inviter), 1545);
  assert.equal((await q(`select status from early_referral_rewards where referred = $1`, [fresh]))[0].status, "weekly");
});

// ---------------------------------------------------------------- the routes, and what a page would be told

const url = (path) => `http://writ.test${path}`;
const cookie = (a) => {
  const res = NextResponse.json({});
  startSession(res, a);
  return `writ_early=${res.cookies.get("writ_early").value}`;
};
const post = async (path, body, headers = {}) => {
  const { POST } = await import(`../app/api/early/${path}/route.ts`);
  const res = await POST(new NextRequest(url(`/api/early/${path}`), { method: "POST", headers, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const job = { authorization: `Bearer ${"w".repeat(40)}` };
const team = { authorization: `Bearer ${"a".repeat(40)}` };
const weekly = async (a) => {
  const { GET } = await import("../app/api/early/me/route.ts");
  return (await (await GET(new NextRequest(url("/api/early/me"), { headers: a ? { cookie: cookie(a) } : {} }))).json()).weekly;
};

test("the settings a week was worked out with stay beside it, with the lists; one misspelt or left out is refused by name", async (t) => {
  quiet(t);
  Object.assign(process.env, { EARLY_WEEKLY: "shadow", EARLY_WEEKLY_POOL: "80", EARLY_WEEKLY_POOL_BY: "joined", EARLY_WEEKLY_CAPS: caps("early:70,path_a:300"), EARLY_WEEKLY_REVIEW_RESERVE: "9" });
  const [a, b, c] = [await join(), await join(), await join()];
  await list("early", "proven", b, a);
  await list("path_a", "proven", c);
  const d = wallet();
  await list("path_a", "review", d);
  await full(a, W1);
  await readAll();
  const line = `shadow; weeks from ${W1}; compared from ${W1}; pool 80 by joining week; x_list in full; path_a 300; path_b in full; new_x takes no part; manual takes no part; early 70; nobody let in by hand; X accounts from before 2025-01-01; a review waits for a person; reserve 9; season 1; paid without approval`;
  const seen = await post("week/finalise", { apply: true }, job);
  assert.deepEqual([seen.body.report.status, seen.body.report.inForce], ["kept", line]);
  const read = async () => (await post("admin/week", {}, team)).body;
  let r = (await read()).record;
  assert.deepEqual([r.inForce, r.runs[0].settings.inForce, r.runs[0].settings.pool, r.runs[0].settings.caps, r.runs[0].settings.reviewReserve], [line, line, 80, { path_a: 300, early: 70 }, 9]);
  const { createHash } = await import("node:crypto");
  const print = (...of) => createHash("sha256").update(of.sort().join(",")).digest("hex");
  assert.deepEqual(r.runs[0].settings.lists, { early: { wallets: 2, review: 0, fingerprint: print(a, b) }, path_a: { wallets: 1, review: 1, fingerprint: print(c), reviewPrint: print(d) } });
  assert.equal(r.runs[0].settings.team, null, "nothing marks the team's own yet");
  // Changed since: the week keeps its own line.
  process.env.EARLY_WEEKLY_POOL = "81";
  r = (await read()).record;
  assert.match(r.inForce, /pool 81 /);
  assert.equal(r.runs[0].settings.inForce, line);
  // Misspelt: named, nothing worked out, and the record says so too.
  process.env.EARLY_WEEKLY_POOLBY = "joined";
  assert.deepEqual([(await post("week/finalise", { apply: true }, job)).status, (await post("week/finalise", {}, job)).body.error], [400, "EARLY_WEEKLY_POOLBY: there is no such setting."]);
  r = (await read()).record;
  assert.deepEqual([r.settings, r.inForce, r.runs.length], ["EARLY_WEEKLY_POOLBY: there is no such setting.", null, 1]);
  delete process.env.EARLY_WEEKLY_POOLBY;
  delete process.env.EARLY_WEEKLY_REVIEW_RESERVE;
  assert.equal((await post("week/finalise", { apply: true }, job)).body.error, "Not set: EARLY_WEEKLY_REVIEW_RESERVE.");
  // A mode that cannot be read keeps it off, and whoever holds a token is told why.
  process.env.EARLY_WEEKLY = "shadwo";
  assert.deepEqual([(await post("week/finalise", {}, job)).status, (await post("admin/week", {}, team)).status, (await post("week/finalise", {})).status], [400, 400, 401]);
  assert.match((await post("admin/week", {}, team)).body.error, /shadow, live or off/);
  process.env.EARLY_WEEKLY = "off";
  assert.deepEqual([(await post("week/finalise", {}, job)).status, (await post("admin/week", {}, team)).status], [404, 404]);
});

test("a visit is noted for the signed-in wallet on screen only, by the server's day, once", async () => {
  const [a, b] = [await join(), await join()];
  const days = () => q(`select address, day from early_week_visits`);
  assert.deepEqual((await post("week/visit", { address: a })).body, { recorded: false });
  assert.deepEqual((await post("week/visit", { address: b }, { cookie: cookie(a) })).body, { recorded: false });
  assert.deepEqual((await post("week/visit", {}, { cookie: cookie(a) })).body, { recorded: false });
  assert.equal((await post("week/visit", { address: a }, { cookie: cookie(a), origin: "http://elsewhere.test", host: "writ.test" })).status, 403);
  assert.deepEqual(await days(), []);
  for (let i = 0; i < 2; i++) assert.deepEqual((await post("week/visit", { address: a.toUpperCase().replace("0X", "0x"), day: "2020-01-01" }, { cookie: cookie(a) })).body, { recorded: true });
  assert.deepEqual(await days(), [{ address: a, day: wk.dayOf(now()) }]);
});

test("the job's routes take their own token and the team's its own", async () => {
  for (const p of ["week/positions", "week/finalise", "week/check"]) for (const h of [{}, team]) assert.equal((await post(p, {}, h)).status, 401, p);
  for (const h of [{}, job]) assert.equal((await post("admin/week", {}, h)).status, 401);
  assert.equal((await post("week/positions", { chainId: 1 }, job)).status, 400);
  assert.equal((await post("week/finalise", { week: "x" }, job)).status, 400);
  const a = await join();
  await full(a, W1);
  await readAll();
  assert.equal((await post("week/finalise", {}, job)).body.report.status, "preview");
  assert.equal((await post("week/finalise", { apply: true }, job)).body.report.status, "kept");
  const r = await post("admin/week", { mode: "live", week: W1 }, team);
  assert.deepEqual([r.body.record.runs.length, r.body.record.runs[0].paid, r.body.record.results[0].address], [1, 1, a]);
  assert.equal((await post("admin/week", { about: "nothing" }, team)).status, 400);
  assert.equal((await post("week/check", { week: W2, hits: [{ address: a, code: "k1" }], done: true }, job)).body.hits, 1);
  assert.equal((await post("admin/week", { about: "review", week: W2, wallets: [a], action: "clear", ...by }, team)).body.done.decided, 0);
  assert.equal((await post("admin/week", { about: "list", source: "path_a", state: "proven", wallets: [a], ...by }, team)).body.done.changed, 1);
});

test("the page is told the steps and what is final, and no WP before that", async () => {
  LIVE_NOW();
  process.env.EARLY_WEEKLY_FROM = W3;
  const a = await join();
  await proven(a);
  await db.tx((t) => ws.setTask(t, { week: RUNNING, title: "Read this", url: "https://writ.fi/x", question: "Which?", options: ["one", "two"], answer: 1 }));
  assert.equal((await weekly(null)).last, null);
  const task = (await weekly(a)).task;
  assert.deepEqual(task, { title: "Read this", url: "https://writ.fi/x", question: "Which?", options: ["one", "two"] }, "the answer stays here");
  await full(a, W3);
  assert.deepEqual((await weekly(a)).last, { week: W3, wp: null });
  assert.equal((await weekly(a)).earned, 0);
  await readAll();
  process.env.EARLY_WEEKLY_APPROVAL = "on";
  await run();
  assert.deepEqual((await weekly(a)).last, { week: W3, wp: null }, "worked out is not paid");
  await approve(W3);
  await run();
  const v = await weekly(a);
  assert.deepEqual([v.week, v.last, v.earned], [RUNNING, { week: W3, wp: 120 }, 120]);
  // The task: wrong, then right.
  assert.equal(await ws.learn(q, a, 0), "wrong");
  assert.notEqual(await ws.learn(q, a, 1), "wrong");
  assert.equal((await weekly(a)).learned, true);
  assert.equal(await points(a), 1120, "answering adds nothing by itself");
});

test("a wallet in review is told what everyone is while a week is being finalised", async () => {
  process.env.EARLY_WEEKLY_FROM = W3;
  const a = await join();
  await proven(a);
  await full(a, W3);
  await check(W3, [a]);
  await readAll();
  await run();
  await run();
  const v = await weekly(a);
  assert.deepEqual([v.last, v.earned], [{ week: W3, wp: null }, 0]);
  assert.doesNotMatch(JSON.stringify(v), /review|k1|check/i);
});

test("a wallet that earns none is shown its steps and nothing that says so", async () => {
  process.env.EARLY_WP_STOPS = "on";
  process.env.EARLY_WEEKLY_FROM = W3;
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  const a = await join();
  await full(a, W3);
  await stopIt(a);
  await readAll();
  await run();
  const v = await weekly(a);
  assert.deepEqual([v.last, v.earned], [null, 0]);
  assert.doesNotMatch(JSON.stringify(v), /block|stop|held|hold|review|proven|pool|cap/i);
});
