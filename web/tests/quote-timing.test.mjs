// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { fmtAge, fmtPremium, fmtUsdcExact, fmtUsdcPair } from "../lib/format.ts";
import { aheadOf, localDeadline, needsFreshQuote, withLocalFreesAt } from "../lib/quoteTiming.ts";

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
  assert.deepEqual(fmtUsdcPair(10_348_000n, 10_341_000n), ["10.348", "10.341"]);
  const [a, b] = fmtUsdcPair(5_408n, 5_408n);
  assert.equal(a, b);
});

test("a premium that was paid is shown in full, without needless zeros", () => {
  assert.equal(fmtUsdcExact(43_279n), "0.043279");
  assert.equal(fmtUsdcExact(43_200n), "0.0432");
  assert.equal(fmtUsdcExact(5_000_000n), "5.00");
  assert.equal(fmtUsdcExact(1_234_567_891n), "1,234.567891");
});

test("a premium under 0.10 USDC keeps up to four decimals, a larger one two", () => {
  assert.equal(fmtPremium(5_408n), "0.0054");
  assert.equal(fmtPremium(30_000n), "0.03");
  assert.equal(fmtPremium(10_340_000n), "10.34");
});

test("a premium never reads higher than what is paid", () => {
  assert.equal(fmtPremium(1_239_999n), "1.23");
  assert.equal(fmtPremium(99_990n), "0.0999");
  assert.equal(fmtPremium(12n), "0.000012");
  for (const [a, b] of [[10_348_900n, 10_341_900n], [1_999_999n, 1_999_998n]]) {
    fmtUsdcPair(a, b).forEach((text, i) => assert.ok(Number(text) * 1e6 <= Number([a, b][i]) + 1e-6, text));
  }
});

test("a device clock that is off neither shortens nor stretches a quote's life", () => {
  // The server signs at 1000 for 20 seconds; the device reads 17 s ahead, then 60 s behind.
  for (const skew of [0, 17, -60]) {
    const arrived = 1000 + skew;
    const until = localDeadline(1020, 1000, arrived);
    assert.equal(until - arrived, 20, `skew ${skew}`);
    // After 17 seconds of reading it is time for a fresh one, on every device.
    assert.equal(needsFreshQuote(until - (arrived + 17), until - arrived), true, `skew ${skew}`);
    assert.equal(needsFreshQuote(until - (arrived + 2), until - arrived), false, `skew ${skew}`);
  }
});

test("a wallet room frees up on this device's clock, and a room without a time stays as it is", () => {
  assert.deepEqual(withLocalFreesAt({ roomUsdc: 5, freesAt: 1030 }, 17), { roomUsdc: 5, freesAt: 1047 });
  assert.deepEqual(withLocalFreesAt({ roomUsdc: 5 }, 17), { roomUsdc: 5 });
});

test("without the server's clock the deadline is taken as it is", () => {
  assert.equal(localDeadline(1020, undefined, 1005), 1020);
  assert.equal(localDeadline(1020, NaN, 1005), 1020);
});

test("a price read this second, or a moment ahead of this clock, is just now", () => {
  assert.equal(fmtAge(100, 100), "just now");
  assert.equal(fmtAge(130, 100), "just now");
  assert.equal(fmtAge(97, 100), "just now");
  assert.equal(fmtAge(100, 280), "3m ago");
});

test("a refusal or a room read without a quote before it still gives the clocks' difference", () => {
  assert.equal(aheadOf(1000, 1017, 0), 17);
  assert.equal(aheadOf(1000, 940, 0), -60);
  // An answer that does not say keeps the last known difference.
  assert.equal(aheadOf(undefined, 1017, 5), 5);
  assert.equal(aheadOf(NaN, 1017, 5), 5);
});
