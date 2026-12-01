/**
 * Which series the terminal shows: the nearest live expiry on load and after a
 * cut-off, and in it the series nearest the BTC index. Plain functions of the
 * instrument list and the tickers, so the first view needs no wallet.
 */

type Series = { instrument_name: string; option_type: "call" | "put"; strike: number; expiry: number; cutoff: number; state: string };
type Quote = { index_price: number | null; best_bid_price: number | null; best_ask_price: number | null };

/** Still trading: open and before its cut-off (60 s before expiry). */
export const isLive = (s: { state: string; cutoff: number }, now: number) => s.state === "open" && s.cutoff > now;

/** The expiries that have a live series, nearest first. */
export const liveExpiries = (list: Series[], now: number) =>
  [...new Set(list.filter((s) => isLive(s, now)).map((s) => s.expiry))].sort((a, b) => a - b);

/** The first live expiry at or after `from`, else the nearest one. `live` is sorted and not empty. */
export const nextExpiry = (live: number[], from: number) => live.find((e) => e >= from) ?? live[0];

/**
 * The series to open at expiry `e`: of the live ones quoted on both sides (a
 * bid and an ask), the one whose strike is closest to the BTC index.
 * Tie-breaks: between two strikes equally far from the index the lower
 * strike; at one strike the call before the put. Distance comes first, so a
 * two-sided put at the closest strike beats a call further out.
 *
 * With nothing two-sided yet, the closest strike stands in (`twoSided: false`)
 * so the book still shows. null until a ticker of that expiry has arrived;
 * without an index (feed down) the middle strike stands in for it.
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
  const twoSided = ranked.find((s) => quotes[s.instrument_name]!.best_bid_price != null && quotes[s.instrument_name]!.best_ask_price != null);
  return twoSided ? { name: twoSided.instrument_name, twoSided: true } : { name: ranked[0].instrument_name, twoSided: false };
}
