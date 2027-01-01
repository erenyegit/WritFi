// node --test web/tests
//
// The records behind the Settlement Center, read from a made-up chain into a
// real database: what is stored is whole up to where it was read, a refusal or
// a gap stores nothing, and an expiry shows as done only once the chain says so.
// With WRIT_TEST_PG set, all of it runs on that Postgres too.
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
const { BEHIND, readBook, settlementReader, SETTLEMENT_SCHEMA } = await import("../lib/settlementBook.ts");
const { recordOf, settlementStage, stepsOf } = await import("../lib/settlements.ts");

const at = (iso) => Date.parse(iso) / 1000;
const DEPLOY = at("2026-11-24T00:00:00Z");
const DEC4 = at("2026-12-04T08:00:00Z");
const DEC11 = at("2026-12-11T08:00:00Z");
const FIRST_BLOCK = 1000;
const blockAt = (t) => FIRST_BLOCK + t - DEPLOY;

/** A chain of a block a second, holding `written` [time, expiry] and `settled` [time, id, price]; its head moves with `now`. */
function fakeChain({ written = [], settled = [] }) {
  const w = written.map(([t, expiry], i) => ({ block: blockAt(t), id: i + 1, expiry }));
  const s = settled.map(([t, id, price = 50_000_00000000n], i) => ({ block: blockAt(t), id, price, log: i, tx: `0x${String(i).padStart(64, "0")}` }));
  const chain = {
    now: DEPLOY,
    asked: [],
    refuse: () => false,
    drop: new Set(),
    drift: 0,
    head: async () => ({ block: blockAt(chain.now), time: chain.now + chain.drift }),
    timeOf: async (block) => DEPLOY + block - FIRST_BLOCK,
    events: async (from, to) => {
      chain.asked.push([from, to]);
      if (chain.refuse(from, to)) throw new Error("range too wide");
      const inside = (e) => e.block >= from && e.block <= to;
      return { written: w.filter((e) => inside(e) && !chain.drop.has(e.id)).reverse(), settled: s.filter(inside) };
    },
  };
  return chain;
}

const databases = {
  pglite: async () => {
    const pg = await PGlite.create();
    const runner = (c) => async (t, p = []) => (await c.query(t, p)).rows;
    return { query: runner(pg), tx: (fn) => pg.transaction((t) => fn(runner(t))), end: () => pg.close() };
  },
};
if (process.env.WRIT_TEST_PG) databases.postgres = async () => {
  const sql = (await import("postgres")).default(process.env.WRIT_TEST_PG, { max: 3, prepare: false, onnotice: () => {} });
  await sql.unsafe("drop table if exists earn_expiry_positions, earn_expiry_cursor");
  const runner = (c) => (t, p = []) => c.unsafe(t, p);
  return { query: runner(sql), tx: (fn) => sql.begin((t) => fn(runner(t))), end: () => sql.end() };
};

