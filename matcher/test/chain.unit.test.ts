/**
 * Reads refused by the public RPC for load are retried a few times; any other
 * error is thrown at once (a revert or a bad argument does not get better).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { isRetryableRead, withReadRetry } from "../src/chain.ts";

test("R34 a rate-limited read is retried; other errors are not", async () => {
  const limited = Object.assign(new Error("RPC Request failed."), { shortMessage: "RPC Request failed.", cause: { code: -32016, details: "over rate limit" } });
  assert.equal(isRetryableRead(limited), true);
  assert.equal(isRetryableRead(Object.assign(new Error("x"), { details: "over rate limit" })), true);
  assert.equal(isRetryableRead(Object.assign(new Error("execution reverted"), { shortMessage: "execution reverted", code: 3 })), false);

  let n = 0;
  assert.equal(await withReadRetry(async () => (++n < 3 ? Promise.reject(limited) : "ok")), "ok");
  assert.equal(n, 3);

  let m = 0;
  const revert = Object.assign(new Error("execution reverted"), { shortMessage: "execution reverted" });
  await assert.rejects(withReadRetry(async () => (++m, Promise.reject(revert))), /execution reverted/);
  assert.equal(m, 1, "not retried");

  let k = 0;
  await assert.rejects(withReadRetry(async () => (++k, Promise.reject(limited)), 2));
  assert.equal(k, 2, "gives up after the given tries");
});
