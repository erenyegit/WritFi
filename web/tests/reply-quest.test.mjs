// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// "Friday settlement on X" (lib/early/replyQuest.ts): which reply links are
// read, which replies count, and the claims on a real Postgres engine (PGlite,
// the one the dev server uses): once per wallet, and a reply once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PGlite } from "@electric-sql/pglite";

import { judgeReply, recordReply, REPLY_SCHEMA, replyClaimedElsewhere, replyIdFrom } from "../lib/early/replyQuest.ts";

const A = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const B = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const POST = "2127000000000000001";
const REPLY = "2127000000000000555";

async function freshDb() {
  const db = await PGlite.create();
  await db.query(`create table early_users (address text primary key)`);
  for (const s of REPLY_SCHEMA) await db.query(s);
  for (const a of [A, B]) await db.query(`insert into early_users (address) values ($1)`, [a]);
  return db;
}
const q = (db) => (text, params) => db.query(text, params).then((r) => r.rows);

test("reply links in the forms X hands out give the post id", () => {
  for (const link of [
    `https://x.com/someone/status/${REPLY}`,
    `https://x.com/someone/status/${REPLY}?s=46&t=abc`,
    `x.com/someone/status/${REPLY}/`,
    `https://twitter.com/someone/status/${REPLY}`,
    `https://mobile.x.com/someone/status/${REPLY}`,
    `https://x.com/i/web/status/${REPLY}`,
    // The account in the path is not checked here, not even its length: X says who wrote the post.
    `https://x.com/a_name_longer_than_15/status/${REPLY}`,
    `  https://www.x.com/someone/statuses/${REPLY}  `,
  ]) {
    assert.equal(replyIdFrom(link), REPLY, link);
  }
});

test("anything that is not a post link gives nothing", () => {
  for (const bad of ["", "   ", REPLY, "https://x.com/someone", "https://example.com/x/status/1", "https://x.com.evil.io/a/status/1", null, 42]) {
    assert.equal(replyIdFrom(bad), null, String(bad));
  }
});

test("only a reply to the post itself, from the linked account, counts", () => {
  assert.equal(judgeReply({ authorId: "7", repliedTo: [POST] }, "7", POST), "ok");
  assert.equal(judgeReply(null, "7", POST), "gone");
  assert.equal(judgeReply({ authorId: "8", repliedTo: [POST] }, "7", POST), "other");
  // A reply to a comment under the post, or a post that replies to nothing.
  assert.equal(judgeReply({ authorId: "7", repliedTo: ["2127000000000000777"] }, "7", POST), "notdirect");
  assert.equal(judgeReply({ authorId: "7", repliedTo: [] }, "7", POST), "notdirect");
});

test("a wallet claims once", async () => {
  const db = await freshDb();
  assert.equal(await recordReply(q(db), { address: A, xId: "7", replyId: REPLY }), true);
  assert.equal(await recordReply(q(db), { address: A, xId: "7", replyId: "2127000000000000556" }), false);
  const rows = await q(db)(`select reply_id from early_reply_claims where address = $1`, [A]);
  assert.deepEqual(rows, [{ reply_id: REPLY }]);
});

test("the same reply cannot be used by another wallet", async () => {
  const db = await freshDb();
  await recordReply(q(db), { address: A, xId: "7", replyId: REPLY });
  // Seen before X is read, so the second wallet is turned away without a paid check.
  assert.equal(await replyClaimedElsewhere(q(db), REPLY, B), true);
  assert.equal(await replyClaimedElsewhere(q(db), REPLY, A), false);
  // And held by the table, should two claims race.
  assert.equal(await recordReply(q(db), { address: B, xId: "8", replyId: REPLY }), false);
  assert.equal((await q(db)(`select 1 from early_reply_claims`)).length, 1);
});

test("the table itself refuses a reply already claimed, whatever link form it was pasted in", async () => {
  const db = await freshDb();
  const forms = [
    `https://x.com/someone/status/${REPLY}?s=46`,
    `https://twitter.com/i/web/status/${REPLY}`,
    `mobile.x.com/someone_else/status/${REPLY}/photo/1`,
  ];
  const ids = forms.map(replyIdFrom);
  assert.deepEqual(ids, [REPLY, REPLY, REPLY]);

  assert.equal(await recordReply(q(db), { address: A, xId: "7", replyId: ids[0] }), true);
  // Past the pre-check (replyClaimedElsewhere), as two claims racing would be: the unique key decides.
  assert.equal(await recordReply(q(db), { address: B, xId: "8", replyId: ids[1] }), false);
  // A plain insert, without "on conflict do nothing", hits the unique key on (quest, reply_id).
  await assert.rejects(
    db.query(`insert into early_reply_claims (quest, reply_id, address, x_id) values ('friday_settlement', $1, $2, '8')`, [ids[2], B]),
    (err) => err.code === "23505" && /reply_id/.test(err.detail ?? err.message),
  );
  // And on (quest, address): a wallet holds one claim.
  await assert.rejects(
    db.query(`insert into early_reply_claims (quest, reply_id, address, x_id) values ('friday_settlement', '2127000000000000999', $1, '7')`, [A]),
    (err) => err.code === "23505",
  );
});

test("two claims at once: one is recorded and credited", async () => {
  const db = await freshDb();
  await db.query(`create table early_quests (address text, quest text, points int, primary key (address, quest))`);
  // What store.ts's confirmFridayReply does in its transaction: record, then credit.
  const claimTx = (address, xId) =>
    db.transaction(async (t) => {
      const tq = (text, params) => t.query(text, params).then((r) => r.rows);
      if (!(await recordReply(tq, { address, xId, replyId: REPLY }))) return false;
      await tq(`insert into early_quests (address, quest, points) values ($1, 'friday_settlement', 50) on conflict do nothing`, [address]);
      return true;
    });
  // The same wallet twice, and another wallet with the same reply, all at once.
  // (PGlite runs transactions one at a time; on Postgres the second insert
  // waits for the first to commit, then does nothing. Either way one wins.)
  const won = await Promise.all([claimTx(A, "7"), claimTx(A, "7"), claimTx(B, "8")]);
  assert.equal(won.filter(Boolean).length, 1);
  assert.equal((await q(db)(`select 1 from early_reply_claims`)).length, 1);
  assert.equal((await q(db)(`select 1 from early_quests`)).length, 1);
});

test("a claim is per quest: the same wallet and reply can serve another reply quest later", async () => {
  const db = await freshDb();
  await recordReply(q(db), { address: A, xId: "7", replyId: REPLY });
  assert.equal(await recordReply(q(db), { address: A, xId: "7", replyId: REPLY }, "another_reply_quest"), true);
});
