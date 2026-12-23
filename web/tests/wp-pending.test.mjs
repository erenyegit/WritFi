// node --test web/tests
//
// The first position's WP while they wait for their day to be checked
// (lib/early/wpPending.ts), through the site's own store and routes: in no
// balance and no rank until then, paid once, refused for a stopped wallet, the
// friend's referral decided with them, and the day's tiers left alone.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import "./store-harness.mjs";

const store = await import("../lib/early/store.ts");
const { getDb } = await import("../lib/early/db.ts");
const stop = await import("../lib/early/wpStop.ts");
const { NextRequest } = await import("next/server");

const db = await getDb();
const q = db.query;
const DAY = 86_400;
let n = 0;
let id = 0;
const wallet = () => `0xb1${(++n).toString(16).padStart(38, "0")}`;
const ids = (k) => Array.from({ length: k }, () => ++id);
const points = async (a) => (await q(`select points from early_users where address = $1`, [a]))[0].points;
const quests = async (a) => Object.fromEntries((await q(`select quest, points from early_quests where address = $1`, [a])).map((r) => [r.quest, r.points]));
const join = async (a, inviter) => {
  const [c] = inviter ? await q(`select code from early_users where address = $1`, [inviter]) : [];
  await store.signIn(a, c?.code ?? null);
};
const open = (a, ...p) => globalThis.__positions.set(a, [...(globalThis.__positions.get(a) ?? []), ...p]);
const xProfile = (a, over = {}) => ({ id: `x:${a}`, username: `h${a.slice(-6)}`, followers: 20000, verified: true, createdAt: "2020-01-01T00:00:00.000Z", ...over });
const midnight = () => Math.floor(Date.now() / 1000 / DAY) * DAY;
/** The wallet's position and its waiting WP, moved `days` back, as if that long had passed. */
const later = async (a, days = 1) => {
  await q(`update early_wp_pending set due_at = due_at - make_interval(days => $2), opened_at = opened_at - make_interval(days => $2) where address = $1`, [a, days]);
  await q(`update early_trades set counted_at = counted_at - make_interval(days => $2) where address = $1`, [a, days]);
};
const checked = (through = midnight()) => store.settleFirstOptions({ through, finalBlock: 100, version: "wp-gates/2" });
const finding = (address) => ({ address, rule: "A", version: "wp-gates/2", source: "writ-points-watch", evidence: { sample: 1 }, evidenceTxs: [`0x${"ab".repeat(32)}`], finalBlock: 100, detectedAt: Math.floor(Date.now() / 1000) - 60 });
const stopIt = (a) => db.tx((t) => stop.recordStops(t, stop.readStops({ stops: [finding(a)] })));
const release = (a) => db.tx((t) => stop.releaseStops(t, { address: a, by: "team", note: "looked at by hand" }));

beforeEach(async () => {
  process.env.EARLY_WP_STOPS = "on";
  process.env.EARLY_FIRST_OPTION_PENDING = "on";
  process.env.EARLY_STOPS_TOKEN = "s".repeat(40);
  await q(`delete from early_wp_checked`);
  await q(`update early_wp_pending set settled_at = now(), outcome = 'test' where settled_at is null`);
});

test("the first position's 200 WP wait: in no balance, no rank, no step done, and said to be pending", async () => {
  const a = wallet(), b = wallet();
  await join(a);
  await join(b);
  await q(`update early_users set points = 150 where address = $1`, [b]);
  open(a, ...ids(1));
  const t = await store.syncTrades(a);
  assert.deepEqual([t.points, t.pending, t.counted, t.added[0].points], [0, 200, 1, 0]);
  assert.equal(await points(a), 100);
  const me = await store.getAccount(a);
  assert.deepEqual([me.points, me.pending.firstOption, me.done.includes("testnet"), me.breakdown], [100, 200, false, true]);
  assert.ok(me.rank > (await store.getAccount(b)).rank, "150 WP rank above 100 with 200 waiting");
  assert.ok((await store.leaderboard(1000)).top.every((r) => r.points !== 300));
  assert.equal((await store.exportAll()).find((r) => r.address.toLowerCase() === a).points, 100);
  // Asking again starts nothing new.
  assert.deepEqual([(await store.syncTrades(a)).pending, (await store.completeQuest(a, "testnet", {}), await points(a))], [0, 100]);
});

