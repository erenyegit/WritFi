// node --test web/tests
//
// WP stops (lib/early/wpStop.ts) through the site's own store and routes on a
// real Postgres engine: every way to earn WP, both sides of a referral, what a
// release does and does not pay, and the reviewed hold left as it is.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import "./store-harness.mjs";

const store = await import("../lib/early/store.ts");
const { getDb } = await import("../lib/early/db.ts");
const stop = await import("../lib/early/wpStop.ts");
const { NextRequest } = await import("next/server");

const db = await getDb();
const q = db.query;
const CORE = "0xca0470b69c5fb9f28c64d65228f3e4879b85b4f2";
const TX = `0x${"ab".repeat(32)}`;
let n = 0;
const wallet = () => `0x${(++n).toString(16).padStart(40, "a")}`;
const points = async (a) => (await q(`select points from early_users where address = $1`, [a]))[0]?.points;
const quests = async (a) => Object.fromEntries((await q(`select quest, points from early_quests where address = $1`, [a])).map((r) => [r.quest, r.points]));
const finding = (address, rule = "A", more = {}) => ({
  address, rule, version: "wp-gates/1", source: "writ-points-watch", evidence: { sample: 1 }, evidenceTxs: [TX],
  finalBlock: 100, detectedAt: Math.floor(Date.now() / 1000) - 60, ...more,
});
const record = (...f) => db.tx((t) => stop.recordStops(t, stop.readStops({ stops: f })));
const by = (address, note = "looked at by hand") => ({ address, by: "team", note });
const release = (a) => db.tx((t) => stop.releaseStops(t, by(a)));
const X_OLD = "2020-01-01T00:00:00.000Z";
const linkRow = (a, over = {}) =>
  q(`update early_users set x_id = $2, x_handle = $3, x_followers = 20000, x_verified = true, x_created_at = $4 where address = $1`, [a, `x:${a}`, `h${a.slice(-6)}`, over.created ?? X_OLD]);
const xProfile = (a) => ({ id: `x:${a}`, username: `h${a.slice(-6)}`, followers: 20000, verified: true, createdAt: X_OLD });
const join = async (a, inviter) => {
  const [c] = inviter ? await q(`select code from early_users where address = $1`, [inviter]) : [];
  await store.signIn(a, c?.code ?? null);
};
const open = (a, ...ids) => globalThis.__positions.set(a, [...(globalThis.__positions.get(a) ?? []), ...ids]);
let id = 0;
const ids = (k) => Array.from({ length: k }, () => ++id);

/** Every step there is, one by one, as the routes call them. */
async function everything(a) {
  await linkRow(a);
  globalThis.__x = true;
  const [{ code }] = await q(`select code from early_users where address = $1`, [a]);
  globalThis.__post = { authorId: `x:${a}`, codes: [code] };
  globalThis.__reply = { authorId: `x:${a}`, repliedTo: ["2100000000000000002"] };
  const s = `https://x.com/h/status/${1000 + n}${id}`;
  await store.completeQuest(a, "follow_x", {});
  await store.completeQuest(a, "post_x", { url: s });
  await store.completeQuest(a, "repost_x", {});
  await store.openArticle(a);
  const out = [
    await store.confirmLike(a, "c", "v", "r"),
    await store.confirmArticle(a, "b", "c", "v", "r"),
    await store.confirmAnnouncement(a, "beta_announcement", "c", "v", "r"),
    await store.confirmAnnouncement(a, "final_wave", "c", "v", "r"),
    await store.confirmSettledLike(a, "c", "v", "r"),
    await store.confirmFridayReply(a, `9${n}${id}`, "c", "v", "r"),
  ];
  globalThis.__x = false;
  return out;
}

beforeEach(() => {
  process.env.EARLY_WP_STOPS = "on";
  process.env.EARLY_STOPS_TOKEN = "s".repeat(40);
  process.env.EARLY_ADMIN_TOKEN = "a".repeat(40);
});

