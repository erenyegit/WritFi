// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { isPointsPath, previewMisbuilt } from "../lib/previewGuard.ts";

test("a preview address with a live build is refused", () => {
  // NEXT_PUBLIC_WRIT_DEPLOYMENT missing: the build is live.
  assert.equal(previewMisbuilt("", ["earn-preview.writ.fi"]), true);
  assert.equal(previewMisbuilt("", ["https://earn-preview.writ.fi"]), true);
  assert.equal(previewMisbuilt("giwa-sepolia", ["EARN-PREVIEW.writ.fi:443"]), true);
  assert.equal(previewMisbuilt("local", [undefined, "earn-preview.writ.fi"]), true);
});

test("the preview build on its own address, and live anywhere else, pass", () => {
  assert.equal(previewMisbuilt("earn-preview", ["earn-preview.writ.fi"]), false);
  assert.equal(previewMisbuilt("", ["writ.fi"]), false);
  assert.equal(previewMisbuilt("", ["www.writ.fi", "https://writ.fi"]), false);
  assert.equal(previewMisbuilt("", [undefined, null, ""]), false);
});

test("Points paths, and only those", () => {
  for (const p of ["/beta", "/early", "/early/admin", "/api/early/board", "/r/abc"]) assert.equal(isPointsPath(p), true, p);
  for (const p of ["/", "/earn", "/positions", "/api/beta/status", "/api/close-quote", "/betax", "/rfq", "/api/rfq", "/earlyclose"])
    assert.equal(isPointsPath(p), false, p);
});
