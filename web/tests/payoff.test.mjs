import assert from "node:assert/strict";
import test from "node:test";

import { earnAmounts } from "../lib/earnSelection.ts";
import { versusHolding } from "../lib/earnScenario.ts";
import { payoffAt, payoffPlot } from "../lib/payoff.ts";

const BOX = { left: 11, right: 611, top: 31, bottom: 150 };
const put = { isPut: true, strike: 48_500, btc: 0.01, premium: 7.24 };
const call = { isPut: false, strike: 52_000, btc: 0.01, premium: 5.1 };

test("the drawn result is the one the page writes, to the cent", () => {
  for (const t of [put, call]) {
    const a = earnAmounts(t.strike, String(t.btc));
    const exact = { isPut: t.isPut, strike: t.strike, sats: a.sats, notional: a.notional, premium: BigInt(Math.round(t.premium * 1e6)) };
    for (let p = 40_000; p <= 62_000; p += 137) {
      assert.ok(Math.abs(payoffAt(t, p) - Number(versusHolding(exact, p)) / 1e6) < 0.005, `${t.isPut} ${p}`);
    }
  }
});

test("prices run left to right and the lines stay inside the box", () => {
  const range = { low: 41_000, high: 54_000 };
  const p = payoffPlot(put, range, BOX);
  assert.equal(p.x(41_000), 11);
  assert.equal(p.x(54_000), 611);
  assert.deepEqual([p.falling.x, p.falling.y], [11, 150]);
  assert.deepEqual([p.flat.x, p.flat.y], [611, 31]);
  assert.ok(p.even < p.target && p.zero > 31 && p.zero < 150);
  const c = payoffPlot(call, { low: 48_000, high: 62_000 }, BOX);
  assert.deepEqual([c.falling.x, c.falling.y], [611, 150]);
  assert.ok(c.even > c.target);
});

test("a range with no loss in it still leaves room under the zero line", () => {
  const p = payoffPlot(put, { low: 48_400, high: 54_000 }, BOX);
  assert.ok(p.zero < BOX.bottom);
  assert.ok(p.falling.y <= BOX.bottom);
});
