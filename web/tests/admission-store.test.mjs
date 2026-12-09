// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The held-quote store (admission.ts, the shared store) on a real Postgres
// engine: PGlite, the one the dev server uses, for what one database does
// across separate calls, as separate app processes make them, and across a
// restart. PGlite has a single backend, so two transactions never overlap
// there; two app processes asking at once are tested at the end against a real
// Postgres server when TEST_DATABASE_URL points at a local one, and skipped
// otherwise.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

import {
  AdmissionRefused,
  FORGET_AFTER_S,
  admitShared,
  heldShared,
  holdsSince,
  migrateHolds,
  noncesShared,
  releaseShared,
  standingShared,
  Unchecked,
} from "../lib/desk/admission.ts";

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const MAKER = "0x" + "9".repeat(40);
const W = (c) => "0x" + c.repeat(40);
const NOW = 1_800_000_000_000; // ms
const T = NOW / 1000;
const CAP = USDC(2000);

let lastNonce = 0n;
const nonce = () => ++lastNonce;

// A rich maker, so only the wallet cap decides, unless a test says otherwise.
const view = (over = {}) => ({
  at: T,
  makerUsdcFree: USDC(1_000_000),
  makerBtcFree: BTC(100),
  writerOpen: 0,
  writerOpenNotional: 0n,
  used: new Set(),
  ...over,
});
const limits = (over = {}) => ({ floorUsdc: USDC(250), floorBtc: BTC(0.05), walletCapUsdc: CAP, ...over });
// A put of `notional` USDC: the maker gives up a small BTC size and the premium.
const ask = (writer, ticket, notional, deadline = T + 20) => ({
  writer,
  maker: MAKER,
  ticket,
  btc: BTC(0.0001),
  usdc: USDC(1),
  deadline,
  notional: USDC(notional),
});
const capRefused = (room) => (err) =>
  err instanceof AdmissionRefused && err.reason === "wallet_cap" && err.walletCap.roomUsdc === USDC(room);

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A store on PGlite in its own folder, as lib/early/db.ts opens one; `dir` reopens an earlier one. */
async function store(dir = mkdtempSync(path.join(tmpdir(), "holds-"))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const pg = await PGlite.create(dir);
  const run = (conn) => async (text, params = []) => (await conn.query(text, params)).rows;
  const db = { query: run(pg), tx: (fn) => pg.transaction((t) => fn(run(t))) };
  await migrateHolds(db, NOW);
  return { db, dir, close: () => pg.close() };
}

const rows = async (db) => Number((await db.query(`select count(*)::int as n from earn_quote_holds`))[0].n);

test("two processes' checks on one store share the cap: the second sees the first's hold", async () => {
  const { db } = await store();
  const w = W("a");
  // Each call is what one app process does: nothing is kept between them but the store.
  const a = await admitShared(db, ask(w, "A", 1500), view(), limits(), NOW, nonce);
  assert.equal(a.walletRoomUsdc, CAP);
  await assert.rejects(admitShared(db, ask(w, "B", 501), view(), limits(), NOW, nonce), capRefused(500));
  const b = await admitShared(db, ask(w, "B", 500), view(), limits(), NOW, nonce);
  assert.notEqual(b.nonce, a.nonce);
  assert.equal(await rows(db), 2, "the refusal held nothing");
});

test("a refreshed quote stays on its slot and is counted once, at its largest", async () => {
  const { db } = await store();
  const w = W("b");
  const first = await admitShared(db, ask(w, "A", 1000), view(), limits(), NOW, nonce);
  const again = await admitShared(db, ask(w, "A", 1200), view({ at: T + 2 }), limits(), NOW + 2000, nonce);
  assert.equal(again.nonce, first.nonce, "same question, same nonce: at most one of them can land");
  const s = await standingShared(db, w, view({ at: T + 2 }), CAP, NOW + 2000);
  assert.equal(s.heldUsdc, USDC(1200), "the slot holds its largest quote, once");
  assert.equal(s.roomUsdc, USDC(800));
  await assert.rejects(admitShared(db, ask(w, "B", 801), view({ at: T + 2 }), limits(), NOW + 2000, nonce), capRefused(800));
});

