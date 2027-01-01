/**
 * What the Settlement Center says about one Earn expiry, from what the chain
 * says about it. An expiry counts as completed only when every position that
 * was opened for it has been settled on the chain; anything missing or not
 * adding up is "incomplete", never "completed". An expiry that has not been
 * read is not one without positions: only a total of 0, read past the expiry,
 * says there were none.
 */

import { DAY, isGridExpiry, lastExpiry, WEEK } from "./expiry";

/** The first Friday after Earn's contract went on the chain (lib/deployments.ts). */
const FIRST_EXPIRY = Date.UTC(2026, 8, 25, 8) / 1000;

/**
 * One expiry as GET /api/settlements gives it. A null is something that has not
 * been read, not a zero; a Friday that was read and had no positions is sent
 * with a total of 0, never left out.
 */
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
  /** How many were settled by then, at moments positions did settle: [unix seconds, count]. */
  steps?: [number, number][];
}

export interface SettlementBook {
  /** Everything up to this moment has been read. */
  asOf: number;
  records: ExpiryRecord[];
  /** Made-up figures, for looking at the design. The page says so. */
  sample?: boolean;
}

export type SettlementStage = "waiting" | "settling" | "completed" | "incomplete" | "unread" | "none";

/** What a record says, in a book read up to `asOf`. */
export function settlementStage(r: ExpiryRecord, asOf: number): SettlementStage {
  if (r.price === null && r.total === null && r.settled === null) return "unread";
  if (r.total === null || r.settled === null || r.settled > r.total) return "incomplete";
  // A settlement has a time, at or after the expiry and within what was read.
  if ((r.settled > 0) !== (r.lastSettledAt !== null)) return "incomplete";
  if (r.lastSettledAt !== null && (r.lastSettledAt < r.expiry || r.lastSettledAt > asOf)) return "incomplete";
  if (r.total === 0) return asOf >= r.expiry ? "none" : "unread";
  if (r.price === null) return r.settled === 0 ? "waiting" : "incomplete";
  return r.settled < r.total ? "settling" : "completed";
}

/** What the book has on one expiry; with nothing known when it is not in there. */
export const recordOf = (book: SettlementBook, expiry: number): ExpiryRecord =>
  book.records.find((r) => r.expiry === expiry) ?? {
    expiry,
    price: null,
    total: null,
    settled: null,
    lastSettledAt: null,
    firstTx: null,
    lastTx: null,
  };

/**
 * Every Friday expiry from the first one in the book to the latest that has
 * passed, latest first. One the book has nothing on is listed as unread rather
 * than skipped. The short test expiries are left out.
 */
export function pastExpiries(book: SettlementBook, now: number): ExpiryRecord[] {
  const latest = lastExpiry(now);
  const first = Math.min(latest, ...book.records.map((r) => r.expiry).filter(isGridExpiry));
  const list: ExpiryRecord[] = [];
  for (let expiry = latest; expiry >= first; expiry -= WEEK) list.push(recordOf(book, expiry));
  return list;
}

/** "58%": how far a settlement is, never rounded up to more than is done. */
export function settledShare(settled: number, total: number): string {
  const percent = Math.floor((100 * settled) / total);
  return settled > 0 && percent === 0 ? "<1%" : `${percent}%`;
}

/**
 * The steps a chart may draw: only while they lead, without going back, to the
 * very count and time the record states. Otherwise null, and there is no chart.
 */
export function stepsOf(r: ExpiryRecord): [number, number][] | null {
  const steps = r.steps ?? [];
  const last = steps[steps.length - 1];
  if (!last || last[0] !== r.lastSettledAt || last[1] !== r.settled) return null;
  const rises = steps.every(([at, n], i) => (i ? at > steps[i - 1][0] && n > steps[i - 1][1] : at >= r.expiry && n > 0));
  return rises ? steps : null;
}

const TICKS = [30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 14_400, 28_800, 86_400];
/** Seconds between a chart's time marks, for about four of them. */
export const tickEvery = (seconds: number) => TICKS.find((t) => seconds / t < 5.5) ?? Math.ceil(seconds / 5 / DAY) * DAY;

/** "22m 55s", "1h 04m 09s". */
export function took(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return h ? `${h}h ${two(m)}m ${two(s)}s` : m ? `${m}m ${two(s)}s` : `${s}s`;
}

/** The day in an expiry's own address: "2026-12-25". */
export const dayOf = (expiry: number) => new Date(expiry * 1000).toISOString().slice(0, 10);

export const settlementPath = (expiry: number) => `/settlements/${dayOf(expiry)}`;

/** The Friday expiry a day in an address stands for, or null when Earn had none that day. */
export function expiryOfDay(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
  const expiry = midnight + DAY / 3;
  return isGridExpiry(expiry) && expiry >= FIRST_EXPIRY && dayOf(expiry) === day ? expiry : null;
}
