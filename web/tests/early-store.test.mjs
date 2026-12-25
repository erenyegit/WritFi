// node --test web/tests
//
// Early access's store and its X routes (lib/early/store.ts) on a real Postgres
// engine: a referral decided with the link or not at all, a step credited only
// to the X account it was checked for, held wallets kept out of others' way, and
// the limits on what is asked of X.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { X, settle } from "./early-harness.mjs";

const store = await import("../lib/early/store.ts");
const { getDb } = await import("../lib/early/db.ts");
const { newState, newVerifier } = await import("../lib/early/xoauth.ts");
const { rememberXAuth, startSession } = await import("../lib/early/session.ts");
const callback = await import("../app/api/early/x/callback/route.ts");
const { followsUs } = await import("../lib/early/xfollow.ts");
const { ARTICLE_POST_ID, BETA_POST_ID, X_POST_ID } = await import("../lib/site.ts");
const { NextRequest, NextResponse } = await import("next/server");

const db = await getDb();
const q = db.query;
let n = 0;
const wallet = () => `0xc1${(++n).toString(16).padStart(38, "0")}`;
const account = (over = {}) => ({ id: String(9_000 + ++n), username: `user${n}`, followers: 0, verified: false, createdAt: "2020-01-01T00:00:00.000Z", ...over });
const user = async (a) => (await q(`select * from early_users where address = $1`, [a]))[0];
const has = async (a, quest) => (await q(`select 1 from early_quests where address = $1 and quest = $2`, [a, quest])).length === 1;
const rewards = async (a) => [...(await q(`select status, total_wp from early_referral_rewards where referred = $1`, [a]))];
const join = async (inviter) => {
  const a = wallet();
  await store.signIn(a, inviter ? (await user(inviter)).code : null);
  return a;
};

afterEach(() => Object.assign(X, { me: null, during: null, post: null, followers: [], refuseCodes: false, calls: [] }));

// ---------------------------------------------------------------- the link and its referral

test("a link whose referral cannot be written is not made, and linking again pays the inviter once", async () => {
  const inviter = await join();
  const friend = await join(inviter);
  const x = account({ followers: 600 });
  await q(`create function drop_connection() returns trigger language plpgsql as $$ begin raise exception 'connection lost'; end $$`);
  await q(`create trigger drop_connection before insert on early_referral_rewards for each row execute function drop_connection()`);
  await assert.rejects(store.linkX(friend, x), /connection lost/);
  await q(`drop trigger drop_connection on early_referral_rewards`);

  // Linked and undecided is the state the page has no way out of.
  assert.deepEqual([(await user(friend)).x_id, (await store.getAccount(friend)).x], [null, null]);
  assert.equal((await user(inviter)).points, 100);

  assert.equal(await store.linkX(friend, x), "qualified");
  assert.deepEqual(await rewards(friend), [{ status: "qualified", total_wp: 170 }]);
  assert.equal(await store.linkX(friend, x), null, "the same account again decides nothing new");
  assert.deepEqual([(await user(inviter)).points, (await user(inviter)).referrals], [270, 1]);
});

test("linking still tells a young account, a taken account and a wallet nobody invited apart", async () => {
  const inviter = await join();
  const young = await join(inviter);
  assert.equal(await store.linkX(young, account({ createdAt: new Date().toISOString() })), "too_new");
  assert.deepEqual(await rewards(young), [{ status: "account_too_new", total_wp: 0 }]);
  const x = account();
  const alone = await join();
  assert.equal(await store.linkX(alone, x), null);
  await assert.rejects(store.linkX(await join(inviter), x), (e) => e.reason === "taken");
  await assert.rejects(store.linkX(young, account()), (e) => e.reason === "locked");
});

// ---------------------------------------------------------------- the X account a step was checked for