for (const [name, open] of Object.entries(databases)) {
  const on = (title, fn) =>
    test(`${title} (${name})`, async () => {
      const db = await open();
      for (let i = 0; i < 2; i++) for (const s of SETTLEMENT_SCHEMA) await db.query(s);
      // Read on a quiet day unless a test is about Friday's rush (`now`).
      const reader = (chain, now = () => at("2026-12-06T12:00:00Z")) => settlementReader(chain, async () => db, { firstBlock: FIRST_BLOCK, now, wait: async () => {} });
      const book = (now) => readBook(db.query, DEPLOY, now);
      try {
        await fn({ db, reader, book });
      } finally {
        await db.end();
      }
    });
  const stageIn = (b, expiry) => settlementStage(recordOf(b, expiry), b.asOf);

  on("a week from its first position to its last settlement", async ({ reader, book }) => {
    const test1 = at("2026-12-01T12:20:00Z"); // a short test expiry between the weekly ones
    const chain = fakeChain({
      written: [[DEC4 - 5 * 86_400, DEC4], [DEC4 - 4 * 86_400, test1], [DEC4 - 4 * 86_400, DEC4], [DEC4 - 86_400, DEC11], [DEC4 - 86_000, DEC4]],
      settled: [[test1 + 90, 2, 1n], [DEC4 + 70, 1], [DEC4 + 70, 3], [DEC4 + 200, 5]],
    });
    const r = reader(chain);
    assert.equal(await book(DEPLOY), null, "nothing read, nothing said");
    chain.now = DEC4 + 40;
    await r.run();
    let b = await book(chain.now);
    assert.equal(b.asOf, chain.now - BEHIND);
    assert.equal(stageIn(b, DEC4), "waiting");
    assert.equal(recordOf(b, DEC4).total, 3);
    chain.now = DEC4 + 120;
    await r.run();
    b = await book(chain.now);
    assert.equal(stageIn(b, DEC4), "settling");
    assert.equal(recordOf(b, DEC4).settled, 2);
    assert.deepEqual(recordOf(b, DEC4).steps, [[DEC4 + 70, 2]]);
    chain.now = DEC4 + 400;
    await r.run();
    b = await book(chain.now);
    assert.equal(stageIn(b, DEC4), "completed");
    const { firstTx, lastTx, ...rest } = recordOf(b, DEC4);
    assert.deepEqual(rest, { expiry: DEC4, price: "5000000000000", total: 3, settled: 3, lastSettledAt: DEC4 + 200, steps: [[DEC4 + 70, 2], [DEC4 + 200, 3]] });
    assert.deepEqual([Number(firstTx), Number(lastTx)], [1, 3]);
    assert.equal(stageIn(b, DEC4 - 7 * 86_400), "none", "read, and nobody had a position");
    assert.equal(stageIn(b, DEC11), "unread", "not there yet");
    assert.ok(!b.records.some((x) => x.expiry === test1), "test expiries stay out");
    chain.asked.length = 0;
    await r.run();
    assert.deepEqual(chain.asked, [], "nothing new, nothing asked");
  });

  on("the steps of a long settlement are few, and each is a count the chain really had", async ({ reader, book }) => {
    // 1,500 positions in uneven batches over 25 minutes, and a last one two hours on.
    const settled = [];
    for (let id = 1, s = 61; id < 1_500; s += 1 + (id % 7)) for (let k = 0; k < 1 + (s % 5) && id < 1_500; k++) settled.push([DEC4 + s, id++]);
    settled.push([DEC4 + 7_200, 1_500]);
    const chain = fakeChain({ written: Array.from({ length: 1_500 }, (_, i) => [DEPLOY + 5_000 + i, DEC4]), settled });
    chain.now = DEC4 + 9_000;
    await reader(chain).run();
    const rec = recordOf(await book(chain.now), DEC4);
    const by = (time) => settled.filter(([s]) => s <= time).length;
    assert.ok(rec.steps.length > 10 && rec.steps.length <= 82, String(rec.steps.length));
    for (const [time, n] of rec.steps) assert.ok(n === by(time) && settled.some(([s]) => s === time), `${time} ${n}`);
    assert.deepEqual(rec.steps[0], [settled[0][0], by(settled[0][0])]);
    assert.deepEqual(rec.steps.at(-1), [DEC4 + 7_200, 1_500]);
    assert.deepEqual(stepsOf(rec), rec.steps);
  });

  on("two prices in one expiry are not passed off as one", async ({ reader, book }) => {
    const chain = fakeChain({ written: [[DEPLOY + 9, DEC4], [DEPLOY + 9, DEC4]], settled: [[DEC4 + 60, 1, 5n], [DEC4 + 61, 2, 6n]] });
    chain.now = DEC4 + 300;
    await reader(chain).run();
    const b = await book(chain.now);
    assert.equal(recordOf(b, DEC4).price, null);
    assert.equal(stageIn(b, DEC4), "incomplete");
  });

  on("a refused stretch is halved, and nothing in it is lost or counted twice", async ({ reader, book }) => {
    const n = 400;
    const chain = fakeChain({ written: Array.from({ length: n }, (_, i) => [DEPLOY + 5_000 + i, DEC4]), settled: Array.from({ length: n }, (_, i) => [DEC4 + 60 + i, i + 1]) });
    chain.refuse = (from, to) => to - from + 1 > 900;
    chain.now = DEC4 + 3_000;
    await reader(chain).run();
    const rec = recordOf(await book(chain.now), DEC4);
    assert.deepEqual([rec.total, rec.settled, rec.lastSettledAt], [n, n, DEC4 + 60 + n - 1]);
    const served = chain.asked.filter(([f, t]) => t - f + 1 <= 900);
    served.forEach(([from], i) => i && assert.equal(from, served[i - 1][1] + 1));
  });

  on("an hour so busy that a run gives up is read by the next ones", async ({ reader, book }) => {
    const chain = fakeChain({ written: [[DEPLOY + 5, DEC4]], settled: [[DEC4 + 60, 1]] });
    chain.refuse = (from, to) => to - from + 1 > 100 && to >= blockAt(DEC4);
    chain.now = DEC4 + 600;
    const r = reader(chain);
    await assert.rejects(r.run(), /too wide/);
    for (let i = 0; i < 9 && (await book(chain.now)).asOf < chain.now - BEHIND; i++) await r.run().catch(() => {});
    assert.equal(stageIn(await book(chain.now), DEC4), "completed");
  });

  on("a position missing from the events stops the reading there", async ({ reader, book, db }) => {
    const chain = fakeChain({ written: [[DEPLOY + 10, DEC4], [DEPLOY + 20_000, DEC4], [DEPLOY + 20_001, DEC4]] });
    chain.now = DEC4 + 300;
    chain.drop.add(2);
    const r = reader(chain);
    await assert.rejects(r.run(), /Position 2 is missing/);
    let b = await book(chain.now);
    assert.equal(stageIn(b, DEC4), "unread", "never a total that could be short");
    assert.equal(Number((await db.query("select count(*) as n from earn_expiry_positions"))[0].n), 1);
    chain.drop.clear();
    await r.run();
    b = await book(chain.now);
    assert.equal(recordOf(b, DEC4).total, 3);
  });

  on("blocks that are not a second apart are refused, since times come from them", async ({ reader, book }) => {
    const chain = fakeChain({ written: [[DEPLOY + 10, DEC4]] });
    chain.now = DEC4;
    chain.drift = 1;
    await assert.rejects(reader(chain).run(), /one second apart/);
    assert.equal(await book(chain.now), null);
  });

  on("two servers reading at once keep each position once", async ({ reader, book }) => {
    const chain = fakeChain({ written: Array.from({ length: 50 }, (_, i) => [DEPLOY + i * 900, DEC4]), settled: Array.from({ length: 50 }, (_, i) => [DEC4 + 60 + i, i + 1]) });
    chain.now = DEC4 + 300;
    await Promise.all([reader(chain).run(), reader(chain).run()]);
    const rec = recordOf(await book(chain.now), DEC4);
    assert.deepEqual([rec.total, rec.settled], [50, 50]);
  });

  on("the first long read leaves a half-read week out, and waits while Friday settles", async ({ reader, book }) => {
    const chain = fakeChain({ written: [[DEPLOY + 9, DEC4], [DEPLOY + 9, DEC4]], settled: [[DEC4 + 60, 1], [DEC4 + 3_600, 2]] });
    chain.now = DEC11 + 600; // 08:10 UTC on a Friday, everything still to read
    await reader(chain, () => chain.now).run();
    assert.deepEqual(chain.asked, []);
    // Half of 4 December read, a week later.
    const half = fakeChain({ written: [[DEPLOY + 9, DEC4], [DEPLOY + 9, DEC4]], settled: [[DEC4 + 60, 1]] });
    half.now = DEC4 + 600;
    await reader(half).run();
    assert.equal(stageIn(await book(DEC4 + 700), DEC4), "settling");
    assert.equal(stageIn(await book(DEC11 + 2 * 86_400), DEC4), "unread");
  });
}
