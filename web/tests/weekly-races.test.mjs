// WRIT_TEST_PG=postgres://... node --test web/tests/weekly-races.test.mjs
//
// The weekly path with everything happening at once, on a real Postgres: several
// processes work the weeks out and pay them, one of them killed again and again,
// while wallets are stopped, held and reviewed, visits and answers come in and
// the site credits the same wallets for other things. The books are then added
// up in the database. Skipped without WRIT_TEST_PG: PGlite has one connection.
// The database is wiped. WRIT_RACE_WALLETS sets the size. With WRIT_RACE_RESERVE (WP a
// week) cleared wallets are paid the rest out of a reserve, a week of it every two seconds.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PG = process.env.WRIT_TEST_PG;
const ROLE = process.env.WRIT_RACE_ROLE;
const N = Number(process.env.WRIT_RACE_WALLETS ?? 1200);
if (PG) await import("./store-harness.mjs");
const RESERVE = process.env.WRIT_RACE_RESERVE;
// A small pool beside a reserve, so that it has much to pay.
const POOL = N * (RESERVE ? 3 : 25);
const T0 = Number((process.env.WRIT_RACE_T0 ??= String(Date.now())));
/** With a reserve, time runs on: it is shared out once a week is over. */
const clock = () => Date.now() + (RESERVE ? 7 * 86_400_000 * Math.ceil((Date.now() - T0) / 2000) : 0);
const load = async () => {
  const { getDb } = await import("../lib/early/db.ts");
  const wk = await import("../lib/early/weekly.ts");
  const ws = await import("../lib/early/weeklyStore.ts");
  const stop = await import("../lib/early/wpStop.ts");
  const { deployment } = await import("../lib/deployments.ts");
  const RUNNING = wk.weekAt(Date.now() / 1000);
  const [W1, W2, W3] = [-3, -2, -1].map((k) => wk.shiftWeek(RUNNING, k));
  // The cap on path A is a third of what it asks for, the pool about a half.
  Object.assign(process.env, {
    EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: W1, EARLY_WEEKLY_APPROVAL: "off", EARLY_WP_STOPS: "on",
    EARLY_WEEKLY_POOL: String(POOL), EARLY_WEEKLY_CAPS: `path_a:${N * 10},new_x:${N * 20},early:none,manual:none`, EARLY_WEEKLY_X_BEFORE: "2025-01-01",
    EARLY_WEEKLY_POOL_BY: "none", EARLY_WEEKLY_MANUAL_MONTH: "none", EARLY_WEEKLY_SEASON: "1", EARLY_WEEKLY_REVIEW_DAYS: "none", EARLY_WEEKLY_CLAIM_DAYS: "none", EARLY_WEEKLY_REVIEW_RESERVE: String(RESERVE || "none"),
  });
  // The tables are made once, by the test: a server does that when it starts, not while it pays.
  return { db: ROLE ? await connect() : await getDb(), wk, ws, stop, C: { chainId: deployment.chainId, address: deployment.core.toLowerCase() }, weeks: [W1, W2, W3] };
};
/** The connections db.ts makes. */
const connect = async () => {
  const { default: postgres } = await import("postgres");
  const sql = postgres(PG, { max: 3, prepare: false, onnotice: () => {} });
  const query = (c) => (text, params = []) => c.unsafe(text, params);
  return { query: query(sql), tx: (fn) => sql.begin((t) => fn(query(t))) };
};
const addr = (i) => `0x${i.toString(16).padStart(40, "0")}`;
const pick = () => addr(1 + Math.floor(Math.random() * N));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (o) => process.stdout.write(`@${JSON.stringify(o)}\n`);
const by = { by: "race", note: "in a test" };