test("they are added once, only when the whole day has been checked", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  assert.deepEqual(await checked(midnight()), { credited: 0, blocked: 0, referrals: 0, failed: 0, left: 0 }, "yesterday's check does not cover today");
  assert.equal(await points(a), 100);
  await later(a);
  await q(`delete from early_wp_checked`);
  assert.equal((await checked(midnight() - 1)).credited, 0, "a second short of the day's end");
  assert.equal(await points(a), 100, "a late check leaves them waiting");
  const [r1, r2] = await Promise.all([checked(), checked()]);
  assert.equal(r1.credited + r2.credited, 1, "two at once pay once");
  assert.equal((await checked()).credited, 0);
  assert.equal(await points(a), 300);
  const me = await store.getAccount(a);
  assert.deepEqual([me.pending, me.done.includes("testnet"), me.breakdown], [null, true, true]);
  await store.syncTrades(a);
  assert.equal(await points(a), 300);
});

test("with no check at all they wait, however long", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await later(a, 10);
  open(a, ...ids(1));
  assert.deepEqual([(await store.syncTrades(a)).points, await points(a)], [50, 150]);
  assert.equal((await store.getAccount(a)).pending.firstOption, 200);
  assert.equal((await checked()).credited, 1);
  assert.equal(await points(a), 350);
});

test("an older check never takes back a newer one", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await checked();
  await later(a);
  assert.equal((await checked(midnight() - 5 * DAY)).credited, 1);
});

/** Each day's WP for the same openings, with the first position waiting and without. */
async function run(days, waits) {
  if (!waits) delete process.env.EARLY_FIRST_OPTION_PENDING;
  const a = wallet();
  await join(a);
  const out = [];
  for (const counts of days) {
    for (const k of counts) {
      open(a, ...ids(k));
      const t = await store.syncTrades(a);
      out.push([t.points - (waits ? 0 : 200 * (out.length === 0)), t.capped]);
    }
    await later(a);
    if (waits) await checked();
  }
  const [r] = await q(`select count(*) filter (where credited)::int as credited, coalesce(sum(wp), 0)::int as wp from early_trades where address = $1`, [a]);
  const { trades } = await store.getAccount(a);
  process.env.EARLY_FIRST_OPTION_PENDING = "on";
  return { out, total: await points(a), ...r, trades };
}

test("the day's extra positions earn exactly as they do without the wait, whatever the order", async () => {
  for (const days of [[[1]], [[1, 1, 1]], [[3]], [[11]], [[12]], [[1, 11, 1]], [[1], [2], [12]], [[5, 8], [11, 1]], [[1, 2], [10], [3]]]) {
    const w = await run(days, true);
    const o = await run(days, false);
    assert.deepEqual(w, o, JSON.stringify(days));
  }
  const day = await run([[1, 11]], true);
  assert.deepEqual(day.out, [[0, 0], [2 * 50 + 8 * 40, 1]], "the first one uses none of the day's ten");
  assert.equal(day.total, 100 + 200 + 420);
});

test("a wallet stopped while they wait gets 0 WP on record, and nothing says otherwise", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await stopIt(a);
  let me = await store.getAccount(a);
  assert.deepEqual([me.pending, me.points, me.breakdown, me.done.includes("testnet")], [null, 100, false, true], "no pending WP are promised to it");
  await store.syncTrades(a);
  assert.equal((await quests(a)).testnet, undefined, "still to be settled with its day");
  await later(a);
  assert.deepEqual(await checked(), { credited: 0, blocked: 1, referrals: 0, failed: 0, left: 0 });
  assert.equal((await quests(a)).testnet, 0);
  await release(a);
  await store.syncTrades(a);
  await checked();
  assert.equal(await points(a), 100);
  me = await store.getAccount(a);
  assert.deepEqual([me.pending, me.breakdown], [null, false]);
});