test("a wallet with no stop earns from every step, as before", async () => {
  const a = wallet();
  await join(a);
  open(a, ...ids(3));
  const t = await store.syncTrades(a);
  assert.equal(t.points, 300);
  const seen = await everything(a);
  assert.deepEqual(seen, ["liked", "articledone", "announcedone", "finalwavedone", "settleddone", "fridaydone"]);
  const all = await quests(a);
  assert.ok(Object.keys(all).length >= 11, JSON.stringify(all));
  assert.ok(Object.values(all).every((p) => p > 0));
  assert.equal(await points(a), Object.values(all).reduce((x, y) => x + y, 0) + 100);
  assert.equal((await store.getAccount(a)).breakdown, true);
});

test("a stopped wallet keeps its balance and earns nothing more, from any step, position or gift", async () => {
  const a = wallet();
  await join(a);
  const had = await points(a);
  assert.ok(had > 0);
  const r = await record(finding(a));
  assert.deepEqual({ added: r.added, wallets: r.wallets, accounts: r.accounts, points: r.points }, { added: 1, wallets: 1, accounts: 1, points: had });
  open(a, ...ids(4));
  const t = await store.syncTrades(a);
  assert.deepEqual([t.counted, t.points, t.held], [4, 0, true]);
  const seen = await everything(a);
  assert.deepEqual(seen, ["likeseen", "articleseen", "announceseen", "finalwaveseen", "settledseen", "fridayseen"], "no notice names WP");
  const g = await store.giftPoints({ id: "wave_x", points: 250, wallets: [a], apply: true });
  assert.equal(g.stopped.length, 1);
  assert.equal(g.credit.length, 0);
  assert.equal(await points(a), had, "not one WP added, none taken");
  const all = await quests(a);
  assert.equal(Object.values(all).filter((p) => p > 0).length, 1, "only what it had before the stop");
  const me = await store.getAccount(a);
  assert.equal(me.points, had);
  assert.equal(me.breakdown, false);
});

test("a wallet stopped before it signs up starts with 0 WP", async () => {
  const a = wallet();
  await record(finding(a, "B"));
  await join(a);
  assert.equal(await points(a), 0);
  assert.deepEqual(await quests(a), { waitlist: 0 });
});

test("a release pays for nothing done meanwhile, and the wallet earns again from then on", async () => {
  const a = wallet();
  await join(a);
  const had = await points(a);
  await record(finding(a));
  open(a, ...ids(3));
  await store.syncTrades(a);
  await everything(a);
  await store.giftPoints({ id: "wave_r", points: 250, wallets: [a], apply: true });
  assert.deepEqual(await release(a), ["A"]);
  // Every retry there is.
  await everything(a);
  await store.syncTrades(a);
  await store.completeQuest(a, "testnet", {});
  assert.deepEqual((await store.giftPoints({ id: "wave_r", points: 250, wallets: [a], apply: true })).already.length, 1);
  assert.equal(await points(a), had);
  assert.equal((await store.getAccount(a)).breakdown, false, "its steps at 0 WP are not shown as paid");
  // A new position is an extra position, at the day's first tier: the 200 WP are not paid late.
  open(a, ...ids(12));
  const t = await store.syncTrades(a);
  assert.deepEqual([t.points, t.capped], [2 * 50 + 8 * 40, 2]);
  assert.equal(await points(a), had + 420);
  // Making up for it is a gift of its own.
  assert.equal((await store.giftPoints({ id: "makeup_1", points: 100, wallets: [a], apply: true })).credit.length, 1);
  assert.equal(await points(a), had + 520);
});

test("a referral pays the inviter nothing when either side is stopped, then or later", async () => {
  for (const side of ["friend", "inviter"]) {
    const inviter = wallet(), friend = wallet();
    await join(inviter);
    await join(friend, inviter);
    const had = await points(inviter);
    await record(finding(side === "friend" ? friend : inviter));
    assert.equal(await store.linkX(friend, xProfile(friend)), null);
    const [row] = await q(`select status, total_wp from early_referral_rewards where referred = $1`, [friend]);
    assert.deepEqual(row, { status: side === "friend" ? "referred_stopped" : "inviter_stopped", total_wp: 0 });
    await release(side === "friend" ? friend : inviter);
    await store.linkX(friend, xProfile(friend));
    assert.equal(await points(inviter), had);
    assert.equal((await q(`select referrals from early_users where address = $1`, [inviter]))[0].referrals, 0);
  }
});