/** What each process does until it is told to stop (or is killed). */
const ROLES = {
  async pay({ db, ws, C }) {
    const r = await ws.finalise(db, C, { apply: true }, clock());
    if (r.status === "kept") say({ kept: r.week });
    if (r.pay?.failed) say({ failed: r.pay.failed });
    return r.status === "none" && r.pay.left === 0 ? 100 : 0;
  },
  async stop({ db, stop }) {
    const address = pick();
    const stops = stop.readStops({ stops: [{ address, rule: "A", version: "wp-gates/1", source: "watch", evidence: { sample: 1 }, evidenceTxs: [`0x${"ab".repeat(32)}`], finalBlock: 100, detectedAt: Math.floor(Date.now() / 1000) - 60 }] });
    await db.tx((q) => stop.recordStops(q, stops));
    const [u] = await db.query(`select points from early_users where address = $1`, [address]);
    say({ fixed: address, points: u.points });
    return 40;
  },
  // As the reviewed hold does it: the balance is locked, then fixed; the trigger refuses from then on.
  async hold({ db }) {
    const address = pick();
    const points = await db.tx(async (q) => {
      const [u] = await q(`select points from early_users where address = $1 for update`, [address]);
      await q(`insert into race_held values ($1) on conflict do nothing`, [address]);
      return u.points;
    });
    say({ fixed: address, points });
    return 40;
  },
  async review({ db, ws, weeks }) {
    const week = weeks[Math.floor(Math.random() * 3)];
    const rows = await db.query(`select address from early_week_results where week = $1 and review is not null and decision is null and outcome is null order by random() limit 5`, [week]);
    if (rows.length) await db.tx((q) => ws.decideReview(q, { week, wallets: rows.map((r) => r.address), action: Math.random() < 0.7 ? "clear" : "refuse", ...by }));
    return 20;
  },
  // The site's own writes on the same wallets: a step credited, and a row locked first as counting positions does.
  async site({ db, stop, ws }) {
    const address = pick();
    const t = performance.now();
    await db.tx(async (q) => {
      await stop.lockWpState(q, address);
      await q(`select address from early_users where address = $1 for update`, [address]);
      const held = (await q(`select 1 from race_held where address = $1`, [address])).length;
      if (!held) await stop.creditOnce(q, { address, quest: `gift:r${Math.floor(Math.random() * 1e9)}`, points: 7, detail: null });
    });
    say({ ms: performance.now() - t });
    await ws.recordVisit(db.query, pick());
    await ws.learn(db.query, pick(), 1);
    return 2;
  },
};

if (PG && ROLE) {
  const env = await load();
  say({ ready: true });
  for (;;) {
    try {
      await sleep(await ROLES[ROLE](env));
    } catch (err) {
      say({ error: `${ROLE}: ${err.message}` });
    }
  }
}

const start = (role, on) => {
  const p = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, WRIT_RACE_ROLE: role }, stdio: ["ignore", "pipe", "ignore"] });
  let rest = "";
  p.stdout.on("data", (d) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop();
    for (const l of lines) if (l.startsWith("@")) on(JSON.parse(l.slice(1)));
  });
  p.gone = new Promise((done) => p.on("exit", done));
  return p;
};

