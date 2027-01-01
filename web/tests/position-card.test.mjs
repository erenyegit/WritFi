// node --test web/tests
//
// An open position's card: Settle now and its gas note are for the wallet whose
// position it is, and not for whoever looks that wallet up.
import assert from "node:assert/strict";
import { test } from "node:test";

import { h, mount } from "./early-harness.mjs";

const { PositionCard } = await import("../components/portfolio/PositionCard.tsx");
const { SETTLE_AFTER_SEC } = await import("../lib/expiry.ts");

const T = 1_799_395_200; // Fri 8 Jan 2027, 08:00 UTC
const pos = { isPut: true, strike: 4_750_000_000_000n, qty: 1_000_000n, expiry: BigInt(T), collateral: 475_000_000n, premium: 8_250_000n, settlementPrice: 0n, assigned: false, state: 1 };
const card = (own, now) => {
  const ui = mount(h(PositionCard, { row: { id: 7n, pos }, now, own, onSettled() {} }));
  return { text: ui.text(), buttons: ui.find("button").length };
};

test("due: the owner is offered Settle now, a visitor only reads that it settles by itself", () => {
  const due = T + SETTLE_AFTER_SEC;
  const mine = card(true, due);
  assert.match(mine.text, /Settling · It settles by itself\. Settling it now costs a little gas\.Settle nowDetails/);
  const theirs = card(false, due);
  assert.match(theirs.text, /Settling · It settles by itself\.Details/);
  assert.doesNotMatch(theirs.text, /Settle now|gas/);
  assert.deepEqual([mine.buttons, theirs.buttons], [2, 1]);
});

test("before that, both see the same", () => {
  for (const now of [T - 3600, T, T + SETTLE_AFTER_SEC - 1]) {
    assert.deepEqual(card(true, now), card(false, now));
    assert.doesNotMatch(card(true, now).text, /Settle now|gas/);
  }
});
