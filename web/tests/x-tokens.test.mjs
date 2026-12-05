// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The kept X sign-in (lib/early/xtokens.ts): sealed at rest, used while it
// lasts, refreshed once when it runs out (even with two checks at once), and
// dropped when it cannot be used, on a real Postgres engine (PGlite). The last
// test runs separate server processes against a real Postgres server, and is
// skipped unless TEST_DATABASE_URL points at a local one.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

import {
  dropXTokens,
  hasXTokens,
  keepXTokens,
  safeMessage,
  seal,
  unseal,
  X_TOKEN_SCHEMA,
  xAccessFor,
  xTokenKeyFrom,
  XTokenGone,
} from "../lib/early/xtokens.ts";

const A = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const X = "1900000000000000001";
const KEY = randomBytes(32);
const NOW = Date.parse("2026-12-05T12:00:00Z");
const later = (s) => new Date(NOW + s * 1000);

async function freshDb() {
  const db = await PGlite.create();
  await db.query(`create table early_users (address text primary key)`);
  for (const s of X_TOKEN_SCHEMA) await db.query(s);
  await db.query(`insert into early_users (address) values ($1)`, [A]);
  return db;
}
const q = (db) => (text, params) => db.query(text, params).then((r) => r.rows);
const tx = (db) => (fn) => db.transaction((t) => fn((text, params) => t.query(text, params).then((r) => r.rows)));
const noRefresh = async () => assert.fail("no refresh expected");

test("sealed tokens open only under the same key, and not after tampering", () => {
  const sealed = seal(KEY, "access-123");
  assert.notEqual(sealed, "access-123");
  assert.ok(!sealed.includes("access-123"));
  assert.equal(unseal(KEY, sealed), "access-123");
  assert.equal(unseal(randomBytes(32), sealed), null);
  const [iv, tag, body] = sealed.split(".");
  const flipped = Buffer.from(body, "base64url");
  flipped[0] ^= 1;
  assert.equal(unseal(KEY, [iv, tag, flipped.toString("base64url")].join(".")), null);
  assert.equal(unseal(KEY, "not-sealed"), null);
  // A fresh iv each time: the same token never seals to the same text.
  assert.notEqual(seal(KEY, "access-123"), sealed);
});

test("the database holds no token in the clear", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-123", refresh: "refresh-456", expiresAt: later(7200) });
  const [row] = await q(db)(`select * from early_x_tokens`);
  assert.ok(!JSON.stringify(row).includes("access-123"));
  assert.ok(!JSON.stringify(row).includes("refresh-456"));
  assert.equal(await hasXTokens(q(db), A, X), true);
  assert.equal(await hasXTokens(q(db), A, "other"), false);
});

test("a sign-in still in date is used as it is", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(7200) });
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), "access-1");
});

test("no sign-in kept: nothing to use", async () => {
  const db = await freshDb();
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), null);
});

test("a sign-in kept for another X account, or under another secret, is dropped", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, "1900000000000000999", { access: "a", refresh: "r", expiresAt: later(7200) });
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), null);
  assert.equal((await q(db)(`select 1 from early_x_tokens`)).length, 0);

  await keepXTokens(q(db), randomBytes(32), A, X, { access: "a", refresh: "r", expiresAt: later(7200) });
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), null);
  assert.equal((await q(db)(`select 1 from early_x_tokens`)).length, 0);
});

test("a sign-in that has run out (or is about to) is refreshed and the new pair kept", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(30) });
  const spent = [];
  const refresh = async (r) => {
    spent.push(r);
    return { access: "access-2", refresh: "refresh-2", expiresAt: later(7200) };
  };
  assert.equal(await xAccessFor(tx(db), KEY, A, X, refresh, () => NOW), "access-2");
  assert.deepEqual(spent, ["refresh-1"]);
  // Kept: the next use takes the new token without refreshing.
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), "access-2");
});

test("a refresh that brings no new refresh token keeps the old one", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(-10) });
  await xAccessFor(tx(db), KEY, A, X, async () => ({ access: "access-2", refresh: null, expiresAt: later(-10) }), () => NOW);
  const spent = [];
  await xAccessFor(tx(db), KEY, A, X, async (r) => (spent.push(r), { access: "access-3", refresh: null, expiresAt: later(7200) }), () => NOW);
  assert.deepEqual(spent, ["refresh-1"]);
});

test("a refresh X refuses drops the sign-in; one without a refresh token is dropped when it runs out", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(-10) });
  const refused = async () => {
    throw new XTokenGone("refused");
  };
  assert.equal(await xAccessFor(tx(db), KEY, A, X, refused, () => NOW), null);
  assert.equal((await q(db)(`select 1 from early_x_tokens`)).length, 0);

  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: null, expiresAt: later(-10) });
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), null);
  assert.equal((await q(db)(`select 1 from early_x_tokens`)).length, 0);
});

test("a refresh that fails for another reason (X not answering) keeps the sign-in for a later try", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(-10) });
  await assert.rejects(
    xAccessFor(tx(db), KEY, A, X, async () => {
      throw new Error("timeout");
    }, () => NOW),
    /timeout/,
  );
  assert.equal(await hasXTokens(q(db), A, X), true);
});

test("two checks at once spend the refresh token once", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(-10) });
  let calls = 0;
  const refresh = async (r) => {
    calls += 1;
    assert.equal(r, "refresh-1");
    await new Promise((res) => setTimeout(res, 50));
    return { access: "access-2", refresh: "refresh-2", expiresAt: later(7200) };
  };
  const got = await Promise.all([1, 2, 3].map(() => xAccessFor(tx(db), KEY, A, X, refresh, () => NOW)));
  assert.deepEqual(got, ["access-2", "access-2", "access-2"]);
  assert.equal(calls, 1);
});

