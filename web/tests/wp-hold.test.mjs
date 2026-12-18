// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// Held WP (lib/early/wpHold.ts) on a real Postgres engine (PGlite): nothing is
// held until the reviewed SQL has added its function, a held wallet's positions
// are counted with no WP, and a wallet that is not held earns as before.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";

import { countTrades, TRADE_SCHEMA } from "../lib/early/tradePoints.ts";
import { wpHeld } from "../lib/early/wpHold.ts";

const HELD = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const FREE = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const CHAIN = 91342;
const CORE = "0xca0470b69c5fb9f28c64d65228f3e4879b85b4f2";
const STEP_WP = 200;

// The hold as the reviewed SQL makes it: its table, its function and the
// trigger that refuses any other balance for a held wallet.
const HOLD_SQL = [
  `create table public.writ_wp_hold_20261218 (
     address text primary key, previous_wp integer not null, selection_sha256 text not null,
     applied_at timestamptz not null default now(), released_at timestamptz)`,
  `create function public.writ_wp_held_20261218(who text) returns boolean
     language sql stable security definer set search_path = pg_catalog
     as $$ select exists (select 1 from public.writ_wp_hold_20261218 h
       where h.address = lower(who) and h.released_at is null) $$`,
  `create function public.writ_wp_guard_20261218() returns trigger
     language plpgsql set search_path = pg_catalog as $$
     begin
       if new.points is distinct from 2 and public.writ_wp_held_20261218(new.address) then
         raise exception 'WP_RESTRICTED' using errcode = 'P0001';
       end if;
       return new;
     end $$`,
  `create trigger writ_wp_guard_20261218 after insert or update on public.early_users
     for each row execute function public.writ_wp_guard_20261218()`,
];

async function freshDb({ hold = true } = {}) {
  const db = await PGlite.create();
  await db.query(`create table early_users (address text primary key, points integer not null default 0)`);
  await db.query(`create table early_quests (
    address text not null references early_users (address), quest text not null, points integer not null,
    detail text, done_at timestamptz not null default now(), primary key (address, quest))`);
  for (const s of TRADE_SCHEMA) await db.query(s);
  await db.query(`insert into early_users (address, points) values ($1, 2), ($2, 100)`, [HELD, FREE]);
  if (hold) {
    for (const s of HOLD_SQL) await db.query(s);
    await db.query(`insert into writ_wp_hold_20261218 (address, previous_wp, selection_sha256) values ($1, 4321, 'x')`, [HELD]);
  }
  return db;
}
const q = (db) => (text, params) => db.query(text, params).then((r) => r.rows);
const points = async (db, a) => (await db.query(`select points from early_users where address = $1`, [a])).rows[0].points;

/** countTrades as store.ts's syncTrades calls it: held read first, the first-position step awarded once. */
const sync = (db, address, ids) =>
  db.transaction(async (tx) => {
    const tq = (text, params) => tx.query(text, params).then((r) => r.rows);
    const held = await wpHeld(tq, address);
    return countTrades(tq, {
      address,
      chainId: CHAIN,
      contract: CORE,
      ids,
      held,
      firstStep: async (q2, first) => {
        if (await wpHeld(q2, address)) return 0;
        const added = await q2(
          `insert into early_quests (address, quest, points, detail) values ($1, 'testnet', $2, $3)
           on conflict do nothing returning quest`,
          [address, STEP_WP, `position #${first}`],
        );
        if (!added.length) return 0;
        await q2(`update early_users set points = points + $2 where address = $1`, [address, STEP_WP]);
        return STEP_WP;
      },
    });
  });

test("nothing is held before the reviewed SQL has run", async () => {
  const db = await freshDb({ hold: false });
  assert.equal(await wpHeld(q(db), HELD), false);
  assert.equal(await wpHeld(q(db), FREE), false);
});

test("the held wallet, in any case, is held; others are not; a released one is not", async () => {
  const db = await freshDb();
  assert.equal(await wpHeld(q(db), HELD), true);
  assert.equal(await wpHeld(q(db), HELD.toUpperCase().replace("0X", "0x")), true);
  assert.equal(await wpHeld(q(db), FREE), false);
  await db.query(`update writ_wp_hold_20261218 set released_at = now()`);
  assert.equal(await wpHeld(q(db), HELD), false);
});

test("a held wallet's positions are counted with no WP and no step", async () => {
  const db = await freshDb();
  const r = await sync(db, HELD, ["11", "12", "13"]);
  assert.deepEqual({ counted: r.counted, points: r.points, capped: r.capped, held: r.held }, { counted: 3, points: 0, capped: 0, held: true });
  assert.equal(await points(db, HELD), 2);
  const rows = (await db.query(`select count(*)::int n, count(*) filter (where credited)::int c from early_trades where address = $1`, [HELD])).rows[0];
  assert.deepEqual(rows, { n: 3, c: 0 });
  assert.equal((await db.query(`select 1 from early_quests where address = $1`, [HELD])).rows.length, 0);
  // Asking again adds nothing, and nothing fails.
  const again = await sync(db, HELD, ["11", "12", "13", "14"]);
  assert.equal(again.points, 0);
  assert.equal(await points(db, HELD), 2);
});

test("a wallet that is not held earns as before, next to a held one", async () => {
  const db = await freshDb();
  await sync(db, HELD, ["21"]);
  const r = await sync(db, FREE, ["31", "32"]);
  assert.equal(r.held, undefined);
  assert.equal(r.points, STEP_WP + 50);
  assert.equal(await points(db, FREE), 100 + STEP_WP + 50);
});

test("the trigger refuses a WP change the app missed, and only for the held wallet", async () => {
  const db = await freshDb();
  await assert.rejects(db.query(`update early_users set points = points + 50 where address = $1`, [HELD]), /WP_RESTRICTED/);
  assert.equal(await points(db, HELD), 2);
  await db.query(`update early_users set points = points + 50 where address = $1`, [FREE]);
  assert.equal(await points(db, FREE), 150);
});
