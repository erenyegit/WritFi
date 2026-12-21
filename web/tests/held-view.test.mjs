// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// What a held wallet's owner is shown (lib/early/heldView.ts): the total
// alone, and no step notice naming WP that were not added. A wallet that is
// not held, or whose hold is released, is shown exactly as before.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";

import { accountView, stepOutcome } from "../lib/early/heldView.ts";
import { wpHeld } from "../lib/early/wpHold.ts";

const ADDR = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";

const account = () => ({
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  code: "abc123",
  points: 2,
  rank: 9000,
  total: 25000,
  referrals: {
    counted: 3,
    joined: 5,
    points: 150,
    recent: [{ username: "friend", base: 50, audience: 0, verified: 0, total: 50, tier: null, at: "2026-12-10T00:00:00.000Z" }],
  },
  x: "someone",
  done: ["waitlist", "follow_x", "testnet"],
  invited: true,
  articleOpened: false,
  gifts: 100,
  trades: { counted: 7, extra: 240 },
  contest: null,
  breakdown: true,
});

test("held view: a wallet that is not held is shown as it is", () => {
  const a = account();
  assert.deepEqual(accountView(a, false), account());
});

test("held view: a held wallet's pass shows its total and no WP breakdown", () => {
  const v = accountView(account(), true);
  assert.equal(v.breakdown, false);
  assert.equal(v.points, 2, "the real balance is kept");
  assert.equal(v.referrals.points, 0);
  assert.deepEqual(v.referrals.recent, [], "no per-friend WP");
  assert.equal(v.trades.extra, 0);
  assert.equal(v.gifts, 0);
  // Facts that name no WP stay: steps done, friends counted, positions counted, rank.
  assert.deepEqual(v.done, account().done);
  assert.equal(v.referrals.counted, 3);
  assert.equal(v.referrals.joined, 5);
  assert.equal(v.trades.counted, 7);
  assert.equal(v.rank, 9000);
  assert.equal(v.x, "someone");
});

test("held view: a step notice names WP only when they were added and the wallet is not held", () => {
  assert.equal(stepOutcome(true, false, "settleddone", "settledseen"), "settleddone");
  assert.equal(stepOutcome(false, true, "settleddone", "settledseen"), "settledseen", "held: the credit was refused");
  assert.equal(stepOutcome(true, true, "settleddone", "settledseen"), "settledseen", "held: credited before the hold");
  assert.equal(stepOutcome(false, false, "liked", "likeseen"), "likeseen", "not on the pass: no WP named");
});

test("held view: a released wallet is shown as before on its next read", async () => {
  const db = await PGlite.create();
  const q = (text, params) => db.query(text, params).then((r) => r.rows);
  await db.query(`create table public.writ_wp_hold_a (address text primary key, released_at timestamptz)`);
  await db.query(`create function public.writ_wp_held_20261218(who text) returns boolean
     language sql stable as $$ select exists (select 1 from public.writ_wp_hold_a h
       where h.address = lower(who) and h.released_at is null) $$`);
  await db.query(`insert into public.writ_wp_hold_a (address) values ($1)`, [ADDR]);

  const held = await wpHeld(q, ADDR.toUpperCase().replace("0X", "0x"));
  assert.equal(held, true);
  assert.equal(accountView(account(), held).breakdown, false);

  await db.query(`update public.writ_wp_hold_a set released_at = now() where address = $1`, [ADDR]);
  const after = await wpHeld(q, ADDR);
  assert.equal(after, false);
  assert.deepEqual(accountView(account(), after), account());
});
