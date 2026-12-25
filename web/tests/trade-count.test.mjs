// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// countTrades on a real Postgres engine: PGlite, the one the dev server uses.
// PGlite has a single backend, so two transactions never overlap there; the
// race the wallet lock exists for (two counts of different positions for one
// wallet at once) is tested at the end against a real Postgres server when
// TEST_DATABASE_URL points at a local one, and skipped otherwise.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

// These tests count under the tiers, so their start day is set in the past; the
// rule before the start day is tested at the end with a copy started in the future.
process.env.NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM = "2026-01-01";
const { countTrades, extraTradePoints, MAX_EXTRA_WP_PER_DAY, TRADE_SCHEMA, TRADE_TOTALS_SQL } = await import(
  "../lib/early/tradePoints.ts"
);

const WALLET = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"; // anvil's second test account
const CHAIN = 91342;
const CORE = "0xca0470b69c5fb9f28c64d65228f3e4879b85b4f2";
const STEP_WP = 200; // "Write your first option" (quests.ts)

// The two tables countTrades touches besides its own, as lib/early/db.ts makes them.
const BASE_SCHEMA = [
  `create table early_users (
    address  text primary key,
    points   integer not null default 0
  )`,
  `create table early_quests (
    address  text not null references early_users (address),
    quest    text not null,
    points   integer not null,
    detail   text,
    done_at  timestamptz not null default now(),
    primary key (address, quest)
  )`,
];

/** The step's award as store.ts does it: once, then the points. */
const firstStep = async (q, first) => {
  const added = await q(
    `insert into early_quests (address, quest, points, detail) values ($1, 'testnet', $2, $3)
     on conflict do nothing returning quest`,
    [WALLET, STEP_WP, `position #${first}`],
  );
  if (!added.length) return 0;
  await q(`update early_users set points = points + $2 where address = $1`, [WALLET, STEP_WP]);
  return STEP_WP;
};

async function freshDb({ points = 100, stepDone = false } = {}) {
  const db = await PGlite.create();
  for (const s of [...BASE_SCHEMA, ...TRADE_SCHEMA]) await db.query(s);
  await db.query(`insert into early_users (address, points) values ($1, $2)`, [WALLET, points]);
  if (stepDone) {
    await db.query(`insert into early_quests (address, quest, points, detail) values ($1, 'testnet', $2, 'position #7')`, [
      WALLET,
      STEP_WP,
    ]);
  }
  return db;
}

const runner = (t, log) => (text, params) => {
  log?.push(text.trim().split(/\s+/).slice(0, 6).join(" "));
  return t.query(text, params).then((r) => r.rows);
};

const count = (db, ids, tx = null, log = null) =>
  db.transaction((t) =>
    countTrades(runner(t, log), { address: WALLET, chainId: CHAIN, contract: CORE, ids, tx, firstStep }),
  );

const pointsOf = async (db) => (await db.query(`select points from early_users where address = $1`, [WALLET])).rows[0].points;

test("backfill: a wallet's first position, counted when Early access opens, brings the step's 200", async () => {
  const db = await freshDb();
  const r = await count(db, ["7"]);
  assert.deepEqual(r, { counted: 1, added: [{ position: "7", points: 200 }], points: 200, capped: 0 });
  assert.equal(await pointsOf(db), 300);
});

test("the 200 a wallet took for #7 before positions were counted is kept, and its next position brings exactly 50", async () => {
  const db = await freshDb({ points: 300, stepDone: true });
  // First visit after the change: #7 is counted, nothing is added.
  assert.deepEqual(await count(db, ["7"]), { counted: 1, added: [{ position: "7", points: 0 }], points: 0, capped: 0 });
  assert.equal(await pointsOf(db), 300);
  // The next opening.
  assert.deepEqual(await count(db, ["7", "9"], { hash: "0xopen9", ids: ["9"] }), {
    counted: 2,
    added: [{ position: "9", points: 50 }],
    points: 50,
    capped: 0,
  });
  assert.equal(await pointsOf(db), 350);
});

test("an opening found together with an older uncounted position: the new one is 50, the call adds 250 in all", async () => {
  const db = await freshDb();
  const r = await count(db, ["9", "7"], { hash: "0xopen9", ids: ["9"] });
  assert.deepEqual(r.added, [
    { position: "7", points: 200 },
    { position: "9", points: 50 },
  ]);
  assert.equal(r.points, 250);
  assert.equal(await pointsOf(db), 350);
});

