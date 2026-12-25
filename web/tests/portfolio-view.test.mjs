// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { idsToRead, missingText, PORTFOLIO_TEXT, portfolioView, positionsKey, rowsFrom } from "../lib/portfolioView.ts";

const view = (over) => portfolioView({ ids: undefined, idsFailed: false, rows: null, rowsFailed: false, ...over });

test("an empty wallet reads as empty, not as still reading", () => {
  // The bug seen live: one key for "not read yet" and "no positions".
  assert.notEqual(positionsKey(undefined), positionsKey([]));
  assert.deepEqual(view({ ids: [], rows: [] }), { kind: "empty" });
});

test("before any read it is reading; a failed ids read says so", () => {
  assert.deepEqual(view({}), { kind: "reading" });
  assert.deepEqual(view({ idsFailed: true }), { kind: "ids_failed" });
});

test("ids read but details failed: says so instead of reading forever", () => {
  assert.deepEqual(view({ ids: [7n], rows: null }), { kind: "reading" });
  assert.deepEqual(view({ ids: [7n], rows: null, rowsFailed: true }), { kind: "details_failed" });
  assert.match(PORTFOLIO_TEXT.details_failed, /could not read their details/);
});

test("a failed refresh keeps the last good read and marks it", () => {
  assert.deepEqual(view({ ids: [7n], rows: [{}] }), { kind: "list", stale: false });
  assert.deepEqual(view({ ids: [7n], rows: [{}], rowsFailed: true }), { kind: "list", stale: true });
  assert.deepEqual(view({ ids: [7n], rows: [{}], idsFailed: true }), { kind: "list", stale: true });
});

test("a new position changes the key, so its details are read", () => {
  assert.notEqual(positionsKey([7n]), positionsKey([7n, 8n]));
  assert.equal(positionsKey([7n, 8n]), "7,8");
});

const OPEN = 1;
const SETTLED = 2;

test("settled positions are read once, open ones every time", () => {
  const known = new Map([[1n, { state: SETTLED }], [2n, { state: OPEN }]]);
  assert.deepEqual(idsToRead([1n, 2n, 3n], known), [2n, 3n]);
  // The same ids arrive as new bigints on every read.
  assert.deepEqual(idsToRead([BigInt("1")], known), []);
});

test("a position whose read failed keeps its previous row; one never read is counted", () => {
  const known = new Map([[1n, "one"], [3n, "three"]]);
  assert.deepEqual(rowsFrom([1n, 2n, 3n], known), {
    rows: [{ id: 3n, pos: "three" }, { id: 1n, pos: "one" }],
    missing: 1,
  });
  assert.equal(rowsFrom([1n, 3n], known).missing, 0);
  assert.match(missingText(28), /could not read 28 of these positions/);
});