test("released before its day is settled, a wallet gets them like anyone", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await stopIt(a);
  await store.syncTrades(a);
  await release(a);
  assert.equal((await store.getAccount(a)).pending.firstOption, 200);
  await later(a);
  assert.equal((await checked()).credited, 1);
  assert.equal(await points(a), 300);
});

test("a first position counted after the stop never waits: 0 WP at once", async () => {
  const a = wallet();
  await join(a);
  await stopIt(a);
  open(a, ...ids(2));
  assert.deepEqual([(await store.syncTrades(a)).pending, (await quests(a)).testnet, await points(a)], [0, 0, 100]);
  assert.equal((await q(`select 1 from early_wp_pending where address = $1`, [a])).length, 0);
});

test("a friend's referral waits with the friend's first position and is paid with it", async () => {
  const inviter = wallet(), friend = wallet();
  await join(inviter);
  await join(friend, inviter);
  open(friend, ...ids(1));
  await store.syncTrades(friend);
  assert.equal(await store.linkX(friend, xProfile(friend)), null);
  let me = await store.getAccount(inviter);
  // 120 for the referral, 350 for 10K+ followers, 75 for a verified account.
  assert.deepEqual([me.points, me.referrals.counted, me.referrals.points, me.pending], [100, 0, 0, { firstOption: 0, after: null, friends: 1, friendsPoints: 545 }]);
  await store.linkX(friend, xProfile(friend));
  await later(friend);
  assert.deepEqual(await checked(), { credited: 1, blocked: 0, referrals: 1, failed: 0, left: 0 });
  me = await store.getAccount(inviter);
  assert.deepEqual([me.points, me.referrals.counted, me.referrals.points, me.referrals.recent[0].total, me.pending], [645, 1, 545, 545, null]);
  assert.equal(await store.linkX(friend, xProfile(friend)), null);
  await checked();
  assert.equal(await points(inviter), 645);
});

test("a stop on either side while the referral waits: it pays nothing, then or after a release", async () => {
  for (const side of ["friend", "inviter"]) {
    const inviter = wallet(), friend = wallet();
    await join(inviter);
    await join(friend, inviter);
    open(friend, ...ids(1));
    await store.syncTrades(friend);
    await store.linkX(friend, xProfile(friend));
    const stopped = side === "friend" ? friend : inviter;
    await stopIt(stopped);
    assert.equal((await store.getAccount(inviter)).pending, null, "not shown as waiting");
    await later(friend);
    const r = await checked();
    assert.deepEqual([r.referrals, r.credited], [0, side === "friend" ? 0 : 1]);
    const [row] = await q(`select status, total_wp, base_wp, audience_wp from early_referral_rewards where referred = $1`, [friend]);
    assert.deepEqual(row, { status: `${side === "friend" ? "referred" : "inviter"}_stopped`, total_wp: 0, base_wp: 0, audience_wp: 0 });
    await release(stopped);
    await store.linkX(friend, xProfile(friend));
    await checked();
    assert.equal(await points(inviter), 100);
  }
});

test("a friend with nothing waiting pays at once, as before", async () => {
  const inviter = wallet(), early = wallet(), settled = wallet();
  await join(inviter);
  await join(early, inviter);
  await join(settled, inviter);
  assert.equal(await store.linkX(early, xProfile(early)), "qualified");
  open(settled, ...ids(1));
  await store.syncTrades(settled);
  await later(settled);
  await checked();
  assert.equal(await store.linkX(settled, xProfile(settled)), "qualified");
  assert.equal(await points(inviter), 100 + 2 * 545);
});

test("the ten referrals with base WP: waiting ones count when they are decided", async () => {
  const inviter = wallet();
  await join(inviter);
  await q(`update early_users set referrals = 9 where address = $1`, [inviter]);
  const friends = [wallet(), wallet()];
  for (const f of friends) {
    await join(f, inviter);
    open(f, ...ids(1));
    await store.syncTrades(f);
    await store.linkX(f, xProfile(f, { followers: 0, verified: false }));
  }
  const { pending } = await store.getAccount(inviter);
  assert.deepEqual([pending.friends, pending.friendsPoints], [2, 120], "what is shown is what they can bring");
  for (const f of friends) await later(f);
  assert.equal((await checked()).referrals, 2);
  assert.equal(await points(inviter), 220);
});