test("a referral between wallets that are not stopped pays as before", async () => {
  const inviter = wallet(), friend = wallet();
  await join(inviter);
  await join(friend, inviter);
  const had = await points(inviter);
  assert.equal(await store.linkX(friend, xProfile(friend)), "qualified");
  assert.ok((await points(inviter)) > had);
});

test("followers found in the background are not credited to a stopped wallet, nor picked again", async () => {
  const a = wallet(), other = wallet();
  await join(a);
  await join(other);
  await linkRow(a);
  await linkRow(other);
  await q(`insert into early_x_followers (x_id, username) values ($1, 'a'), ($2, 'b') on conflict do nothing`, [`x:${a}`, `x:${other}`]);
  await record(finding(a));
  const had = await points(a), otherHad = await points(other);
  globalThis.__x = true;
  await store.completeQuest(other, "follow_x", {});
  globalThis.__x = false;
  assert.equal(await points(a), had);
  assert.equal((await quests(a)).follow_x, 0);
  assert.ok((await points(other)) > otherHad);
});

test("two reasons: the wallet is stopped until the last one is released", async () => {
  const a = wallet();
  await join(a);
  await record(finding(a, "A"), finding(a, "C"));
  await q(`update early_wp_stops set released_at = now() where address = $1 and rule = 'A'`, [a]);
  assert.equal((await stop.wpState(q, a)).stopped, true);
  assert.deepEqual(await release(a), ["C"]);
  assert.equal((await stop.wpState(q, a)).stopped, false);
});

test("the same finding again changes nothing, and never opens a released stop; a new rule does", async () => {
  const a = wallet();
  await join(a);
  await record(finding(a));
  let r = await record(finding(a, "A", { evidence: { sample: 1 } }));
  assert.deepEqual([r.added, r.wallets, r.known], [0, 0, 1]);
  assert.deepEqual((await stop.walletStops(q, a)).stops[0].evidence, { sample: 1 }, "the first reason is kept");
  await release(a);
  r = await record(finding(a, "A", { version: "wp-gates/2" }));
  assert.deepEqual([r.added, r.released], [0, 1]);
  assert.equal((await stop.wpState(q, a)).stopped, false);
  r = await record(finding(a, "B"));
  assert.equal(r.wallets, 1);
  assert.equal((await stop.wpState(q, a)).stopped, true);
  // The team can take its release back.
  await release(a);
  assert.deepEqual(await db.tx((t) => stop.reopenStops(t, by(a))), ["A", "B"]);
  assert.equal((await stop.wpState(q, a)).stopped, true);
  assert.deepEqual((await stop.walletStops(q, a)).log.map((l) => `${l.action} ${l.rule}`), [
    "stop A", "release A", "stop B", "release B", "reopen A", "reopen B",
  ]);
});

test("an exempt wallet is never stopped, and exempting one releases it", async () => {
  const a = wallet();
  await join(a);
  await record(finding(a));
  assert.deepEqual(await db.tx((t) => stop.exemptWallet(t, by(a, "team wallet"), true)), ["A"]);
  const r = await record(finding(a, "B"), finding(a, "C"));
  assert.deepEqual([r.added, r.exempt], [0, 2]);
  assert.equal((await stop.wpState(q, a)).stopped, false);
  await assert.rejects(db.tx((t) => stop.reopenStops(t, by(a))), /exempt/);
  await db.tx((t) => stop.exemptWallet(t, by(a), false));
  assert.equal((await record(finding(a, "B"))).added, 1);
});

test("while stops are off they are recorded and change nothing", async () => {
  delete process.env.EARLY_WP_STOPS;
  const inviter = wallet(), a = wallet();
  await join(inviter);
  const r = await record(finding(a));
  assert.equal(r.enforced, false);
  await join(a, inviter);
  open(a, ...ids(2));
  assert.equal((await store.syncTrades(a)).points, 250);
  assert.equal(await store.linkX(a, xProfile(a)), "qualified");
  assert.equal((await store.getAccount(a)).breakdown, true);
  assert.equal((await stop.walletStops(q, a)).stops.length, 1);
});

