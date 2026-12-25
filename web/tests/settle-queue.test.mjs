// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { pickBatch, queueView, SETTLE_BATCH, settleNext } from "../lib/settleQueue.ts";

const EXPIRY = 1_798_185_600;
const OPEN = { state: 1, expiry: BigInt(EXPIRY) };
const SETTLED = { state: 2, expiry: BigInt(EXPIRY) };
const range = (from, n) => Array.from({ length: n }, (_, i) => BigInt(from + i));
const due = (over = {}) => ({ asOf: 1, groups: [{ expiry: EXPIRY, count: 18_255, ids: range(1, 300).map(String), ...over }] });

/** A chain where `settled` ids are settled, recording each batch sent. */
function chain(ids, settled = new Set()) {
  const sent = [];
  const gone = [];
  return {
    settled,
    sent,
    gone,
    run: (send) =>
      settleNext({
        ids,
        expiry: EXPIRY,
        read: async (list) => list.map((id) => (settled.has(id) ? SETTLED : OPEN)),
        send: async (batch) => {
          sent.push(batch);
          return send(batch, sent.length);
        },
        onGone: (list) => gone.push(...list),
      }),
  };
}

test("a batch comes from the end of the list and stays within one transaction", () => {
  const ids = range(1, 300);
  const { batch } = pickBatch(ids, ids.map(() => OPEN), EXPIRY);
  assert.equal(batch.length, SETTLE_BATCH);
  assert.equal(batch[0], 201n);
  assert.equal(batch.at(-1), 300n);
});

test("settled, unread and other-expiry positions stay out of the batch", () => {
  const other = { state: 1, expiry: BigInt(EXPIRY + 60) };
  const r = pickBatch([1n, 2n, 3n, 4n, 5n], [OPEN, SETTLED, null, other, OPEN], EXPIRY);
  assert.deepEqual(r, { batch: [1n, 5n], gone: [2n], unread: 1 });
});

test("one settled between the read and the send: reads again and sends the rest", async () => {
  const c = chain([1n, 2n, 3n]);
  const result = await c.run((batch, n) => {
    if (n === 1) {
      c.settled.add(2n); // the keeper was first
      return { ok: false, sent: false, reason: "PositionNotOpen" };
    }
    return { ok: true, sent: true };
  });
  assert.equal(result, "settled");
  assert.deepEqual(c.sent, [[1n, 2n, 3n], [1n, 3n]]);
  assert.deepEqual(new Set(c.gone), new Set([1n, 2n, 3n]));
});

test("tries once more only, and never after a transaction was sent or for another reason", async () => {
  const again = chain([1n]);
  assert.equal(await again.run(() => ({ ok: false, sent: false, reason: "PositionNotOpen" })), "failed");
  assert.equal(again.sent.length, 2);
  const mined = chain([1n]);
  assert.equal(await mined.run(() => ({ ok: false, sent: true, reason: "OutOfGas" })), "failed");
  assert.equal(mined.sent.length, 1);
  const declined = chain([1n]);
  assert.equal(await declined.run(() => ({ ok: false, sent: false })), "failed");
  assert.equal(declined.sent.length, 1);
});

test("beaten by another transaction: the wallet is not opened again, and what that one settled leaves the list", async () => {
  const c = chain([1n, 2n, 3n]);
  const result = await c.run(() => {
    c.settled.add(1n).add(2n);
    return { ok: false, sent: true, reason: "PositionNotOpen" };
  });
  assert.equal(result, "beaten");
  assert.equal(c.sent.length, 1);
  assert.deepEqual(c.gone, [1n, 2n]);
});

test("all settled already is not an error; nothing readable is", async () => {
  const c = chain([1n, 2n], new Set([1n, 2n]));
  assert.equal(await c.run(() => assert.fail("nothing to send")), "none");
  assert.deepEqual(c.gone, [1n, 2n]);
  await assert.rejects(
    settleNext({ ids: [1n], expiry: EXPIRY, read: async () => [], send: async () => assert.fail("no"), onGone: () => {} }),
    /could not read these positions/,
  );
});

test("an unknown answer never reads as nothing waiting", () => {
  assert.deepEqual(queueView(null, false, new Set()), { kind: "reading" });
  assert.deepEqual(queueView(null, true, new Set()), { kind: "unknown" });
  assert.deepEqual(queueView({ asOf: 1, groups: [] }, false, new Set()), { kind: "empty" });
  assert.deepEqual(queueView({ asOf: 1, groups: [] }, true, new Set()), { kind: "unknown" });
});

test("positions settled here leave the count, until the server's answer drops them too", () => {
  const gone = new Set(range(201, 100).map(String));
  const before = queueView(due(), false, gone);
  assert.equal(before.rows[0].waiting, 18_155);
  assert.equal(before.rows[0].ids.length, 200);
  // The next scan no longer lists them, so they are not taken off twice.
  const after = queueView(due({ count: 18_155, ids: range(1, 200).map(String) }), false, gone);
  assert.equal(after.rows[0].waiting, 18_155);
  assert.equal(queueView(due({ count: 1, ids: ["250"] }), false, gone).kind, "empty");
  assert.equal(queueView(due(), true, gone).stale, true);
});