test("turned off, new first positions are paid at once and those waiting still wait for the check", async () => {
  const a = wallet(), b = wallet();
  await join(a);
  await join(b);
  open(a, ...ids(1));
  await store.syncTrades(a);
  delete process.env.EARLY_FIRST_OPTION_PENDING;
  open(b, ...ids(1));
  assert.deepEqual([(await store.syncTrades(b)).points, (await store.syncTrades(a)).points], [200, 0]);
  await later(a);
  delete process.env.EARLY_WP_STOPS;
  await stopIt(a);
  assert.equal((await checked()).credited, 1, "stops off: a finding on record changes nothing");
  assert.equal(await points(a), 300);
});

test("a day too big for one call is finished by the next ones", async () => {
  const many = Array.from({ length: 205 }, wallet);
  await q(`insert into early_users (address, code, points) select a, 'P' || i, 0 from unnest($1::text[]) with ordinality as t(a, i)`, [many]);
  await q(`insert into early_wp_pending (address, points, due_at) select a, 200, now() - interval '2 days' from unnest($1::text[]) as a`, [many]);
  const first = await checked();
  assert.ok(first.credited > 0 && first.credited <= 200 && first.left > 0, JSON.stringify(first));
  let calls = 1;
  while ((await checked()).left && ++calls < 20);
  const [{ lo, hi }] = await q(`select min(points)::int as lo, max(points)::int as hi from early_users where address = any($1::text[])`, [many]);
  assert.deepEqual([lo, hi], [200, 200]);
});

test("one that cannot be settled is reported and holds up nobody else", async () => {
  const [bad, good] = [wallet(), wallet()];
  for (const a of [bad, good]) {
    await join(a);
    open(a, ...ids(1));
    await store.syncTrades(a);
    await later(a);
  }
  await q(`create function pg_temp_guard() returns trigger language plpgsql as $$ begin if new.address = '${bad}' and new.points > 100 then raise exception 'refused'; end if; return new; end $$`);
  await q(`create trigger t_guard before update on early_users for each row execute function pg_temp_guard()`);
  try {
    const r = await checked();
    assert.deepEqual([r.credited, r.failed, r.left], [1, 1, 1]);
    assert.deepEqual([await points(bad), (await quests(bad)).testnet, await points(good)], [100, undefined, 300], "all of it or none");
  } finally {
    await q(`drop trigger t_guard on early_users`);
    await q(`drop function pg_temp_guard()`);
  }
  assert.equal((await checked()).credited, 1);
});

test("the watch's endpoint: its own secret, and a check that makes sense", async () => {
  const { POST } = await import("../app/api/early/stops/checked/route.ts");
  const call = async (token, body) => {
    const res = await POST(new NextRequest("http://localhost/x", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return [res.status, await res.json()];
  };
  const good = { through: midnight(), finalBlock: 5, version: "wp-gates/2" };
  assert.equal((await call("x".repeat(40), good))[0], 401);
  for (const bad of [{ through: midnight() + 2 * DAY }, { through: 5 }, { through: null }, { finalBlock: 0 }, { version: "a b" }]) assert.equal((await call("s".repeat(40), { ...good, ...bad }))[0], 400);
  assert.equal((await q(`select 1 from early_wp_checked`)).length, 0);
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await later(a);
  const [status, body] = await call("s".repeat(40), good);
  assert.deepEqual([status, body.settled.credited, body.settled.left], [200, 1, 0]);
});

test("a wallet held after a review keeps its fixed balance when its day is settled", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(1));
  await store.syncTrades(a);
  await q(`create function public.writ_wp_held_20261218(who text) returns boolean language sql stable as $$ select lower(who) = '${a}' $$`);
  try {
    await later(a);
    for (const flag of ["", "on"]) {
      process.env.EARLY_WP_STOPS = flag;
      const r = await checked();
      if (!flag) assert.deepEqual([r.blocked, r.failed], [1, 0]);
      assert.equal(await points(a), 100);
    }
  } finally {
    await q(`drop function public.writ_wp_held_20261218(text)`);
  }
});