test("the same opening counted again, or a page reloaded twice, adds nothing", async () => {
  const db = await freshDb();
  await count(db, ["8"], { hash: "0xopen8", ids: ["8"] });
  const again = await count(db, ["8"], { hash: "0xopen8", ids: ["8"] });
  const reload1 = await count(db, ["8"]);
  const reload2 = await count(db, ["8"]);
  for (const r of [again, reload1, reload2]) assert.deepEqual(r, { counted: 1, added: [], points: 0, capped: 0 });
  assert.equal(await pointsOf(db), 300);
  const [row] = (await db.query(`select tx_hash from early_trades where position = '8'`)).rows;
  assert.equal(row.tx_hash, "0xopen8");
});

test("a recount writes only the positions it has not seen, however many the wallet has", async () => {
  const db = await freshDb();
  const all = Array.from({ length: 30 }, (_, i) => String(i + 1));
  await count(db, all.slice(0, 29));
  const before = await pointsOf(db);
  const log = [];
  const r = await count(db, all, null, log);
  assert.equal(log.filter((l) => l.startsWith("insert into early_trades")).length, 1);
  assert.deepEqual([r.counted, r.added.map((x) => x.position), r.capped], [30, ["30"], 1]);
  assert.equal(await pointsOf(db), before);
});

test("two different first positions counted by two requests at once come to 250, not 200", async () => {
  const db = await freshDb();
  // The ticket's count of #9 (from its log) and the page's count of #8 (from the list), started together.
  const [a, b] = await Promise.all([count(db, ["9"], { hash: "0xopen9", ids: ["9"] }), count(db, ["8"])]);
  assert.equal(a.points + b.points, 250);
  assert.equal(await pointsOf(db), 350);
  assert.deepEqual(
    (await db.query(`select position from early_trades order by position::numeric`)).rows.map((r) => r.position),
    ["8", "9"],
  );
});

test("each count takes the wallet's row lock before anything else", async () => {
  const db = await freshDb();
  const log = [];
  await count(db, ["7"], null, log);
  assert.match(log[0], /^select address from early_users where/);
  const first = await db.transaction(async (t) => {
    const q = runner(t);
    await q(`select address from early_users where address = $1 for update`, [WALLET]);
    return "locked";
  });
  assert.equal(first, "locked");
});

// ------------------------------------------------------------- the daily limit

const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
const creditedRows = async (db) =>
  (await db.query(`select position, credited from early_trades order by position::numeric`)).rows;
/** Moves everything counted so far back a day, as if it was counted yesterday (UTC). */
const yesterday = (db) => db.query(`update early_trades set counted_at = counted_at - interval '1 day'`);

const DAY = [50, 50, 40, 40, 40, 40, 40, 40, 40, 40]; // the day's 10 extra positions: 420

test("past 10 extra positions in a UTC day, a position is counted with no WP; the 10 bring 2 x 50 + 8 x 40", async () => {
  const db = await freshDb();
  await count(db, ["1"]); // the step: 200
  const r = await count(db, ids(2, 13)); // 12 extra positions in one day
  assert.equal(r.counted, 13);
  assert.equal(r.points, 420);
  assert.equal(MAX_EXTRA_WP_PER_DAY, 420);
  assert.equal(r.capped, 2);
  assert.deepEqual(
    r.added.map((a) => a.points),
    [...DAY, 0, 0],
  );
  assert.equal(await pointsOf(db), 100 + 200 + 420);
  const rows = await creditedRows(db);
  assert.deepEqual(
    rows.filter((x) => !x.credited).map((x) => x.position),
    ["12", "13"],
  );
});

test("the next UTC day credits 10 more, and a position counted with no WP never earns later", async () => {
  const db = await freshDb();
  await count(db, ids(1, 13)); // step, 10 credited, 2 capped
  assert.equal(await pointsOf(db), 100 + 200 + 420);
  await yesterday(db);
  // Counting the capped ones again adds nothing; three new ones earn today, from the first tier again.
  const r = await count(db, ids(12, 16));
  assert.deepEqual(
    r.added.map((a) => [a.position, a.points]),
    [
      ["14", 50],
      ["15", 50],
      ["16", 40],
    ],
  );
  assert.equal(r.capped, 0);
  assert.equal(await pointsOf(db), 100 + 200 + 420 + 140);
});

test("the first position counted today is the step's and does not use up one of the day's 10", async () => {
  const db = await freshDb();
  const r = await count(db, ids(1, 11)); // the step and 10 extra, in one call
  assert.equal(r.points, 200 + 420);
  assert.equal(r.capped, 0);
  const next = await count(db, ["12"]);
  assert.deepEqual(next, { counted: 12, added: [{ position: "12", points: 0 }], points: 0, capped: 1 });
});

