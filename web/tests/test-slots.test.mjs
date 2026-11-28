// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { onSlot, PUBLIC_TEST_SLOT_SEC, slotExpiryAt } from "../lib/desk/testSlots.ts";

const at = (iso) => Date.parse(iso) / 1000;
const LEAD = 25 * 60;
const MAX_LEAD = 3600;

test("the public's short tests fix on the quarter hours", () => {
  assert.equal(PUBLIC_TEST_SLOT_SEC, 900);
  assert.equal(slotExpiryAt(at("2026-11-28T10:00:00Z"), LEAD, MAX_LEAD), at("2026-11-28T10:30:00Z"));
  assert.equal(slotExpiryAt(at("2026-11-28T10:05:00Z"), LEAD, MAX_LEAD), at("2026-11-28T10:30:00Z"));
  // One second later the 10:30 slot is under the lead away: the next one.
  assert.equal(slotExpiryAt(at("2026-11-28T10:05:01Z"), LEAD, MAX_LEAD), at("2026-11-28T10:45:00Z"));
});

test("every second of an hour is offered a slot at least the lead away and within the hour", () => {
  const start = at("2026-11-28T10:00:00Z");
  const offered = new Set();
  for (let now = start; now < start + 3600; now++) {
    const t = slotExpiryAt(now, LEAD, MAX_LEAD);
    assert.ok(onSlot(t), `${t} is on a slot`);
    assert.ok(t - now >= LEAD && t - now <= MAX_LEAD, `${t - now}s ahead`);
    offered.add(t);
  }
  // An hour of offers (10:00:00 to 10:59:59) falls on five fixings, 10:30 to 11:30, not sixty.
  assert.equal(offered.size, 5);
});

test("a lead too long for the hour is shortened, so the slot stays within it", () => {
  const now = at("2026-11-28T10:00:01Z");
  const t = slotExpiryAt(now, 55 * 60, MAX_LEAD);
  assert.ok(onSlot(t));
  assert.ok(t - now <= MAX_LEAD);
});

test("only the quarter hours are slots: any other minute is not", () => {
  assert.equal(onSlot(at("2026-11-28T10:30:00Z")), true);
  assert.equal(onSlot(at("2026-11-28T10:31:00Z")), false);
  assert.equal(onSlot(at("2026-11-28T10:30:30Z")), false);
  assert.equal(onSlot(1.5), false);
});
