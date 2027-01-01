// node --test web/tests
//
// The weekly path switched off, as it is unless set: every answer, credit and
// screen is what it was, its routes are not there, and nothing is written to
// its tables. The same in shadow for everyone but the team.
import assert from "node:assert/strict";
import { test } from "node:test";

import "./store-harness.mjs";

const store = await import("../lib/early/store.ts");
const { getDb } = await import("../lib/early/db.ts");
const { startSession } = await import("../lib/early/session.ts");
const { weekAt } = await import("../lib/early/weekly.ts");
const { NextRequest, NextResponse } = await import("next/server");
const db = await getDb();
const q = db.query;

let n = 0;
const wallet = () => `0x${(++n).toString(16).padStart(40, "c")}`;
const TABLES = ["positions", "feed", "visits", "tasks", "learned", "standing", "standing_log", "runs", "results", "referrals", "checks", "hits"].map((t) => `early_week_${t}`);
const WEEK = weekAt(Date.now() / 1000);
const MODES = [
  {},
  { EARLY_WEEKLY: "off", EARLY_WEEKLY_FROM: WEEK },
  { EARLY_WEEKLY: "live" },
  { EARLY_WEEKLY: "shadow", EARLY_WEEKLY_FROM: WEEK },
  { EARLY_WEEKLY: "live", EARLY_WEEKLY_FROM: "2030-01-04" },
];

const me = async (a) => {
  const res = NextResponse.json({});
  startSession(res, a);
  const { GET } = await import("../app/api/early/me/route.ts");
  return (await GET(new NextRequest("http://writ.test/api/early/me", { headers: { cookie: `writ_early=${res.cookies.get("writ_early").value}` } }))).text();
};
const xProfile = (a) => ({ id: `x:${a}`, username: "h", followers: 20000, verified: true, createdAt: "2020-01-01T00:00:00.000Z" });

/** Joining, positions over a day's limit, a friend, a gift: what each says and leaves. */
async function life() {
  for (const t of ["early_trades", "early_referral_rewards", "early_quests", "early_users"]) await q(`delete from ${t}`);
  globalThis.__positions.clear();
  const [a, b] = [wallet(), wallet()];
  const said = [];
  await store.signIn(a, null);
  const [{ code }] = await q(`select code from early_users where address = $1`, [a]);
  await store.signIn(b, code);
  globalThis.__positions.set(a, Array.from({ length: 13 }, (_, i) => n * 100 + i));
  said.push(await store.syncTrades(a), await store.syncTrades(a), await store.linkX(b, xProfile(b)));
  await store.giftPoints({ id: "wave", points: 250, wallets: [b], apply: true });
  said.push(await me(a), await me(b));
  said.push(await q(`select quest, points, detail from early_quests order by points, quest, detail`), await q(`select credited, wp from early_trades order by position::numeric`));
  const plain = JSON.stringify(said).replaceAll(a.slice(2), "A").replaceAll(b.slice(2), "B").replace(/0x[0-9a-fA-F]{40}/g, "W");
  return plain.replace(/\\"code\\":\\"\w+\\"/g, "code").replace(/position #\d+/g, "position").replace(/"position":"\d+"/g, "p").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T").replaceAll(`x:0xA`, "x").replaceAll(`x:0xB`, "x");
}

test("off, unset, unreadable, in shadow or not begun: the same credits and the same answers", async (t) => {
  t.mock.method(console, "error", () => {});
  let first;
  for (const env of MODES) {
    for (const k of Object.keys(process.env)) if (k.startsWith("EARLY_WEEK")) delete process.env[k];
    Object.assign(process.env, env);
    const now = await life();
    first ??= now;
    assert.equal(now, first, JSON.stringify(env));
    assert.doesNotMatch(now, /weekly/i);
  }
  // 100 to join, 200 for the first position, 2 x 50 and 8 x 40 for the next ten, 545 for the friend.
  assert.match(first, /\\"points\\":1265/);
  for (const table of TABLES) assert.equal((await q(`select 1 from ${table}`)).length, 0, table);
});

test("off, its routes are not there", async () => {
  for (const k of Object.keys(process.env)) if (k.startsWith("EARLY_WEEK")) delete process.env[k];
  Object.assign(process.env, { EARLY_WEEK_TOKEN: "w".repeat(40), EARLY_ADMIN_TOKEN: "a".repeat(40) });
  for (const p of ["week/visit", "week/positions", "week/finalise", "week/check", "admin/week"]) {
    const { POST } = await import(`../app/api/early/${p}/route.ts`);
    for (const token of ["w", "a"]) {
      const res = await POST(new NextRequest(`http://writ.test/api/early/${p}`, { method: "POST", headers: { authorization: `Bearer ${token.repeat(40)}` }, body: "{}" }));
      assert.equal(res.status, 404, p);
    }
  }
});

test("the tables are made once and again without a word, beside what is there", async () => {
  const { WEEKLY_SCHEMA } = await import("../lib/early/weeklyStore.ts");
  const a = wallet();
  await store.signIn(a, null);
  for (let i = 0; i < 2; i++) await db.tx(async (t) => { for (const s of WEEKLY_SCHEMA) await t(s); });
  assert.equal((await q(`select points from early_users where address = $1`, [a]))[0].points, 100);
  for (const s of WEEKLY_SCHEMA) assert.match(s, /^(create table if not exists early_week_|do \$\$ begin if to_regclass\('early_week_)/, "only its own tables");
});
