// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { PORTFOLIO_TEXT, portfolioView, positionsKey } from "../lib/portfolioView.ts";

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
