// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { quoteRetryable } from "../lib/quoteRetry.ts";

/** The shape of lib/api.ts ApiError. */
const refusal = (status, code = null) => Object.assign(new Error("refused"), { status, code });

test("asks again by itself after failures that pass", () => {
  assert.equal(quoteRetryable(new TypeError("Failed to fetch")), true);
  assert.equal(quoteRetryable(refusal(429)), true);
  assert.equal(quoteRetryable(refusal(503, "limits_unavailable")), true);
  assert.equal(quoteRetryable(refusal(409, "capacity")), true);
  assert.equal(quoteRetryable(refusal(409, "market_full")), true);
});

test("does not repeat a refusal only the writer can change", () => {
  assert.equal(quoteRetryable(refusal(422)), false);
  assert.equal(quoteRetryable(refusal(401, "signin")), false);
  assert.equal(quoteRetryable(refusal(409, "wallet_limit")), false);
  // The wallet cap has its own timer (Ticket.tsx questionRoom).
  assert.equal(quoteRetryable(refusal(409, "wallet_cap")), false);
  assert.equal(quoteRetryable(new Error("The maker quote does not match this selection.")), false);
  assert.equal(quoteRetryable(null), false);
});