test("an expired quote frees its room, and is forgotten from the store", async () => {
  const { db } = await store();
  const w = W("c");
  await admitShared(db, ask(w, "A", 1990, T + 20), view(), limits(), NOW, nonce);
  await assert.rejects(admitShared(db, ask(w, "B", 100), view(), limits(), NOW, nonce), capRefused(10));
  // A read of the block at its deadline still counts it: it may land in that block.
  await assert.rejects(
    admitShared(db, ask(w, "B", 100, T + 40), view({ at: T + 20 }), limits(), NOW + 20_000, nonce),
    capRefused(10),
  );
  // One block past its deadline it can no longer land.
  await admitShared(db, ask(w, "B", 2000, T + 41), view({ at: T + 21 }), limits(), NOW + 21_000, nonce);
  // Past FORGET_AFTER_S the row itself goes, on the next check.
  const later = NOW + (41 + FORGET_AFTER_S + 1) * 1000;
  await admitShared(db, ask(W("d"), "X", 10, T + 200), view({ at: later / 1000 }), limits(), later, nonce);
  assert.deepEqual(
    (await db.query(`select writer from earn_quote_holds order by id`)).map((r) => r.writer),
    [W("d")],
  );
});

test("a landed quote is counted once: as a hold before the read shows it, as a position after", async () => {
  const { db } = await store();
  const w = W("e");
  const a = await admitShared(db, ask(w, "A", 1496), view(), limits(), NOW, nonce);
  const checked = new Set([a.nonce]);
  // The read at T+3 shows A landed: its nonce used and its notional open.
  const landed = view({ at: T + 3, used: new Set([a.nonce]), checked, writerOpen: 1, writerOpenNotional: USDC(1496) });
  await assert.rejects(admitShared(db, ask(w, "B", 505), landed, limits(), NOW + 3000, nonce), capRefused(504));
  // Another process's read of the same block or a later one that did not ask
  // about A's nonce still counts A once, as the open position: the store kept
  // the block it landed by, though that check was a refusal.
  const sameBlock = view({ at: T + 3, writerOpen: 1, writerOpenNotional: USDC(1496), checked: new Set() });
  assert.equal((await standingShared(db, w, sameBlock, CAP, NOW + 3000)).roomUsdc, USDC(504));
  // A read of an earlier block, from before it landed, counts it as a hold instead, once.
  const before = view({ at: T + 1, checked });
  assert.equal((await standingShared(db, w, before, CAP, NOW + 3000)).roomUsdc, USDC(504));
  await admitShared(db, ask(w, "B", 504), landed, limits(), NOW + 3000, nonce);
});

test("a slot made after the read began is not guessed at: the check asks for a new read", async () => {
  const { db } = await store();
  const w = W("f");
  // Process 1 read the chain before process 2 made A's slot.
  const old = view({ checked: new Set() });
  const a = await admitShared(db, ask(w, "A", 1000), view({ checked: new Set() }), limits(), NOW, nonce);
  await assert.rejects(admitShared(db, ask(w, "B", 100), old, limits(), NOW, nonce), (e) => e instanceof Unchecked);
  await assert.rejects(standingShared(db, w, old, CAP, NOW), (e) => e instanceof Unchecked);
  // Its new read asks about A's nonce (noncesShared), and the check goes on.
  assert.deepEqual((await noncesShared(db, w, NOW)).map((s) => s.nonce), [a.nonce]);
  await admitShared(db, ask(w, "B", 1000), view({ checked: new Set([a.nonce]) }), limits(), NOW, nonce);
});

test("a restart keeps every hold that can still land, and the store's start time", async () => {
  const one = await store();
  const w = W("1");
  await admitShared(one.db, ask(w, "A", 1500), view(), limits(), NOW, nonce);
  const since = await holdsSince(one.db);
  await one.close();
  // A new process on the same database.
  const two = await store(one.dir);
  await migrateHolds(two.db, NOW + 60_000);
  assert.equal(await holdsSince(two.db), since, "a restart does not move the start: no new wait");
  await assert.rejects(admitShared(two.db, ask(w, "B", 501), view(), limits(), NOW + 5000, nonce), capRefused(500));
  await two.close();
});

test("the capacity pool is shared too: two writers are never quoted the same room", async () => {
  const { db } = await store();
  const tight = view({ makerUsdcFree: USDC(260) }); // 10 USDC above the 250 floor
  const big = (writer) => ({ ...ask(writer, "A", 100), usdc: USDC(6) });
  await admitShared(db, big(W("2")), tight, limits(), NOW, nonce);
  await assert.rejects(admitShared(db, big(W("3")), tight, limits(), NOW, nonce), (e) => e.reason === "capacity");
  const held = await heldShared(db, MAKER, NOW);
  assert.equal(held.need.usdc, USDC(6));
  assert.deepEqual(held.outstanding, { slots: 1, quotes: 1 });
});

