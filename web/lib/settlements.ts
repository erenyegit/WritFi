/**
 * What the Settlement Center says about one Earn expiry, from what the chain
 * says about it. An expiry counts as completed only when every position that
 * was opened for it has been settled on the chain; anything missing or not
 * adding up is "incomplete", never "completed".
 */

import { DAY, isGridExpiry, lastExpiry } from "./expiry";

/** One expiry as GET /api/settlements gives it. A null is something that has not been read, not a zero. */
export interface ExpiryRecord {
  /** Unix seconds. */
  expiry: number;
  /** The BTC price its positions settle at, USD 1e8. Null until it is fixed, or if two positions settled at different ones. */
  price: string | null;
  /** Positions opened for this expiry (OptionWritten). */
  total: number | null;
  /** Those of them settled on the chain (OptionSettled). */
  settled: number | null;
  /** When the latest of them settled, by its block. */
  lastSettledAt: number | null;
  /** The transactions of the first and the latest settlement. */
  firstTx: string | null;
  lastTx: string | null;
}

export interface SettlementBook {
  /** Everything up to this moment has been read. */
  asOf: number;
  records: ExpiryRecord[];
  /** Made-up figures, for looking at the design. The page says so. */
  sample?: boolean;
}

export type SettlementStage = "waiting" | "settling" | "completed" | "incomplete";

export function settlementStage(r: ExpiryRecord): SettlementStage {
  if (!r.total || r.settled === null || r.settled > r.total) return "incomplete";
  if (r.price === null) return r.settled === 0 ? "waiting" : "incomplete";
  if (r.settled < r.total) return "settling";
  return r.lastSettledAt !== null && r.lastSettledAt >= r.expiry ? "completed" : "incomplete";
}

/**
 * The Friday expiries that have passed, latest first. The short test expiries
 * are left out, and so is a Friday nobody had a position for. The latest Friday
 * is listed even before it has been read: with nothing known about it.
 */
export function pastExpiries(book: SettlementBook, now: number): ExpiryRecord[] {
  const list = book.records.filter((r) => isGridExpiry(r.expiry) && r.expiry <= now && r.total !== 0);
  const latest = lastExpiry(now);
  if (book.asOf < latest && !list.some((r) => r.expiry === latest)) {
    list.push({ expiry: latest, price: null, total: null, settled: null, lastSettledAt: null, firstTx: null, lastTx: null });
  }
  return list.sort((a, b) => b.expiry - a.expiry);
}

/** The day in an expiry's own address: "2026-12-25". */
export const dayOf = (expiry: number) => new Date(expiry * 1000).toISOString().slice(0, 10);

export const settlementPath = (expiry: number) => `/settlements/${dayOf(expiry)}`;

/** The Friday expiry a day in an address stands for, or null when there is none that day. */
export function expiryOfDay(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
  const expiry = midnight + DAY / 3;
  return isGridExpiry(expiry) && dayOf(expiry) === day ? expiry : null;
}
