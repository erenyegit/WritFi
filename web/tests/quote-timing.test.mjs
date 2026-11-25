// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { fmtPremium, fmtUsdcPair } from "../lib/format.ts";
import { needsFreshQuote } from "../lib/quoteTiming.ts";

test("a 60-second quote goes to the wallet as it is only with most of its life left", () => {
  // Review took 5 seconds: 55 left, the wallet has time.
  assert.equal(needsFreshQuote(55, 60), false);
  // Review took 16 seconds: 44 left, under the 45 asked, so a fresh quote first.
  assert.equal(needsFreshQuote(44, 60), true);
});

test("a 20-second quote keeps three quarters of its life for the wallet", () => {
  assert.equal(needsFreshQuote(16, 20), false);
  assert.equal(needsFreshQuote(14, 20), true);
});

test("the live failures would have re-quoted: 21 and 23 seconds from quote to block", () => {
  // Both landed after a 20-second quote; at signing they had too little left.
  assert.equal(needsFreshQuote(20 - 8, 20), true);
  // With the short ticket's 60 seconds, the same wait leaves room to spare.
  assert.equal(needsFreshQuote(60 - 8, 60), false);
});

test("never asks for less than three seconds or more than forty-five", () => {
  assert.equal(needsFreshQuote(2, 2), true);
  assert.equal(needsFreshQuote(4, 2), false);
  assert.equal(needsFreshQuote(46, 600), false);
  assert.equal(needsFreshQuote(44, 600), true);
});

test("a small change in a small premium is visible", () => {
  // What the drift warning showed as "0.01 to 0.01 USDC" on the live test.
  assert.deepEqual(fmtUsdcPair(13_526n, 5_408n), ["0.0135", "0.0054"]);
  assert.deepEqual(fmtUsdcPair(10_340_000n, 10_330_000n), ["10.34", "10.33"]);
  // Two decimals would not tell these apart; the pair adds as many as it needs.
  assert.deepEqual(fmtUsdcPair(10_341_000n, 10_338_000n), ["10.341", "10.338"]);
  const [a, b] = fmtUsdcPair(5_408n, 5_408n);
  assert.equal(a, b);
});

test("a premium under 0.10 USDC keeps up to four decimals, a larger one two", () => {
  assert.equal(fmtPremium(5_408n), "0.0054");
  assert.equal(fmtPremium(30_000n), "0.03");
  assert.equal(fmtPremium(10_340_000n), "10.34");
});