const like = (post) => () => ((X.liked = [post]), undefined);
/** Each step that is checked on X, and what X has to show for it. */
const CHECKS = {
  repost_x: { run: (a) => store.completeQuest(a, "repost_x", {}), throws: true },
  post_x: {
    prepare: async (a, x) => (X.post = { id: "1", author_id: x.id, text: `writ.fi/r/${(await user(a)).code}` }),
    // An id made of the current time, as X's are: a post older than the account is refused.
    run: (a) => store.completeQuest(a, "post_x", { url: `https://x.com/i/status/${(BigInt(Date.now()) - 1288834974657n) << 22n}` }),
    throws: true,
  },
  like_x: { prepare: like(X_POST_ID), run: (a) => store.confirmLike(a, "code", "v", "http://cb.test"), done: "liked" },
  read_options_rewritten: {
    prepare: async (a) => (like(ARTICLE_POST_ID)(), store.openArticle(a)),
    run: (a) => store.confirmArticle(a, "b", "code", "v", "http://cb.test"),
    done: "articledone",
  },
  beta_announcement: { prepare: like(BETA_POST_ID), run: (a) => store.confirmAnnouncement(a, "beta_announcement", "code", "v", "http://cb.test"), done: "announcedone" },
  final_wave: { prepare: like("2100000000000000001"), run: (a) => store.confirmAnnouncement(a, "final_wave", "code", "v", "http://cb.test"), done: "finalwavedone" },
  friday_settlement: {
    prepare: (a, x) => {
      like("2100000000000000002")();
      X.post = { author_id: x.id, referenced_tweets: [{ type: "replied_to", id: "2100000000000000002" }] };
    },
    run: (a, reply) => store.confirmFridayReply(a, reply, "code", "v", "http://cb.test"),
    done: "fridaydone",
  },
  december_settlements: { prepare: like("2100000000000000003"), run: (a) => store.confirmSettledLike(a, "code", "v", "http://cb.test"), done: "settleddone" },
};

for (const [quest, check] of Object.entries(CHECKS)) {
  const start = async (a, x) => {
    Object.assign(X, { me: x, author: x.id });
    await check.prepare?.(a, x);
  };

  test(`${quest}: a wallet that switches X accounts during the check is not credited for the first one`, async () => {
    const [a, b] = [await join(), await join()];
    const [x, other] = [account(), account()];
    await store.linkX(a, x);
    await start(a, x);
    const reply = String(5_000 + ++n);
    X.during = () => store.linkX(a, other);
    await assert.rejects(check.run(a, reply), (e) => e instanceof store.XSwitched && e.status === 409);
    assert.equal((await user(a)).x_id, other.id, "the switch stands");
    assert.deepEqual([await has(a, quest), (await user(a)).points, (await user(a)).x_post_id], [false, 100, null]);

    // The account it was checked for is free, and earns the step once, on the wallet it is linked to now.
    await store.linkX(b, x);
    await start(b, x);
    const out = await check.run(b, reply);
    if (!check.throws) assert.equal(out, check.done);
    assert.ok(await has(b, quest));
    const before = (await user(b)).points;
    await check.run(b, reply);
    assert.equal((await user(b)).points, before);
  });
}

test("follow_x: found for one account, not credited once the wallet has another", async () => {
  const a = await join();
  const [x, other] = [account(), account()];
  await store.linkX(a, x);
  await q(`update early_x_sync set backfilled = true, account_id = null, last_sync = null`);
  X.followers = [{ id: x.id, username: x.username }];
  // The switch lands after the wallet's X account was read, while the follower list is.
  const fetched = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    if (String(args[0]).includes("/followers")) {
      globalThis.fetch = fetched;
      await q(`update early_users set x_id = $2, x_handle = $3 where address = $1`, [a, other.id, other.username]);
    }
    return fetched(...args);
  };
  await assert.rejects(store.completeQuest(a, "follow_x", {}), store.XSwitched);
  globalThis.fetch = fetched;
  assert.equal(await has(a, "follow_x"), false);
  await store.linkX(a, other);
  X.followers = [{ id: other.id, username: other.username }];
  await q(`update early_x_sync set last_sync = null`);
  await store.completeQuest(a, "follow_x", {});
  assert.ok(await has(a, "follow_x"));
});

// ---------------------------------------------------------------- the callback