if (!ROLE) test("weeks worked out and paid while everything else goes on: the books add up", { skip: !PG && "WRIT_TEST_PG is not set", timeout: 600_000 }, async () => {
  const { db, ws, wk, C, weeks } = await load();
  const [W1] = weeks;
  const q = async (...a) => [...(await db.query(...a))];
  await q(`create table if not exists race_held (address text primary key)`);
  await q(`create or replace function public.writ_wp_held_20261218(who text) returns boolean language sql stable as $$ select exists (select 1 from race_held where address = lower(who)) $$`);
  await q(`create or replace function race_refuse() returns trigger language plpgsql as $$ begin
    if new.points <> old.points and public.writ_wp_held_20261218(new.address) then raise exception 'points are held'; end if; return new; end $$`);
  await q(`create or replace trigger race_refuse before update on early_users for each row execute function race_refuse()`);
  const tables = (await q(`select tablename from pg_tables where schemaname = 'public' and (tablename like 'early_week%' or tablename in
    ('race_held', 'early_wp_stops', 'early_wp_checked', 'early_trades', 'early_quests', 'early_referral_rewards', 'early_users'))`)).map((t) => t.tablename);
  await q(`truncate ${tables.join(", ")} cascade`);

  // A quarter each: path B, path A, a linked X account, nothing. The first sixty, path B, invited the others.
  const wallet = (i) => `'0x' || lpad(to_hex(${i}), 40, '0')`;
  await q(`insert into early_users (address, code, points, joined_at, referred_by, x_id, x_created_at, x_snapshot_at)
    select ${wallet("i")}, 'R' || i, 1000, now() - interval '60 days', case when i > 60 then ${wallet("1 + i % 60")} end,
           case when i > 60 and i % 4 = 2 then 'x' || i end, '2020-01-01', '2026-12-01' from generate_series(1, $1::int) i`, [N]);
  await q(`insert into early_week_standing (address, state, source)
    select ${wallet("i")}, 'proven', case when i <= 60 or i % 4 = 0 then 'path_b' else 'path_a' end from generate_series(1, $1::int) i where i <= 60 or i % 4 in (0, 1)`, [N]);
  for (const [k, w] of weeks.entries()) {
    const fix = wk.expiryOf(w);
    await q(`insert into early_week_positions (chain_id, contract, position, address, opened_at, expiry, ended, ended_at)
      select $1::int, $2::text, ($3::int * 1000000 + i)::text, ${wallet("i")}, to_timestamp($4::float8 - 360000), to_timestamp($4::float8), 'settled', to_timestamp($4::float8 + 60)
        from generate_series(1, $5::int) i`, [C.chainId, C.address, k + 1, fix, N]);
    await q(`insert into early_week_visits (address, day) select address, $1::text from early_users`, [w]);
    await q(`insert into early_week_learned (address, week) select address, $1::text from early_users where ascii(right(address, 1)) % 2 = 0`, [w]);
    // One in nine is named by the check.
    await db.tx(async (t) => {
      for (let i = 9; i <= N; i += 9 * 900) await ws.recordCheck(t, { week: w, hits: Array.from({ length: 900 }, (_, j) => i + 9 * j).filter((x) => x <= N).map((x) => ({ address: addr(x), code: "k1" })) });
      await ws.recordCheck(t, { week: w, done: true });
    });
  }
  await q(`insert into early_week_feed (id, since, through) values (1, to_timestamp($1::float8), now())`, [wk.opensAt(W1) - 100]);
  await q(`insert into early_wp_checked (id, through, final_block, version) values (1, now(), 5, 'v')`);
  await db.tx((t) => ws.setTask(t, { week: wk.weekAt(Date.now() / 1000), title: "Read", url: "https://writ.fi/x", question: "Which?", options: ["a", "b"], answer: 1 }));
  await q(`analyze`);
  const [d0] = await q(`select deadlocks::int as n from pg_stat_database where datname = current_database()`);

  const seen = { ms: [], fixed: new Map(), kept: [], errors: [], failed: 0 };
  const on = (m) => {
    if (m.ms !== undefined) seen.ms.push(m.ms);
    if (m.fixed && !seen.fixed.has(m.fixed)) seen.fixed.set(m.fixed, m.points);
    if (m.kept) seen.kept.push(m.kept);
    if (m.error) seen.errors.push(m.error);
    if (m.failed) seen.failed += m.failed;
  };
  const quantiles = () => {
    const s = seen.ms.splice(0).sort((a, b) => a - b);
    return { n: s.length, p50: +s[Math.floor(s.length / 2)]?.toFixed(1), p99: +s[Math.floor(s.length * 0.99)]?.toFixed(1), max: +s.at(-1)?.toFixed(1) };
  };
  const others = ["site", "site"].map((r) => start(r, on));
  while (seen.ms.length < 300) await sleep(100);
  const alone = quantiles();
  others.push(...["stop", "hold", "review"].map((r) => start(r, on)));
  const t0 = performance.now();
  const payers = ["pay", "pay", "pay"].map((r) => start(r, on));
  let kills = 0;
  let last = null;
  const due = async () => (await q(`select (3 - (select count(*) from early_week_runs))::int as runs,
    (select count(*) from early_week_results r where outcome is null and (review is null or decision = 'clear'))::int as left`))[0];
  for (;;) {
    // One more payer, killed wherever it is: at first in the working out, then in a payment.
    let ready;
    const up = new Promise((r) => (ready = r));
    const p = start("pay", (m) => (m.ready ? ready() : on(m)));
    await Promise.race([up, p.gone]);
    await sleep(20 + Math.random() * 400);
    p.kill("SIGKILL");
    await p.gone;
    kills++;
    last = await due();
    if (last.runs === 0 && last.left === 0) break;
    assert.ok(performance.now() - t0 < 400_000, `not finished: ${JSON.stringify(last)}`);
  }
  const took = Math.round(performance.now() - t0);
  const during = quantiles();
  for (const p of [...payers, ...others]) p.kill("SIGKILL");
  await Promise.all([...payers, ...others].map((p) => p.gone));

  // Whatever was left in review: decided here, with two runs at once.
  for (const week of weeks) {
    const rest = await q(`select address from early_week_results where week = $1 and review is not null and decision is null and outcome is null`, [week]);
    for (let i = 0; i < rest.length; i += 900) await db.tx((t) => ws.decideReview(t, { week, wallets: rest.slice(i, i + 900).map((r) => r.address), action: "clear", ...by }));
  }
  for (let left = 1; left; ) left = Math.max(...(await Promise.all([1, 2].map(() => ws.finalise(db, C, { apply: true }, clock())))).map((r) => r.pay.left));
  // What is still owed: a week of the reserve after another.
  for (let t = clock(), n = 0; (await q(`select 1 from early_week_results where rest = 'due' limit 1`)).length; n++) {
    assert.ok(n < 400, "the rest is never all paid");
    t += 7 * 86_400_000;
    await Promise.all([1, 2].map(() => ws.finalise(db, C, { apply: true }, t)));
  }
  for (let left = 1; left; ) left = (await ws.finalise(db, C, { apply: true }, clock())).pay.left;

  const none = async (what, text, params) => assert.deepEqual(await q(text, params), [], what);
  await none("a balance is not the sum of its ledger", `select u.address, u.points, 1000 + coalesce(s.n, 0) + coalesce(r.n, 0) as ledger from early_users u
    left join (select address, sum(points)::int n from early_quests group by 1) s on s.address = u.address
    left join (select inviter, sum(wp)::int n from early_week_referrals group by 1) r on r.inviter = u.address
    where u.points <> 1000 + coalesce(s.n, 0) + coalesce(r.n, 0) limit 5`);
  await none("a result and its ledger entry differ", `select r.week, r.address, r.week_paid, s.points from early_week_results r
    left join early_quests s on s.address = r.address and s.quest = 'week:' || r.week where r.week_paid <> coalesce(s.points, 0) limit 5`);
  await none("start bonuses and their entries differ", `select r.address, sum(r.start_paid) from early_week_results r left join early_quests s on s.address = r.address and s.quest = 'week-start'
    group by r.address, s.points having sum(r.start_paid) <> coalesce(s.points, 0) or sum(r.start_paid + r.rest_start) > 200 limit 5`);
  await none("a rest and its entries differ", `select r.address, sum(r.rest_week + r.rest_start) from early_week_results r left join (select address, sum(points) p from early_quests where quest like 'week%:rest:%' group by 1) s on s.address = r.address
    group by r.address, s.p having sum(r.rest_week + r.rest_start) <> coalesce(s.p, 0) limit 5`);
  await none("more than its own grant was paid", `select week, address from early_week_results where week_paid + start_paid + rest_week + rest_start > greatest(own_week + own_start, week_grant + start_grant) limit 5`);
  await none("a week's reserve was passed", `select source, sum(week_wp + start_wp) from early_week_rests group by source having sum(week_wp + start_wp) > ${RESERVE ?? 0} limit 5`);
  await none("something is left undone", `select week, address from early_week_results where outcome is null limit 5`);
  await none("a grant was paid while refused or stopped", `select week, address from early_week_results where outcome <> 'paid' and week_paid + start_paid > 0 limit 5`);
  await none("an inviter passed the season's limit", `select inviter, sum(wp) from early_week_referrals group by inviter having sum(wp) > 500`);
  await none("an inviter was paid for a week that was not", `select f.* from early_week_referrals f join early_week_results r on r.week = f.week and r.address = f.referred where r.outcome <> 'paid' or f.base_wp <> r.week_paid + r.rest_week limit 5`);
  // A cleared wallet is paid by its own fund; all others by the one that granted it.
  const spent = await q(`select week, case when review is not null and decision <> 'clear' then 'pool' else fund end as fund, sum(week_paid + start_paid + rest_week + rest_start)::int as wp,
    max(own_week + own_start - week_grant - start_grant)::int as more from early_week_results group by 1, 2 order by 1, 2`);
  const limits = { pool: POOL, path_a: N * 10, new_x: N * 20 };
  // With a reserve a cleared wallet's part is not of its source's limit but of the pool and the reserve, both checked.
  if (!RESERVE) for (const s of spent) assert.ok(s.wp <= (limits[s.fund] ?? Infinity), JSON.stringify(s));
  const granted = await q(`select week, sum(week_grant + start_grant)::int as wp from early_week_results where fund = 'pool' or review is not null group by 1`);
  for (const g of granted) assert.ok(g.wp <= limits.pool, JSON.stringify(g));
  for (const [address, points] of seen.fixed) assert.equal((await q(`select points from early_users where address = $1`, [address]))[0].points, points, `${address} was fixed and then moved`);
  assert.deepEqual(seen.kept.sort(), weeks.slice().sort().filter((w) => seen.kept.includes(w)), "a week was worked out twice");
  const [d1] = await q(`select deadlocks::int as n from pg_stat_database where datname = current_database()`);
  assert.equal(d1.n - d0.n, 0, "deadlocks");
  assert.deepEqual(seen.errors, []);
  const [out] = await q(`select count(*) filter (where outcome = 'paid')::int paid, count(*) filter (where outcome = 'blocked')::int blocked, count(*) filter (where outcome = 'denied')::int denied, count(*) filter (where decision = 'clear')::int cleared, count(*) filter (where attempts > 0)::int retried, sum(rest_week + rest_start)::int as fromreserve from early_week_results`);
  console.log(JSON.stringify({ wallets: N, tookMs: took, kills, fixedWhilePaying: seen.fixed.size, refusedByTheDatabase: seen.failed, ...out, siteAloneMs: alone, siteDuringMs: during, spent }));
});
