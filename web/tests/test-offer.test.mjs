// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { faucetWait } from "../lib/faucetWait.ts";
import { strikePassed, testStrike } from "../lib/testOffer.ts";

test("a fresh offer is out of the money on both sides", () => {
  for (const spot of [87_400, 87_450.5, 87_499.99]) {
    assert.equal(strikePassed("put", testStrike("put", "out", spot), spot), false, `put at ${spot}`);
    assert.equal(strikePassed("call", testStrike("call", "out", spot), spot), false, `call at ${spot}`);
  }
});

test("once spot reaches the strike the offer has passed, as the desk refuses it", () => {
  const put = testStrike("put", "out", 87_450);
  assert.equal(put, 87_300);
  assert.equal(strikePassed("put", put, 87_300.01), false);
  assert.equal(strikePassed("put", put, 87_300), true);
  assert.equal(strikePassed("put", put, 87_250), true);
  const call = testStrike("call", "out", 87_450);
  assert.equal(call, 87_600);
  assert.equal(strikePassed("call", call, 87_599.99), false);
  assert.equal(strikePassed("call", call, 87_600), true);
});

test("the faucet wait counts down from the moment it was read", () => {
  assert.equal(faucetWait(600, 1_000_000, 1_000), 600);
  assert.equal(faucetWait(600, 1_000_000, 1_250), 350);
  assert.equal(faucetWait(600, 1_000_000, 1_700), 0);
  assert.equal(faucetWait(0, 1_000_000, 900), 0);
});