test("a released quote gives its room back; the cohort's shared slot counts once across processes", async () => {
  const { db } = await store();
  const w = W("4");
  const a = await admitShared(db, ask(w, "A", 1800), view(), limits(), NOW, nonce);
  await releaseShared(db, a.id);
  assert.equal(await rows(db), 0);
  const c = W("5");
  const cohort = limits({ maxOpen: 1 });
  const first = await admitShared(db, ask(c, "A", 1200), view(), cohort, NOW, nonce);
  // At the limit, a new question shares the slot: it and A exclude each other, so A is not counted against it.
  const second = await admitShared(db, ask(c, "B", 2000), view({ checked: new Set([first.nonce]) }), cohort, NOW, nonce);
  assert.equal(second.nonce, first.nonce);
});

test("fails closed: when the store cannot be read or written, nothing is admitted", async () => {
  const { db } = await store();
  const broken = { query: db.query, tx: () => Promise.reject(new Error("connection refused")) };
  await assert.rejects(admitShared(broken, ask(W("6"), "A", 10), view(), limits(), NOW, nonce), /connection refused/);
  // A write that fails inside the transaction rolls the whole check back.
  const failing = {
    query: db.query,
    tx: (fn) => db.tx((q) => fn((text, params) => (/^\s*insert into earn_quote_holds/.test(text) ? Promise.reject(new Error("disk full")) : q(text, params)))),
  };
  await assert.rejects(admitShared(failing, ask(W("6"), "A", 10), view(), limits(), NOW, nonce), /disk full/);
  assert.equal(await rows(db), 0);
});

// Two app processes at once, on a real Postgres server.

const LOCAL = /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//;
const url = process.env.TEST_DATABASE_URL ?? "";
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers", "holds-worker.mjs");

/** Runs one worker process; resolves with what it printed (JSON). */
function worker(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], {
      env: { ...process.env, NODE_NO_WARNINGS: "1", ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker exited ${code}`))));
  });
}

test(
  "on a real Postgres server, separate processes asking at once never hold more than the cap",
  { skip: !LOCAL.test(url) && "set TEST_DATABASE_URL to a local Postgres (localhost only) to run this" },
  async () => {
    const schema = `holds_test_${randomBytes(4).toString("hex")}`;
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create schema ${schema}`);
    try {
      const writer = W("7");
      const start = Date.now() + 1500; // every process fires at this moment
      const env = (i, extra = {}) => ({ HOLDS_URL: url, HOLDS_SCHEMA: schema, HOLDS_WRITER: writer, HOLDS_START: String(start), HOLDS_ID: String(i), ...extra });
      // 6 processes x 8 questions, 150 to 290 USDC each: 48 asks, about 10,000 USDC asked for against a 2,000 cap.
      const results = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => worker(env(i))));
      const admitted = results.flatMap((r) => r.admitted);
      const refused = results.flatMap((r) => r.refused);
      const errors = results.flatMap((r) => r.errors);
      assert.deepEqual(errors, [], "every ask was admitted or refused, none failed");
      const sum = admitted.reduce((s, a) => s + BigInt(a.notional), 0n);
      assert.ok(sum <= CAP, `admitted ${sum} > cap ${CAP}`);
      assert.ok(CAP - sum < USDC(150), `the room was used: ${sum} admitted, smallest ask 150`);
      assert.ok(refused.every((r) => r === "wallet_cap"), `refusals: ${refused}`);
      const conn = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: schema } });
      const [{ held }] = await conn.unsafe(`select coalesce(sum(notional), 0)::text as held from earn_quote_holds where writer = $1`, [writer]);
      assert.equal(BigInt(held), sum, "the store holds exactly what was admitted");
      // A process started after them all, as after a restart, sees their holds.
      const late = await worker(env(9, { HOLDS_START: String(Date.now()), HOLDS_ASKS: "150" }));
      assert.deepEqual(late.admitted, [], "nothing more fits while their quotes can still land");
      assert.deepEqual(late.refused, ["wallet_cap"]);
      await conn.end();
    } finally {
      await admin.unsafe(`drop schema ${schema} cascade`);
      await admin.end();
    }
  },
);
