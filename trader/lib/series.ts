/**
 * Which series the terminal shows: the nearest live expiry on load and after a
 * cut-off, and in it the series nearest the BTC index. Plain functions of the
 * instrument list and the tickers, so the first view needs no wallet.
 */

import { MATCH_STOP_BEFORE_CUTOFF } from "../../matcher/shared/orders.ts";

type Series = { instrument_name: string; option_type: "call" | "put"; strike: number; expiry: number; cutoff: number; state: string };
type Quote = { index_price: number | null; best_bid_price: number | null; best_ask_price: number | null };

/**
 * The moment the matcher stops taking and matching orders: a few seconds before
 * the contract's own cut-off (60 s before expiry), so a last fill still lands in time.
 */
export const tradeStop = (s: { cutoff: number }) => s.cutoff - MATCH_STOP_BEFORE_CUTOFF;

/** Still trading: open and before the trading stop. */
export const isLive = (s: { state: string; cutoff: number }, now: number) => s.state === "open" && now < tradeStop(s);

/** The live series a shared link names (`?instrument=BTC-…`), else null: unknown, finalized or past its trading stop. */
export const linkedSeries = <S extends { instrument_name: string; state: string; cutoff: number }>(list: S[], name: string | null, now: number) =>
  (name ? list.find((s) => s.instrument_name === name && isLive(s, now)) : undefined) ?? null;

/** The expiries that have a live series, nearest first. */
export const liveExpiries = (list: Series[], now: number) =>
  [...new Set(list.filter((s) => isLive(s, now)).map((s) => s.expiry))].sort((a, b) => a - b);

/** The first live expiry at or after `from`, else the nearest one. `live` is sorted and not empty. */
export const nextExpiry = (live: number[], from: number) => live.find((e) => e >= from) ?? live[0];

/** How many strikes the chain shows around the BTC index unless "All strikes" is on. */
export const NEAR_STRIKES = 7;

/**
 * The strikes of one expiry the chain shows by default: the `n` closest to
 * the BTC index (between two equally far, the lower), plus every strike in
 * `keep` that the expiry has. `keep` holds what the user acts on (the selected
 * contract, open orders, positions), so a price move never hides it. Without
 * an index every strike is shown.
 */
export function nearStrikes(strikes: number[], index: number | null, keep: Iterable<number> = [], n = NEAR_STRIKES): Set<number> {
  const all = [...new Set(strikes)];
  if (index == null) return new Set(all);
  const near = [...all].sort((a, b) => Math.abs(a - index) - Math.abs(b - index) || a - b).slice(0, n);
  const has = new Set(all);
  return new Set([...near, ...[...keep].filter((k) => has.has(k))]);
}

/**
 * The series to open at expiry `e`: of the live ones quoted on both sides (a
 * bid and an ask) among the strikes near the BTC index (see nearStrikes), the
 * one whose strike is closest to the index. Tie-breaks: between two strikes
 * equally far from the index the lower strike; at one strike the call before
 * the put. Distance comes first, so a two-sided put at the closest strike
 * beats a call further out. A two-sided series far from the index (a strike
 * listed before a big move) is never the first pick.
 *
 * With nothing two-sided near the index yet, the closest strike stands in
 * (`twoSided: false`) so the book still shows. null until a ticker of that
 * expiry has arrived; without an index (feed down) the middle strike stands
 * in for it.
 */
export function pickSeries(
  list: Series[],
  quotes: Record<string, Quote | undefined>,
  e: number,
  now: number,
): { name: string; twoSided: boolean } | null {
  const at = list.filter((s) => s.expiry === e && isLive(s, now) && quotes[s.instrument_name]);
  if (!at.length) return null;
  const strikes = at.map((s) => s.strike).sort((a, b) => a - b);
  const index = at.map((s) => quotes[s.instrument_name]!.index_price).find((x) => x != null) ?? strikes[Math.floor(strikes.length / 2)];
  const putLast = (s: Series) => (s.option_type === "call" ? 0 : 1);
  const ranked = [...at].sort((a, b) => Math.abs(a.strike - index) - Math.abs(b.strike - index) || a.strike - b.strike || putLast(a) - putLast(b));
  // The window counts every live strike of the expiry, quoted yet or not, so
  // a far strike whose ticker came first cannot slip into it.
  const near = nearStrikes(list.filter((s) => s.expiry === e && isLive(s, now)).map((s) => s.strike), index);
  const twoSided = ranked.find((s) => near.has(s.strike) && quotes[s.instrument_name]!.best_bid_price != null && quotes[s.instrument_name]!.best_ask_price != null);
  return twoSided ? { name: twoSided.instrument_name, twoSided: true } : { name: ranked[0].instrument_name, twoSided: false };
}
