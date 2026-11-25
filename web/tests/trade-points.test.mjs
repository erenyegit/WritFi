// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { EXTRA_POSITION_WP, extraTradeDelta, extraTradePoints } from "../lib/early/tradePoints.ts";

const FIRST = 200; // the "Write your first option" step (quests.ts)
const total = (counted) => (counted > 0 ? FIRST : 0) + extraTradePoints(counted);

test("the first position is the step's 200 WP; every one after it adds 50", () => {
  assert.equal(EXTRA_POSITION_WP, 50);
  assert.deepEqual([0, 1, 2, 3, 5].map(total), [0, 200, 250, 300, 400]);
});

test("a wallet that already took 200 for #7 gets exactly +50 for its next position", () => {
  // #7 counted on the first visit after the change: nothing extra, the 200 stays.
  assert.equal(extraTradeDelta(0, 1), 0);
  // The next opening.
  assert.equal(extraTradeDelta(1, 1), 50);
});

test("counting again adds nothing, and positions found together add 50 each after the first", () => {
  assert.equal(extraTradeDelta(2, 0), 0);
  assert.equal(extraTradeDelta(0, 3), 100);
  // However the same three positions arrive, the total is the same.
  assert.equal(extraTradeDelta(0, 1) + extraTradeDelta(1, 1) + extraTradeDelta(2, 1), extraTradeDelta(0, 3));
});