test("a later sign-in replaces the kept one, and dropping removes it", async () => {
  const db = await freshDb();
  await keepXTokens(q(db), KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(7200) });
  await keepXTokens(q(db), KEY, A, X, { access: "access-9", refresh: "refresh-9", expiresAt: later(7200) });
  assert.equal(await xAccessFor(tx(db), KEY, A, X, noRefresh, () => NOW), "access-9");
  assert.equal((await q(db)(`select 1 from early_x_tokens`)).length, 1);
  await dropXTokens(q(db), A);
  assert.equal(await hasXTokens(q(db), A, X), false);
});

test("SESSION_SECRET decides the key: the same secret opens, a changed one drops the sign-in", async () => {
  const before = xTokenKeyFrom("a".repeat(40));
  assert.deepEqual(xTokenKeyFrom("a".repeat(40)), before);
  assert.equal(before.length, 32);
  const after = xTokenKeyFrom("b".repeat(40));
  assert.notDeepEqual(after, before);

  const db = await freshDb();
  await keepXTokens(q(db), before, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(7200) });
  assert.equal(await xAccessFor(tx(db), before, A, X, noRefresh, () => NOW), "access-1");
  // After the secret changes: nothing opens, nothing is sent to X, the row goes; the next check signs in again.
  assert.equal(await xAccessFor(tx(db), after, A, X, noRefresh, () => NOW), null);
  assert.equal(await hasXTokens(q(db), A, X), false);
  // Even a run-out sign-in is not refreshed with a refresh token sealed under the old secret.
  await keepXTokens(q(db), before, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: later(-10) });
  assert.equal(await xAccessFor(tx(db), after, A, X, noRefresh, () => NOW), null);
});

test("log lines never carry a token", () => {
  const token = "VGhpc0lzQUZha2VYQWNjZXNzVG9rZW5UaGF0SXNMb25nOjE3MzM0MDAwMDA6MTphdDox";
  assert.equal(safeMessage(new Error(`X answered 500 for /2/users/me with ${token}`)), "X answered 500 for /2/users/me with <redacted>");
  assert.equal(safeMessage(new Error(`refresh_token=${token}&grant_type=refresh_token`)), "refresh_token=<redacted>&grant_type=refresh_token");
  // What the X path does log stays readable.
  const plain = "X answered 403 for /2/users/me (Client Forbidden, client-forbidden, client-not-enrolled)";
  assert.equal(safeMessage(new Error(plain)), plain);
  assert.equal(safeMessage(new Error("X answered 429 for /2/users/:id/liked_tweets")), "X answered 429 for /2/users/:id/liked_tweets");
  // Something thrown that is not an Error (it could be a response body) is not printed.
  assert.equal(safeMessage({ access_token: token }), "(object thrown)");
  assert.equal(safeMessage(token), "(string thrown)");
});

// ------------------------------------------------------------- real Postgres

const LOCAL = /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//;
const url = process.env.TEST_DATABASE_URL ?? "";

test(
  "on a real Postgres server, six server processes with a run-out sign-in spend X's refresh token once",
  { skip: !LOCAL.test(url) && "set TEST_DATABASE_URL to a local Postgres (localhost only) to run this" },
  async () => {
    const schema = `xtoken_test_${randomBytes(4).toString("hex")}`;
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create schema ${schema}`);
    const setup = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: schema } });
    // X's refresh, as X does it: each refresh token works once; a spent one is refused.
    let refreshes = 0;
    let live = "refresh-1";
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 300)); // long enough for the others to queue on the row
      if (body !== live) {
        res.writeHead(400).end();
        return;
      }
      live = `refresh-${refreshes + 1}`;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access: `access-${refreshes + 1}`, refresh: live }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const sq = (text, params = []) => setup.unsafe(text, params);
      await sq(`create table early_users (address text primary key)`);
      for (const s of X_TOKEN_SCHEMA) await sq(s);
      await sq(`insert into early_users (address) values ($1)`, [A]);
      await keepXTokens(sq, KEY, A, X, { access: "access-1", refresh: "refresh-1", expiresAt: new Date(Date.now() - 10_000) });

      const worker = fileURLToPath(new URL("./helpers/x-token-worker.mjs", import.meta.url));
      const env = {
        ...process.env,
        DB_URL: url,
        SCHEMA: schema,
        KEY_HEX: KEY.toString("hex"),
        REFRESH_URL: `http://127.0.0.1:${server.address().port}/`,
        ADDRESS: A,
        X_ID: X,
        START_AT: String(Date.now() + 1500),
      };
      const runs = await Promise.all(
        Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, [worker], { env, timeout: 30_000 })),
      );
      const got = runs.map((r) => JSON.parse(r.stdout.trim().split("\n").pop()).got);
      assert.deepEqual(got, Array(6).fill("access-2"));
      assert.equal(refreshes, 1);
      // The new pair is kept: the next process uses it without refreshing.
      const [row] = await sq(`select expires_at from early_x_tokens where address = $1`, [A]);
      assert.ok(new Date(row.expires_at).getTime() > Date.now() + 3600_000);
    } finally {
      server.close();
      await setup.end();
      await admin.unsafe(`drop schema ${schema} cascade`);
      await admin.end();
    }
  },
);