test("the reviewed hold stays as it is: 2 WP, not one more, with stops on or off", async () => {
  const a = wallet(), inviter = wallet();
  await join(inviter);
  await join(a, inviter);
  await q(`update early_users set points = 2 where address = $1`, [a]);
  await q(`create table public.writ_wp_hold_t (address text primary key, released_at timestamptz)`);
  await q(`create function public.writ_wp_held_20261218(who text) returns boolean language sql stable as
    $$ select exists (select 1 from public.writ_wp_hold_t h where h.address = lower(who) and h.released_at is null) $$`);
  await q(`create function public.writ_wp_guard_20261218() returns trigger language plpgsql as $$ begin
    if new.points is distinct from 2 and public.writ_wp_held_20261218(new.address) then raise exception 'WP_RESTRICTED'; end if;
    return new; end $$`);
  await q(`create trigger writ_wp_guard_20261218 after insert or update on public.early_users
    for each row execute function public.writ_wp_guard_20261218()`);
  try {
    await q(`insert into public.writ_wp_hold_t (address) values ($1)`, [a]);
    delete process.env.EARLY_WP_STOPS;
    open(a, ...ids(2));
    assert.equal((await store.syncTrades(a)).points, 0);
    assert.equal((await quests(a)).testnet, undefined, "off: nothing about a held wallet differs from today");
    process.env.EARLY_WP_STOPS = "on";
    // Stopped as well: it stays held at 2, and lifting the stop does not lift the hold.
    const r = await record(finding(a));
    assert.equal(r.held, 1);
    await everything(a);
    await store.giftPoints({ id: "wave_h", points: 250, wallets: [a], apply: true });
    await release(a);
    open(a, ...ids(2));
    assert.equal((await store.syncTrades(a)).points, 0);
    assert.equal(await points(a), 2);
    const had = await points(inviter);
    await q(`update early_users set referral_locked_at = null where address = $1`, [a]);
    await store.linkX(a, xProfile(a));
    assert.equal((await q(`select status from early_referral_rewards where referred = $1`, [a]))[0].status, "referred_held");
    assert.equal(await points(inviter), had);
  } finally {
    await q(`drop trigger writ_wp_guard_20261218 on public.early_users`);
    await q(`drop function public.writ_wp_guard_20261218()`);
    await q(`drop function public.writ_wp_held_20261218(text)`);
    await q(`drop table public.writ_wp_hold_t`);
  }
});

test("malformed findings and decisions are refused whole", async () => {
  const good = finding(wallet());
  for (const bad of [
    {}, { address: "0x12" }, { rule: "D" }, { version: "" }, { source: "a b" }, { evidence: null }, { evidence: { x: "y".repeat(5000) } },
    { evidenceTxs: [] }, { evidenceTxs: ["0x1"] }, { finalBlock: 0 }, { finalBlock: "x" }, { detectedAt: 5 }, { detectedAt: 9_999_999_999 },
  ]) {
    if (!Object.keys(bad).length) assert.throws(() => stop.readStops({}), /no stops/);
    else assert.throws(() => stop.readStops({ stops: [good, { ...good, ...bad }] }), /Stop 2/);
  }
  assert.throws(() => stop.readStops({ stops: Array(201).fill(good) }), /At most 200/);
  assert.throws(() => stop.readDecision({ address: good.address, by: "x", note: "because" }), /who/);
  assert.throws(() => stop.readDecision({ address: good.address, by: "team", note: "" }), /reason/);
  assert.equal((await q(`select 1 from early_wp_stops where address = $1`, [good.address])).length, 0);
});

