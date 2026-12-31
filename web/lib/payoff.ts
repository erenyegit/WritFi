/**
 * The shape of a position's result against the BTC price at expiry, next to
 * holding what it locks, laid out in a box: the page's charts and the saved
 * picture draw the same one. Figures people read come from earnScenario.ts;
 * these only place lines.
 *
 * No imports on purpose: the tests run this file directly.
 */

export interface PayoffTerms {
  isPut: boolean;
  /** USD per BTC. */
  strike: number;
  btc: number;
  /** USDC. */
  premium: number;
}

/** USDC better or worse than holding, with BTC at `price`. */
export const payoffAt = (t: PayoffTerms, price: number) =>
  t.premium - Math.max(0, t.isPut ? t.strike - price : price - t.strike) * t.btc;

export function payoffPlot(
  t: PayoffTerms,
  range: { low: number; high: number },
  box: { left: number; right: number; top: number; bottom: number },
) {
  const x = (price: number) => box.left + ((price - range.low) * (box.right - box.left)) / (range.high - range.low);
  const deepest = Math.max(0, t.isPut ? t.strike - range.low : range.high - t.strike) * t.btc;
  // Room under the zero line even when the range holds next to no loss.
  const fall = Math.max(deepest, t.premium + t.strike * 0.01 * t.btc);
  const y = (value: number) => box.top + ((t.premium - value) * (box.bottom - box.top)) / fall;
  /** The two ends: where the result falls, and where it stays flat at the premium. */
  const falling = t.isPut ? range.low : range.high;
  const flat = t.isPut ? range.high : range.low;
  return {
    x,
    y,
    zero: y(0),
    /** Where the premium has just covered the difference. */
    even: x(t.strike + ((t.isPut ? -1 : 1) * t.premium) / t.btc),
    target: x(t.strike),
    falling: { x: x(falling), y: y(payoffAt(t, falling)) },
    flat: { x: x(flat), y: y(t.premium) },
  };
}
