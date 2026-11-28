// How each test wallet behaves: which side it writes, how many positions it
// keeps open, how far out it goes and how long it rests after a settlement.
// The profile follows the wallet's place in the keystore, so a restart keeps
// every wallet's behaviour.

/**
 * side: put, call, alternate (switches each time) or random.
 * slots: positions it keeps open at once, never more than the server's limit.
 * tenor: fastest (the earliest expiry the contract and the quote service allow)
 *   or varied (any listed short expiry within the hour).
 * rest: seconds, a random wait in this range after a settlement before the
 *   next position; the sprinters write again as soon as theirs settles.
 * friday: share of positions written on the next 08:00 UTC fixing instead.
 */
export const PROFILES = [
  { name: "put-sprint", side: "put", slots: 2, tenor: "fastest", rest: [0, 20] },
  { name: "call-sprint", side: "call", slots: 1, tenor: "fastest", rest: [0, 20] },
  { name: "switch-sprint", side: "alternate", slots: 1, tenor: "fastest", rest: [0, 20] },
  { name: "put-steady", side: "put", slots: 1, tenor: "varied", rest: [120, 600] },
  { name: "call-pair", side: "call", slots: 2, tenor: "varied", rest: [60, 300] },
  { name: "mixed-relaxed", side: "random", slots: 1, tenor: "varied", rest: [600, 2400], friday: 0.15 },
];

export const profileFor = (index) => PROFILES[index % PROFILES.length];

const between = ([lo, hi]) => lo + Math.random() * (hi - lo);
export const restAfterSettle = (profile) => Math.round(between(profile.rest));

/** put or call for the next position, given the wallet's last side. */
export function pickSide(profile, lastSide) {
  if (profile.side === "put" || profile.side === "call") return profile.side;
  if (profile.side === "alternate") return lastSide === "put" ? "call" : "put";
  return Math.random() < 0.5 ? "put" : "call";
}

/** The quote service's headroom over the contract's minimum tenor (web/lib/desk/quote.ts). */
const QUOTE_HEADROOM_S = 120;
/** Our own margin on top: the quote, the transaction and a slow block. */
const MARGIN_S = 60;
/** A short expiry is within the hour (web/lib/desk/testMode.ts), on a whole minute. */
const SHORT_MAX_LEAD_S = 3600;

/**
 * A short expiry: on a whole minute, at least the contract's minTenor plus the
 * quote service's headroom away, at most an hour. Expiries are put on a common
 * grid (`align` seconds) so the keeper settles many positions in one
 * transaction; `align` 60 drops the grid.
 */
export function pickShortExpiry(profile, { now, minTenor, align }) {
  const earliest = now + Number(minTenor) + QUOTE_HEADROOM_S + MARGIN_S;
  const latest = now + SHORT_MAX_LEAD_S - MARGIN_S;
  const up = (t, step) => Math.ceil(t / step) * step;
  const slots = [];
  for (let t = up(earliest, align); t <= latest; t += align) slots.push(t);
  if (!slots.length) {
    const t = up(earliest, 60);
    return t <= latest ? t : null;
  }
  if (profile.tenor === "fastest") return slots[0];
  return slots[Math.floor(Math.random() * slots.length)];
}

/** The first listed fixing far enough out for the contract and the quote service. */
export function pickFriday(expiries, { now, minTenor }) {
  return expiries.find((t) => t >= now + Number(minTenor) + QUOTE_HEADROOM_S + MARGIN_S) ?? null;
}

/** How far from spot a short strike may sit (web/lib/desk/testMode.ts TEST_STRIKE_BAND). */
const SHORT_BAND = 0.02;

/**
 * An out-of-the-money strike. Short expiries stay inside the band around spot,
 * with room for spot to move before the quote is priced, in whole tens of
 * dollars. How far out depends on the time left: an option an hour out is worth
 * something 1.75% away, one twenty minutes out only within about 1%, or its
 * premium rounds to zero. `closer` (after such a refusal) stays within 0.5%.
 * Fixings take a listed strike near spot.
 */
export function pickStrike(side, spot, { short, ladder, leadSec = SHORT_MAX_LEAD_S, closer = false }) {
  if (short) {
    const lo = 0.002;
    const hi = closer ? 0.005 : Math.min(SHORT_BAND - 0.0025, 0.006 + (0.012 * leadSec) / SHORT_MAX_LEAD_S);
    const d = lo + Math.random() * (hi - lo);
    return side === "put" ? Math.floor((spot * (1 - d)) / 10) * 10 : Math.ceil((spot * (1 + d)) / 10) * 10;
  }
  const otm = (ladder ?? []).filter((k) => (side === "put" ? k < spot * 0.995 : k > spot * 1.005));
  const near = side === "put" ? otm.slice(-3) : otm.slice(0, 3);
  return near.length ? near[Math.floor(Math.random() * near.length)] : null;
}

/** Sizes the beta allows, in whole 0.0001 BTC lots, at or above the contract's minimum notional. */
export function pickQty(strikeUsd, { maxQtyBtc, minNotionalUsdc }) {
  const lots = [];
  for (let q = 1; q * 0.0001 <= maxQtyBtc + 1e-12; q++) lots.push(Math.round(q) / 1e4);
  const fits = lots.filter((q) => q * strikeUsd >= minNotionalUsdc * 1.001);
  return fits.length ? fits[Math.floor(Math.random() * fits.length)] : null;
}