const call = async (route, token, body) => {
  const { POST } = await import(`../app/api/early/${route}/route.ts`);
  const res = await POST(new NextRequest("http://localhost/x", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  return [res.status, await res.json()];
};

test("the watch's endpoint: its own secret, a preview that writes nothing, then the stops", async () => {
  const a = wallet();
  await join(a);
  const body = { stops: [finding(a)] };
  assert.equal((await call("stops", "a".repeat(40), body))[0], 401, "the admin token does not open it");
  const [s1, preview] = await call("stops", "s".repeat(40), body);
  assert.deepEqual([s1, preview.applied, preview.report.wallets], [200, false, 1]);
  assert.equal((await stop.walletStops(q, a)).stops.length, 0);
  const [, applied] = await call("stops", "s".repeat(40), { ...body, apply: true });
  assert.deepEqual([applied.applied, applied.report.added], [true, 1]);
  assert.equal((await stop.wpState(q, a)).stopped, true);
  assert.equal((await call("stops", "s".repeat(40), { stops: [{}] }))[0], 400);
  process.env.EARLY_STOPS_TOKEN = "short";
  assert.equal((await call("stops", "short", body))[0], 503);
});

test("the team's endpoint: reads one wallet, releases it with a name and a reason, needs the admin token", async () => {
  const a = wallet();
  await join(a);
  await record(finding(a));
  assert.equal((await call("admin/stops", "s".repeat(40), { address: a }))[0], 401, "the watch's secret does not open it");
  const [, seen] = await call("admin/stops", "a".repeat(40), { address: a.toUpperCase().replace("0X", "0x") });
  assert.equal(seen.wallet.stops[0].rule, "A");
  assert.equal((await call("admin/stops", "a".repeat(40), { address: a, action: "release", by: "", note: "" }))[0], 400);
  assert.equal((await call("admin/stops", "a".repeat(40), { address: a, action: "toString", by: "me", note: "because" }))[0], 400);
  const [, out] = await call("admin/stops", "a".repeat(40), { address: a, action: "release", by: "Eren", note: "a real user" });
  assert.deepEqual([out.wallet.stops[0].releasedBy, out.wallet.stops[0].note], ["Eren", "a real user"]);
  assert.equal((await stop.wpState(q, a)).stopped, false);
});

test("crediting and stopping at once: nothing is credited after the stop is in", { skip: !process.env.WRIT_TEST_PG && "needs a server: WRIT_TEST_PG" }, async () => {
  const { default: postgres } = await import("postgres");
  const other = postgres(process.env.WRIT_TEST_PG, { max: 4, prepare: false });
  try {
    for (let round = 0; round < 40; round++) {
      const inviter = wallet(), a = wallet();
      await join(inviter);
      await join(a, inviter);
      open(a, ...ids(3));
      // The stop's transaction notes the balances it leaves behind, on its own connection.
      const stopping = other.begin(async (t) => {
        const tq = (text, params = []) => t.unsafe(text, params);
        await stop.recordStops(tq, stop.readStops({ stops: [finding(a), finding(inviter)] }));
        return tq(`select address, points from early_users where address in ($1, $2) order by address`, [a, inviter]);
      });
      await Promise.all([store.syncTrades(a), store.linkX(a, xProfile(a)), stopping, store.syncTrades(a), ...[inviter, a].map((w) => store.giftPoints({ id: `race_${round}`, points: 10, wallets: [w], apply: true }))]);
      const left = (await stopping).map((r) => [r.address, r.points]);
      const now = (await q(`select address, points from early_users where address in ($1, $2) order by address`, [a, inviter])).map((r) => [r.address, r.points]);
      assert.deepEqual(now, left, `round ${round}`);
    }
  } finally {
    await other.end();
  }
});

test("signing in with X while a stop waits its turn: neither blocks the other for good", { skip: !process.env.WRIT_TEST_PG && "needs a server: WRIT_TEST_PG" }, async () => {
  const { default: postgres } = await import("postgres");
  const other = postgres(process.env.WRIT_TEST_PG, { max: 2, prepare: false });
  try {
    const inviter = wallet(), a = wallet();
    await join(inviter);
    await join(a, inviter);
    let stopping, linking;
    // A credit that has its WP lock and has not reached the wallet's row yet. A stop and then a sign-in arrive meanwhile.
    await other.begin(async (t) => {
      const tq = (text, params = []) => t.unsafe(text, params);
      await stop.lockWpState(tq, a, inviter);
      stopping = other.begin((t2) => stop.recordStops((text, params = []) => t2.unsafe(text, params), stop.readStops({ stops: [finding(a)] })));
      await new Promise((r) => setTimeout(r, 300));
      linking = store.linkX(a, xProfile(a));
      linking.catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      await tq(`update early_users set points = points + 0 where address = $1`, [a]);
    });
    await stopping;
    assert.equal(await linking, null, "linked after the stop, so its referral pays nothing");
  } finally {
    await other.end();
  }
});
