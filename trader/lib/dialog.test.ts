// node --test trader/lib/dialog.test.ts   (from the repository root)
import assert from "node:assert/strict";
import { test } from "node:test";

import { trapFocus } from "./dialog.ts";

test("Tab goes round inside the dialog", () => {
  assert.equal(trapFocus(3, 2, false), 0);
  assert.equal(trapFocus(3, 0, true), 2);
  assert.equal(trapFocus(3, 0, false), null, "the browser moves on by itself");
  assert.equal(trapFocus(3, 2, true), null);
});

test("from the dialog itself Tab enters at the first control, Shift+Tab at the last", () => {
  assert.equal(trapFocus(3, -1, false), 0);
  assert.equal(trapFocus(3, -1, true), 2);
  assert.equal(trapFocus(1, 0, false), 0);
  assert.equal(trapFocus(0, -1, false), null);
});
