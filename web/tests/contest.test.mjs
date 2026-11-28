// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The X contest's entries on a real Postgres engine: PGlite, the one the dev
// server uses. One entry per wallet and per X account, kept as sent.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";

import {
  CONTEST_SCHEMA,
  contestEntries,
  ContestRefused,
  contestSettings,
  enterContest,
  entryOf,
  MAX_ENTRY_CHARS,
  setContest,
} from "../lib/early/contest.ts";

const A = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const B = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const C = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const D = "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65";
const E = "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc";
const CHALLENGE = "https://x.com/Writ_Fi/status/2127000000000000001";
const quote = (n) => `https://x.com/someone/status/21270000000000001${String(n).padStart(2, "0")}`;
const future = () => new Date(Date.now() + 3600_000);

async function freshDb() {
  const db = await PGlite.create();
  await db.query(`create table early_users (address text primary key, points integer not null default 0)`);
  for (const s of CONTEST_SCHEMA) await db.query(s);
  for (const a of [A, B, C, D, E]) await db.query(`insert into early_users (address) values ($1)`, [a]);
  return db;
}
const q = (db) => (text, params) => db.query(text, params).then((r) => r.rows);
const refused = (reason) => (err) => err instanceof ContestRefused && err.reason === reason;

test("before its challenge post is set the contest takes no entry", async () => {
  const db = await freshDb();
  assert.deepEqual(await contestSettings(q(db)), { postUrl: null, closesAt: null, open: false });
  await assert.rejects(enterContest(q(db), { address: A, xId: "1", xHandle: "a", url: quote(1) }), refused("not_open"));
});

test("an entry is kept as sent, once: a second one is refused and changes nothing", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: future() });
  const sent = await enterContest(q(db), { address: A, xId: "1", xHandle: "a", url: `${quote(1)}?s=20` });
  assert.equal(sent.url, `${quote(1)}?s=20`);
  await assert.rejects(enterContest(q(db), { address: A, xId: "1", xHandle: "a", url: quote(2) }), refused("already"));
  assert.equal((await entryOf(q(db), A)).url, `${quote(1)}?s=20`);
  assert.equal((await contestEntries(q(db))).length, 1);
});

test("one X account enters once, whichever wallet it is linked to", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: future() });
  await enterContest(q(db), { address: A, xId: "1", xHandle: "a", url: quote(1) });
  await assert.rejects(enterContest(q(db), { address: B, xId: "1", xHandle: "a", url: quote(2) }), refused("x_taken"));
  await enterContest(q(db), { address: B, xId: "2", xHandle: "b", url: quote(3) });
  assert.deepEqual(
    (await contestEntries(q(db))).map((e) => [e.address, e.xHandle]),
    [
      [A, "a"],
      [B, "b"],
    ],
  );
});

test("after the closing time no entry is taken; the ones sent stay", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: future() });
  await enterContest(q(db), { address: A, xId: "1", xHandle: "a", url: quote(1) });
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: new Date(Date.now() - 1000) });
  assert.equal((await contestSettings(q(db))).open, false);
  await assert.rejects(enterContest(q(db), { address: B, xId: "2", xHandle: "b", url: quote(2) }), refused("closed"));
  assert.equal((await contestEntries(q(db))).length, 1);
});

test("any text is kept exactly as sent: another site, a link with no scheme, the challenge post, spaces", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: future() });
  const sent = {
    [A]: "https://example.com/not/x?really=1",
    [B]: "x.com/b_writes/status/2127000000000000201",
    [C]: `${CHALLENGE}?s=20`,
    [D]: "  https://x.com/d_writes/status/2127000000000000401  ",
    [E]: "javascript:alert(1)",
  };
  let n = 0;
  for (const [address, text] of Object.entries(sent)) {
    const kept = await enterContest(q(db), { address, xId: String(++n), xHandle: `w${n}`, url: text });
    assert.equal(kept.url, text);
  }
  for (const [address, text] of Object.entries(sent)) assert.equal((await entryOf(q(db), address)).url, text);
});

test("an empty entry, one of spaces only, or one too long is refused, and the wallet can still send one", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: future() });
  await assert.rejects(enterContest(q(db), { address: C, xId: "3", xHandle: "c", url: "" }), refused("empty"));
  await assert.rejects(enterContest(q(db), { address: C, xId: "3", xHandle: "c", url: "   " }), refused("empty"));
  await assert.rejects(enterContest(q(db), { address: C, xId: "3", xHandle: "c", url: 42 }), refused("empty"));
  await assert.rejects(
    enterContest(q(db), { address: C, xId: "3", xHandle: "c", url: "x".repeat(MAX_ENTRY_CHARS + 1) }),
    refused("too_long"),
  );
  const ok = "x".repeat(MAX_ENTRY_CHARS);
  assert.equal((await enterContest(q(db), { address: C, xId: "3", xHandle: "c", url: ok })).url, ok);
});

test("without a closing time, a set contest stays open", async () => {
  const db = await freshDb();
  await setContest(q(db), { postUrl: CHALLENGE, closesAt: null });
  assert.equal((await contestSettings(q(db))).open, true);
  // Clearing the post hides it again.
  await setContest(q(db), { postUrl: null, closesAt: null });
  assert.deepEqual(await contestSettings(q(db)), { postUrl: null, closesAt: null, open: false });
});
