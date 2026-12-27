import assert from "node:assert/strict";
import { test } from "node:test";

import {
  adversePrice,
  budgetText,
  budgetToSize,
  chartX,
  effectivePrice,
  leastPremium,
  lotsToSize,
  normalizeAmount,
  openingScenario,
  parseBudget,
  parseScenario,
  scenarioRange,
  tradesAt,
  versusHolding,
} from "../lib/earnScenario.ts";
import { earnAmounts } from "../lib/earnSelection.ts";

const terms = (isPut, strike, size, premium) => {
  const a = earnAmounts(strike, size);
  return { isPut, strike, sats: a.sats, notional: a.notional, premium };
};

test("a put bought through costs the drop below the target, less the premium", () => {
  const t = terms(true, 47_500, "0.01", 5_090_000n);
  assert.equal(versusHolding(t, 45_000), 5_090_000n - 25_000_000n); // the design's own example: -19.91
  assert.equal(versusHolding(t, 47_500), 5_090_000n); // exactly at the target the cash comes back
  assert.equal(versusHolding(t, 47_499), 5_090_000n - 10_000n);
  assert.equal(versusHolding(t, 60_000), 5_090_000n);
});

test("a call sold through costs the rise above the target, less the premium", () => {
  const t = terms(false, 52_000, "0.01", 5_000_000n);
  assert.equal(versusHolding(t, 57_000), 5_000_000n - 50_000_000n);
  assert.equal(versusHolding(t, 52_000), 5_000_000n);
  assert.equal(versusHolding(t, 40_000), 5_000_000n);
});

test("the trade happens strictly past the target, as in the contract", () => {
  assert.equal(tradesAt({ isPut: true, strike: 50_000 }, 50_000), false);
  assert.equal(tradesAt({ isPut: true, strike: 50_000 }, 49_999), true);
  assert.equal(tradesAt({ isPut: false, strike: 50_000 }, 50_000), false);
  assert.equal(tradesAt({ isPut: false, strike: 50_000 }, 50_001), true);
});

test("the comparison equals the wallet's value at expiry, both ways, for real-looking quotes", () => {
  for (const isPut of [true, false]) {
    for (const [strike, size, premium] of [[48_000, "0.0123", 5_645_701n], [51_500, "0.0001", 68_081n], [43_000, "0.05", 2_541_377n]]) {
      const t = terms(isPut, strike, size, premium);
      for (const price of [30_000, 42_999, 43_000, 48_001, 51_500, 70_123]) {
        const btc = (BigInt(price) * t.sats) / 100n; // the position's BTC at the final price, USDC 1e6
        const traded = isPut ? price < strike : price > strike;
        const held = isPut ? t.notional : btc;
        const after = isPut ? (traded ? btc : t.notional) : traded ? t.notional : btc;
        assert.equal(versusHolding(t, price), after + premium - held);
      }
    }
  }
});

test("the effective price is where the comparison breaks even, cut against the writer", () => {
  const put = terms(true, 48_000, "0.0123", 5_645_701n);
  const buy = effectivePrice(put, 2);
  assert.ok(buy >= 48_000 - 5.645701 / 0.0123 && buy - (48_000 - 5.645701 / 0.0123) < 0.01);
  assert.ok(versusHolding(put, Math.ceil(buy)) >= 0n);
  assert.ok(versusHolding(put, Math.floor(buy) - 1) < 0n);
  const call = terms(false, 52_500, "0.0123", 5_468_001n);
  const sale = effectivePrice(call, 2);
  assert.ok(sale <= 52_500 + 5.468001 / 0.0123 && 52_500 + 5.468001 / 0.0123 - sale < 0.01);
  assert.ok(versusHolding(call, Math.floor(sale)) >= 0n);
  assert.ok(versusHolding(call, Math.ceil(sale) + 1) < 0n);
  assert.equal(effectivePrice(terms(true, 47_500, "0.01", 5_090_000n), 0), 46_991);
  assert.equal(effectivePrice({ ...put, sats: 0n }, 2), null);
});

