// node --test web/tests
//
// The daily visit totals: what a browser sends and how often, what the route
// takes, that its limit keeps no address, and that the sums reach the database
// once and hold nothing else. With WRIT_TEST_PG set, the database part runs on
// that Postgres too.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

registerHooks({
  resolve(s, c, next) {
    if (s.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(s) && c.parentURL?.startsWith("file:")) {
      const url = new URL(`${s}.ts`, c.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, c);
    }
    return next(s, c);
  },
});
const { COUNT_SCHEMA, counter, namesIn } = await import("../lib/siteCounts.ts");
const { windowLimit } = await import("../lib/countLimit.ts");

const T = Date.UTC(2027, 0, 5, 12);
const manual = () => {
  const jobs = [];
  return { later: (fn) => jobs.push(fn), jobs };
};

test("only our own names are taken, each once", () => {
  assert.deepEqual(namesIn({ names: ["visit", "visit", "connect"] }), ["visit", "connect"]);
  for (const bad of [null, 1, {}, { names: [] }, { names: "visit" }, { names: ["visit", "0xabc"] }, { names: [{}] }, { names: Array(9).fill("visit") }]) assert.equal(namesIn(bad), null);
});

test("a rush is one statement, a new day a new row, and a failed write is added later once", async () => {
  const { later, jobs } = manual();
  const calls = [];
  let down = true;
  const c = counter(async () => async (_, p) => { calls.push(p); if (down) throw new Error("down"); return []; }, later);
  for (let i = 0; i < 500; i++) c.add(["visit"], T);
  c.add(["connect"], T + 86_400_000);
  assert.equal(jobs.length, 1);
  await c.flush();
  assert.equal(jobs.length, 2);
  c.add(["visit"], T);
  down = false;
  await c.flush();
  assert.deepEqual(calls.at(-1), [["2027-01-05", "2027-01-06"], ["visit", "connect"], ["501", "1"]]);
  await c.flush();
  assert.equal(calls.length, 2, "nothing to write, nothing asked");
});

test("the counter's limit: so many a minute for each caller, and no address in memory", (t) => {
  const { later, jobs } = manual();
  const kept = t.mock.method(Map.prototype, "set").mock;
  const allow = windowLimit(30, 60_000, later);
  const ids = () => new Set(kept.calls.map((c) => c.arguments[0]));
  const many = (caller, n) => Array.from({ length: n }, () => allow(caller)).filter(Boolean).length;
  assert.deepEqual([many("count:203.0.113.7", 40), many("count:203.0.113.8", 1)], [30, 1], "one caller's limit is not another's");
  assert.equal(ids().size, 2);
  for (const id of ids()) assert.match(id, /^[\w-]{43}$/, "a digest, not an address");
  assert.equal(jobs.length, 1, "one end for the window, however many call");
  jobs[0]();
  const before = ids();
  assert.equal(many("count:203.0.113.7", 40), 30, "a new window");
  assert.equal(ids().size, before.size + 1, "the same caller cannot be told from a new one");
});

const databases = { pglite: async () => { const db = await PGlite.create(); return { q: async (t, p) => (await db.query(t, p)).rows, end: () => db.close() }; } };
if (process.env.WRIT_TEST_PG) databases.postgres = async () => {
  const sql = (await import("postgres")).default(process.env.WRIT_TEST_PG, { max: 3, prepare: false, onnotice: () => {} });
  await sql.unsafe("drop table if exists site_counts");
  return { q: async (t, p = []) => await sql.unsafe(t, p), end: () => sql.end() };
};
for (const [name, open] of Object.entries(databases)) {
  test(`the sums in the database (${name})`, async () => {
    const { q, end } = await open();
    for (let i = 0; i < 2; i++) for (const s of COUNT_SCHEMA) await q(s);
    const a = counter(async () => q, () => {});
    const b = counter(async () => q, () => {}); // two servers for a moment, as in a deploy
    a.add(["visit", "connect"], T);
    b.add(["visit"], T);
    b.add(["visit"], T + 86_400_000);
    await Promise.all([a.flush(), b.flush()]);
    a.add(["visit"], T);
    await a.flush();
    assert.deepEqual([...(await q("select day::text as day, name, n::int as n from site_counts order by day, name"))].map((r) => ({ ...r })), [
      { day: "2027-01-05", name: "connect", n: 1 }, { day: "2027-01-05", name: "visit", n: 3 }, { day: "2027-01-06", name: "visit", n: 1 },
    ]);
    const columns = await q("select column_name as c from information_schema.columns where table_name = 'site_counts' order by 1");
    assert.deepEqual([...columns].map((r) => r.c), ["day", "n", "name"], "no column for who, where from or when in the day");
    await end();
  });
}

/** A browser page: `load()` opens another page of the same browser. */
function browser(answer = () => ({ ok: true })) {
  const kept = new Map();
  const sent = [];
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
  globalThis.fetch = async (url, init) => { sent.push([url, init]); return answer(); };
  let n = 0;
  return { kept, sent, load: async () => (await import(`../lib/countOnce.ts?page=${Math.random()}${n++}`)).countOnce };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

test("a browser tells each thing once a day, and sends nothing but the name", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T });
  const b = browser();
  for (let page = 0; page < 3; page++) {
    const count = await b.load();
    count("visit");
    count("visit");
    count("connect");
    await settle();
  }
  assert.deepEqual(b.sent.map(([url, i]) => [url, i.method, i.body, i.credentials]), [["/api/count", "POST", '{"names":["visit"]}', "omit"], ["/api/count", "POST", '{"names":["connect"]}', "omit"]]);
  assert.deepEqual(JSON.parse([...b.kept.values()][0]), { visit: "2027-01-05", connect: "2027-01-05" });
  t.mock.timers.setTime(T + 86_400_000);
  (await b.load())("visit");
  assert.equal(b.sent.length, 3);
});

test("a refusal is silent, not repeated on the page, and tried again on the next", async () => {
  const b = browser(() => ({ ok: false }));
  const count = await b.load();
  count("visit");
  await settle();
  count("visit");
  assert.equal(b.sent.length, 1);
  assert.equal(b.kept.size, 0);
  (await b.load())("visit");
  assert.equal(b.sent.length, 2);
  globalThis.fetch = async () => { throw new Error("offline"); };
  globalThis.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  (await b.load())("visit");
  await settle();
});