const back = async (address, { check, code = "code" } = {}) => {
  const auth = { state: newState(), verifier: newVerifier(), address, check };
  const set = NextResponse.json({});
  startSession(set, address);
  rememberXAuth(set, auth);
  const cookie = set.cookies.getAll().map((c) => `${c.name}=${c.value}`).join("; ");
  const req = new NextRequest(`http://writ.test/api/early/x/callback?state=${auth.state}&code=${code}`, {
    headers: { cookie, host: "writ.test", "x-forwarded-for": check ? "10.0.0.1" : "10.0.0.2" },
  });
  return new URL((await callback.GET(req)).headers.get("location")).searchParams.get("x");
};

test("callback: a switch during a like check comes back as a different X account", async () => {
  const a = await join();
  const x = account();
  await store.linkX(a, x);
  Object.assign(X, { me: x, liked: [X_POST_ID], during: () => store.linkX(a, account()) });
  assert.equal(await back(a, { check: "like" }), "likeother");
  assert.equal(await has(a, "like_x"), false);
});

test("callback: codes X refuses are not passed on to it without end", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const a = await join();
  X.refuseCodes = true;
  const out = [];
  for (let i = 0; i < 80; i++) out.push(await back(a, { code: `bad${i}` }));
  assert.equal(X.calls.filter((p) => p === "/2/oauth2/token").length, 60);
  assert.deepEqual([out[0], out[59], out[60], out[79]], ["failed", "failed", "busy", "busy"]);
});

// ---------------------------------------------------------------- held wallets and found followers

test("followers found by another check: held wallets do not take the places of those who are owed", async () => {
  const held = Array.from({ length: 205 }, () => wallet());
  await q(`create table held_wallets (address text primary key)`);
  await q(`create function public.writ_wp_held_20261218(who text) returns boolean language sql stable
             as $$ select exists (select 1 from public.held_wallets h where h.address = lower(who)) $$`);
  for (const [i, a] of held.entries()) {
    await q(`insert into early_users (address, code, x_id, x_handle, points) values ($1, $2, $3, $2, 2)`, [a, `HELD${i}`, `70${i}`]);
    await q(`insert into held_wallets values ($1)`, [a]);
    await q(`insert into early_x_followers (x_id, username) values ($1, $2)`, [`70${i}`, `HELD${i}`]);
  }
  const owed = await join();
  const x = account();
  await store.linkX(owed, x);
  assert.equal(await has(owed, "follow_x"), false);
  await q(`insert into early_x_followers (x_id, username) values ($1, $2)`, [x.id, x.username]);

  await store.linkX(await join(), account());
  assert.ok(await has(owed, "follow_x"));
  const [row] = await q(`select count(*)::int as n, sum(points)::int as wp from early_users where address = any($1)`, [held]);
  assert.deepEqual(row, { n: 205, wp: 410 }, "held balances stay");
  assert.equal((await q(`select 1 from early_quests where address = any($1)`, [held])).length, 0);
  await q(`drop function public.writ_wp_held_20261218(text)`);
});

// ---------------------------------------------------------------- the follower reads' daily limit

test("X_DAILY_READ_LIMIT: 0 reads nothing from X, a number is that many, anything else the default", async (t) => {
  t.after(() => delete process.env.X_DAILY_READ_LIMIT);
  t.mock.method(console, "warn", () => undefined);
  const ask = async (limit) => {
    if (limit === undefined) delete process.env.X_DAILY_READ_LIMIT;
    else process.env.X_DAILY_READ_LIMIT = limit;
    X.calls = [];
    await q(`update early_x_sync set backfilled = true, account_id = null, last_sync = null, day = null, used = 0`);
    const found = await followsUs("nobody", "404");
    await settle();
    return [found, X.calls.length];
  };
  assert.deepEqual(await ask("0"), ["paused", 0]);
  assert.deepEqual(await ask("10"), ["paused", 1], "under a page: only our own account id is read");
  for (const limit of [undefined, "", "lots", "5000"]) assert.deepEqual(await ask(limit), ["no", 2], String(limit));
});