test("positions opened on different days and checked together count on the day they are checked", async () => {
  // countTrades knows each position's id, not the day it was opened: a wallet
  // that opened 15 positions over three days without being checked has them
  // all counted on the day they are checked, within that day's 10.
  const db = await freshDb();
  await count(db, ["1"]); // the step, counted on an earlier day
  await yesterday(db);
  const backlog = await count(db, ids(2, 16));
  assert.equal(backlog.points, 420);
  assert.equal(backlog.capped, 5);
  assert.deepEqual(
    (await creditedRows(db)).filter((x) => !x.credited).map((x) => x.position),
    ["12", "13", "14", "15", "16"],
  );
  // The ones counted with no WP stay that way when checked again on a later day.
  await yesterday(db);
  const later = await count(db, ids(2, 18));
  assert.deepEqual(
    later.added.map((a) => [a.position, a.points]),
    [
      ["17", 50],
      ["18", 50],
    ],
  );
  assert.equal(await pointsOf(db), 100 + 200 + 420 + 100);
});

test("the day's positions come one at a time or all at once to the same WP", async () => {
  const one = await freshDb();
  await count(one, ["1"]);
  let sum = 0;
  for (const id of ids(2, 12)) sum += (await count(one, [id])).points;
  const all = await freshDb();
  await count(all, ["1"]);
  assert.equal(sum, (await count(all, ids(2, 12))).points);
  assert.equal(sum, 420);
});

test("each position keeps the WP it brought, and the account's extra WP is their sum", async () => {
  const db = await freshDb();
  await count(db, ids(1, 13));
  const rows = (await db.query(`select position, credited, wp from early_trades order by position::numeric`)).rows;
  assert.deepEqual(
    rows.map((r) => r.wp),
    [0, ...DAY, 0, 0],
  );
  const [t] = (await db.query(TRADE_TOTALS_SQL, [WALLET, CHAIN, CORE])).rows;
  assert.deepEqual(t, { counted: 13, legacy_credited: 0, wp: 420 });
  assert.equal(extraTradePoints({ legacyCredited: t.legacy_credited, wp: t.wp }), 420);
});

/** A table as it was before rows kept their WP, with `n` positions counted today, all credited. */
async function beforeTiers(n, { yesterdayToo = false } = {}) {
  const db = await PGlite.create();
  for (const s of BASE_SCHEMA) await db.query(s);
  const wpColumn = TRADE_SCHEMA.findIndex((s) => / add column if not exists wp /.test(s));
  for (const s of TRADE_SCHEMA.slice(0, wpColumn)) await db.query(s);
  await db.query(`insert into early_users (address, points) values ($1, $2)`, [WALLET, 100 + 200 + 50 * (n - 1)]);
  await db.query(`insert into early_quests (address, quest, points, detail) values ($1, 'testnet', $2, 'position #1')`, [
    WALLET,
    STEP_WP,
  ]);
  for (const id of ids(1, n)) {
    await db.query(`insert into early_trades (chain_id, contract, position, address) values ($1, $2, $3, $4)`, [
      CHAIN,
      CORE,
      id,
      WALLET,
    ]);
  }
  if (yesterdayToo) await yesterday(db);
  for (const s of TRADE_SCHEMA.slice(wpColumn)) await db.query(s);
  return db;
}

test("WP given before tiers stays: 50 for each extra position then, and nothing is recounted", async () => {
  const db = await beforeTiers(8, { yesterdayToo: true }); // the step + 7 extra at 50, on an earlier day
  assert.equal(await pointsOf(db), 650);
  const [t] = (await db.query(TRADE_TOTALS_SQL, [WALLET, CHAIN, CORE])).rows;
  assert.deepEqual(t, { counted: 8, legacy_credited: 8, wp: 0 });
  assert.equal(extraTradePoints({ legacyCredited: t.legacy_credited, wp: t.wp }), 350);
  // Counting them again changes nothing; a new day starts at the first tier.
  assert.equal((await count(db, ids(1, 8))).points, 0);
  const r = await count(db, ids(1, 11));
  assert.deepEqual(r.added.map((a) => a.points), [50, 50, 40]);
  assert.equal(await pointsOf(db), 650 + 140);
  const [after] = (await db.query(TRADE_TOTALS_SQL, [WALLET, CHAIN, CORE])).rows;
  assert.equal(extraTradePoints({ legacyCredited: after.legacy_credited, wp: after.wp }), 350 + 140);
});

test("positions credited at 50 earlier the same day, by a version before tiers, count toward the day's 10", async () => {
  const db = await beforeTiers(4); // today: the step + 3 extra at 50 (150)
  const r = await count(db, ids(1, 12));
  // The day's 4th to 10th extra positions: 40 each; the 11th is past the cap.
  assert.deepEqual(r.added.map((a) => a.points), [40, 40, 40, 40, 40, 40, 40, 0]);
  assert.equal(r.capped, 1);
  const [t] = (await db.query(TRADE_TOTALS_SQL, [WALLET, CHAIN, CORE])).rows;
  assert.equal(extraTradePoints({ legacyCredited: t.legacy_credited, wp: t.wp }), 150 + 280);
  assert.equal(await pointsOf(db), 100 + 200 + 150 + 280);
});

