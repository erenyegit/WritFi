// node --test trader/lib/format.test.ts   (from the repository root)
import assert from "node:assert/strict";
import { test } from "node:test";

import { fmtSeconds, fmtStamp, fmtTime } from "./format.ts";

test("times name their day and that they are UTC", () => {
  const t = 1_796_975_935;
  assert.equal(fmtStamp(t), "Dec 11, 07:58:55 UTC");
  assert.equal(fmtSeconds(t), "07:58:55 UTC");
  assert.equal(fmtTime(t), "07:58 UTC");
});
