/**
 * The money side of the Earn page: what a position is worth at a given BTC
 * price at expiry, next to simply holding what it locks, and the amount field's
 * two units. Integer arithmetic throughout, in the contract's own scales
 * (USDC 1e6, BTC 1e8), so a figure on screen is the figure that settles.
 *
 * No imports on purpose: the tests run this file directly.
 */

const LOT_SATS = 10_000n; // 0.0001 BTC
const LOTS_PER_BTC = 10_000n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** A position's terms. `notional` is what an assigned trade pays or delivers in USDC, as the contract rounds it. */
export interface Terms {
  isPut: boolean;
  /** Whole dollars per BTC. */
  strike: number;
  sats: bigint;
  notional: bigint;
  premium: bigint;
}

/** Whether the trade happens at this price. Exactly at the target it does not: the collateral comes back. */
export const tradesAt = (t: Pick<Terms, "isPut" | "strike">, price: number) =>
  t.isPut ? price < t.strike : price > t.strike;

/**
 * USDC (1e6) better or worse than holding the collateral instead, with BTC at
 * `price` (whole dollars) at expiry: the premium, less what the trade gave up.
 */
export function versusHolding(t: Terms, price: number): bigint {
  if (!tradesAt(t, price)) return t.premium;
  const btcValue = (BigInt(price) * t.sats) / 100n;
  return t.premium - (t.isPut ? t.notional - btcValue : btcValue - t.notional);
}

/**
 * The price per BTC with the premium counted in, USDC 1e6, cut against the
 * writer to `digits` decimals: a buy price never reads lower than it is, a sale
 * price never higher.
 */
export function effectivePrice(t: Terms, digits: 0 | 2): number | null {
  if (t.sats <= 0n) return null;
  const perBtc = (t.premium * 100_000_000n) / t.sats;
  const strike = BigInt(t.strike) * 1_000_000n;
  const step = digits === 0 ? 1_000_000n : 10_000n;
  const cut = t.isPut ? ceilDiv(strike - perBtc, step) : (strike + perBtc) / step;
  return Number(cut * step) / 1e6;
}

/** A premium that moves by up to this much, in basis points, while the writer signs is still the one they agreed to. */
export const PREMIUM_TOLERANCE_BPS = 50;

/**
 * The least a writer who reviewed `premium` is signed up for, USDC 1e6: a fresh
 * quote below it stops the signature and is shown first. Both the ticket's
 * check and the figure in the review come from here.
 */
export const leastPremium = (premium: bigint) => ceilDiv(premium * BigInt(10_000 - PREMIUM_TOLERANCE_BPS), 10_000n);

/* --------------------------------------------------------------- scenarios */

/** Largest of 1, 2, 5 x 10^n at or below `v`. */
function niceStep(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  return v >= 5 * p ? 5 * p : v >= 2 * p ? 2 * p : p;
}

const roundTo = (v: number, step: number) => Math.round(v / step) * step;

/** The prices the simulator spans, about 30% either side of spot, wide enough for every listed target. */
export function scenarioRange(spot: number, strikes: number[]) {
  const step = niceStep(spot / 9);
  const lowest = Math.min(spot, ...strikes);
  const highest = Math.max(spot, ...strikes);
  let low = roundTo(spot * 0.7, step);
  let high = roundTo(spot * 1.3, step);
  while (low > lowest * 0.9 && low - step > 0) low -= step;
  while (high < highest * 1.1) high += step;
  return { low, high, step };
}

/** Where the simulator opens for a side: BTC some 10% down for a buyer, 15% up for a seller. */
export function openingScenario(isPut: boolean, spot: number) {
  return roundTo(spot * (isPut ? 0.9 : 1.15), scenarioGrid(spot));
}

const scenarioGrid = (spot: number) => niceStep(spot / 90);

/**
 * The example of a bad outcome shown above the button: the opening scenario, or
 * further out when the target is, always past the point where the premium has
 * covered the difference. An example, not the worst case.
 */
export function adversePrice(t: Terms, spot: number): number {
  const grid = scenarioGrid(spot);
  const effective = effectivePrice(t, 2) ?? t.strike;
  const past = spot * 0.036;
  return t.isPut
    ? Math.max(grid, Math.min(openingScenario(true, spot), Math.floor((effective - past) / grid) * grid))
    : Math.max(openingScenario(false, spot), Math.ceil((effective + past) / grid) * grid);
}

/** Where a price falls across a chart `width` pixels wide, its own margins included. */
export const chartX = (price: number, range: { low: number; high: number }, width: number) =>
  8 + ((price - range.low) * (width - 16)) / (range.high - range.low);

/** A price typed by hand, with or without thousands separators; null when it is not one the simulator spans. */
export function parseScenario(text: string, range: { low: number; high: number }): number | null {
  let v = text.trim();
  if (/^\d{1,3}(?:[., ]\d{3})+$/.test(v)) v = v.replace(/[., ]/g, "");
  if (!/^\d{1,9}$/.test(v)) return null;
  const n = Number(v);
  return n >= range.low && n <= range.high ? n : null;
}

/* ------------------------------------------------------------------ amount */

export type Unit = "BTC" | "USDC";

/**
 * What was typed, with "." as the decimal mark: "0,01" is 0.01 in either unit.
 * A USDC budget may carry thousands separators ("1,000", "1.000,50", "1 000").
 */
export function normalizeAmount(text: string, unit: Unit): string {
  const v = text.trim();
  if (unit === "USDC") {
    if (/^\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?$/.test(v)) return v.replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
    if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d{1,2})?$/.test(v)) return v.replace(/,/g, "");
    if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,2}$/.test(v)) return v.replace(/\./g, "").replace(",", ".");
  }
  return /^\d*,\d*$/.test(v) ? v.replace(",", ".") : v;
}

/** A budget in USDC 1e6, or null when the text is not an amount of money. */
export function parseBudget(text: string): bigint | null {
  const v = normalizeAmount(text, "USDC");
  if (v.length > 14 || !/^\d*(?:\.\d{0,2})?$/.test(v) || !/\d/.test(v)) return null;
  const [whole, cents = ""] = v.split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt(cents.padEnd(2, "0")) * 10_000n;
}

/** A BTC amount as text from whole lots: "0.0102". */
export function lotsToSize(lots: bigint): string {
  const frac = (lots % LOTS_PER_BTC).toString().padStart(4, "0").replace(/0+$/, "");
  return `${lots / LOTS_PER_BTC}${frac ? `.${frac}` : ""}`;
}

/** The most BTC, in whole lots, a budget can buy at a target without locking more than the budget; "" for none. */
export function budgetToSize(budget: bigint, strike: number): string {
  if (!Number.isSafeInteger(strike) || strike <= 0) return "";
  const lots = budget / ((BigInt(strike) * LOT_SATS) / 100n);
  return lots > 0n ? lotsToSize(lots) : "";
}

/** A USDC amount (1e6) as a budget text, rounded up to a cent so it still buys the lots it came from. */
export function budgetText(usdc: bigint): string {
  const cents = ceilDiv(usdc, 10_000n);
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}