test("the example of a bad outcome is always a loss and always inside the simulator", () => {
  for (const spot of [18_450, 49_735.12, 50_112.53, 97_300, 134_000]) {
    const at = (r) => Math.round((spot * r) / 500) * 500;
    const strikes = [0.86, 0.9, 0.94, 0.98, 1.02, 1.06, 1.1, 1.15].map(at);
    const range = scenarioRange(spot, strikes);
    for (const strike of strikes) {
      for (const isPut of [true, false]) {
        for (const rate of [0.0001, 0.02, 0.06]) {
          const n = earnAmounts(strike, "0.01").notional;
          const t = terms(isPut, strike, "0.01", BigInt(Math.floor(Number(n) * rate)));
          const p = adversePrice(t, spot);
          assert.ok(versusHolding(t, p) < 0n, `${spot} ${strike} ${isPut} ${rate} -> ${p}`);
          assert.ok(p >= range.low && p <= range.high, `${p} outside ${range.low}-${range.high}`);
        }
      }
    }
  }
});

test("at the design's market the examples and the range are the design's own", () => {
  const range = scenarioRange(49_735.12, [48_500, 47_500, 46_000, 45_000, 44_000, 43_000, 50_500, 52_000, 53_000, 54_000, 55_500, 57_000]);
  assert.deepEqual([range.low, range.high, range.step], [35_000, 65_000, 5_000]);
  assert.equal(openingScenario(true, 49_735.12), 45_000);
  assert.equal(openingScenario(false, 49_735.12), 57_000);
  assert.equal(adversePrice(terms(true, 47_500, "0.01", 5_090_000n), 49_735.12), 45_000);
});

test("a scenario price is read with separators and refused outside the range", () => {
  const r = { low: 35_000, high: 65_000 };
  for (const s of ["45000", "45,000", "45.000", "45 000"]) assert.equal(parseScenario(s, r), 45_000);
  for (const s of ["", "34999", "65001", "45000.5", "4,5000", "abc", "-45000", "1e5"]) assert.equal(parseScenario(s, r), null);
});

test("amounts are read the same whichever decimal mark the keyboard has", () => {
  assert.equal(normalizeAmount("0,01", "BTC"), "0.01");
  assert.equal(normalizeAmount(" 0.01 ", "BTC"), "0.01");
  assert.equal(normalizeAmount("1,000", "USDC"), "1000");
  assert.equal(normalizeAmount("1.000,50", "USDC"), "1000.50");
  assert.equal(normalizeAmount("1 000,5", "USDC"), "1000.5");
  assert.equal(parseBudget("1,000.25"), 1_000_250_000n);
  assert.equal(parseBudget("250"), 250_000_000n);
  assert.equal(parseBudget("0,5"), 500_000n);
  for (const s of ["", ".", "abc", "-5", "1.234", "1.000", "1,2,3", "999999999999999"]) assert.equal(parseBudget(s), null);
});

test("a budget never locks more than itself, and the next lot would", () => {
  for (const strike of [43_000, 47_500, 48_250, 51_500, 57_000]) {
    for (const cents of [499, 500, 10_000, 12_345, 25_000, 100_000, 199_999]) {
      const budget = BigInt(cents) * 10_000n;
      const size = budgetToSize(budget, strike);
      if (!size) { assert.ok(earnAmounts(strike, "0.0001").notional > budget); continue; }
      const lots = BigInt(Math.round(Number(size) * 1e4));
      assert.ok(earnAmounts(strike, size).notional <= budget);
      assert.ok(earnAmounts(strike, lotsToSize(lots + 1n)).notional > budget);
      // Max writes a budget from a size: it must buy that same size back.
      assert.equal(budgetToSize(parseBudget(budgetText(earnAmounts(strike, size).notional)), strike), size);
    }
  }
  assert.equal(budgetToSize(1_000_000n, 48_000), "");
});

test("the least premium a review accepts is exactly 0.5% under it, and never a unit less", () => {
  assert.equal(leastPremium(4_430_000n), 4_407_850n);
  assert.equal(leastPremium(1_000_001n), 995_001n); // 995,000.995 rounds up
  for (let premium = 1n; premium < 3_000_000n; premium = (premium * 7n) / 5n + 1n) {
    const least = leastPremium(premium);
    assert.ok(least <= premium);
    assert.ok(least * 1000n >= premium * 995n, `${premium}: not more than 0.5% less`);
    assert.ok((least - 1n) * 1000n < premium * 995n, `${premium}: one unit less is refused`);
  }
});

test("a price's place on the chart: the ends at its margins, the middle in the middle", () => {
  const range = { low: 35_000, high: 65_000 };
  assert.equal(chartX(35_000, range, 416), 8);
  assert.equal(chartX(65_000, range, 416), 408);
  assert.equal(chartX(50_000, range, 416), 208);
});