test("before the tiers' start day every extra position brings 50, 10 a day, and keeps its 50", async () => {
  process.env.NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM = "2999-01-01";
  const before = await import("../lib/early/tradePoints.ts?before");
  process.env.NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM = "2026-01-01";
  const db = await freshDb();
  const countBefore = (list) =>
    db.transaction((t) =>
      before.countTrades(runner(t), { address: WALLET, chainId: CHAIN, contract: CORE, ids: list, firstStep }),
    );
  await countBefore(["1"]);
  const r = await countBefore(ids(2, 12));
  assert.deepEqual(r.added.map((a) => a.points), [...Array(10).fill(50), 0]);
  assert.equal(r.capped, 1);
  assert.equal(await pointsOf(db), 100 + 200 + 500);
  const [t] = (await db.query(TRADE_TOTALS_SQL, [WALLET, CHAIN, CORE])).rows;
  assert.deepEqual(t, { counted: 12, legacy_credited: 0, wp: 500 });
  // Counted again once the tiers are in force, nothing changes.
  assert.equal((await count(db, ids(1, 12))).points, 0);
  assert.equal(await pointsOf(db), 800);
});

test("positions counted before the daily limit existed stay credited", async () => {
  const db = await PGlite.create();
  for (const s of BASE_SCHEMA) await db.query(s);
  // The table as it was, without the column; then the schema as it is now.
  const [create, index, ...later] = TRADE_SCHEMA;
  await db.query(create);
  await db.query(index);
  await db.query(`insert into early_users (address, points) values ($1, 100)`, [WALLET]);
  for (const id of ["7", "8", "9"]) {
    await db.query(`insert into early_trades (chain_id, contract, position, address) values ($1, $2, $3, $4)`, [
      CHAIN,
      CORE,
      id,
      WALLET,
    ]);
  }
  for (const s of later) await db.query(s);
  assert.deepEqual(
    (await creditedRows(db)).map((x) => x.credited),
    [true, true, true],
  );
});

test("a wallet with no account is refused", async () => {
  const db = await freshDb();
  await assert.rejects(
    db.transaction((t) =>
      countTrades(runner(t), { address: "0xnobody", chainId: CHAIN, contract: CORE, ids: ["1"], firstStep }),
    ),
    /no early access account/,
  );
});

// ------------------------------------------------------------- real Postgres

const LOCAL = /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//;
const url = process.env.TEST_DATABASE_URL ?? "";

test(
  "on a real Postgres server, two counts of different positions at once wait on the wallet lock: 250",
  { skip: !LOCAL.test(url) && "set TEST_DATABASE_URL to a local Postgres (localhost only) to run this" },
  async () => {
    const schema = `trade_test_${randomBytes(4).toString("hex")}`;
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create schema ${schema}`);
    // One connection each (max: 1), so the session's search_path holds for all it runs.
    const conn = () => postgres(url, { max: 1, onnotice: () => {} });
    const [one, two, setup] = [conn(), conn(), conn()];
    for (const c of [one, two, setup]) await c.unsafe(`set search_path to ${schema}`);
    try {
      for (const s of [...BASE_SCHEMA, ...TRADE_SCHEMA]) await setup.unsafe(s);
      await setup.unsafe(`insert into early_users (address, points) values ($1, 100)`, [WALLET]);
      const real = (t) => (text, params) => t.unsafe(text, params ?? []);
      // The first count holds its transaction open after counting #9; the second
      // starts meanwhile with #8. Without the lock, the second would not see #9
      // and both would come to the "first position": 200 in all.
      let release;
      const held = new Promise((resolve) => (release = resolve));
      const slowStep = async (q, first) => {
        const wp = await firstStep(q, first);
        await held;
        return wp;
      };
      const a = one.begin((t) =>
        countTrades(real(t), {
          address: WALLET,
          chainId: CHAIN,
          contract: CORE,
          ids: ["9"],
          tx: { hash: "0xopen9", ids: ["9"] },
          firstStep: slowStep,
        }),
      );
      await new Promise((r) => setTimeout(r, 200));
      const b = two.begin((t) =>
        countTrades(real(t), { address: WALLET, chainId: CHAIN, contract: CORE, ids: ["8"], firstStep }),
      );
      await new Promise((r) => setTimeout(r, 200));
      release();
      const [ra, rb] = await Promise.all([a, b]);
      assert.equal(ra.points + rb.points, 250);
      const [{ points }] = await setup.unsafe(`select points from early_users where address = $1`, [WALLET]);
      assert.equal(points, 350);
    } finally {
      await Promise.all([one.end(), two.end(), setup.end()]);
      await admin.unsafe(`drop schema ${schema} cascade`);
      await admin.end();
    }
  },
);
