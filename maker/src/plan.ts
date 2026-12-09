/**
 * Which quotes the team maker keeps on the book, as a pure function of the
 * listing, the tickers, its open orders and its retry book. maker.ts runs it
 * once a round and carries out the cancels and placements it returns.
 *
 * The matcher allows 100 open orders per account. Two expiries of 7 near
 * strikes, calls and puts, are 28 series; two levels a side would be 112
 * orders. So the budget goes, in this order, to:
 *
 *   1. level 1 (bid and ask) of the near series (the NEAR_STRIKES strikes
 *      closest to the BTC index, per expiry),
 *   2. level 2 of the near series, closest strikes first, across expiries,
 *   3. level 1, then level 2, of the other series.
 *
 * Only the maker's own orders are touched (tagged with a client order id
 * starting "mk.", or, from before the tags, a session-signed 5- or 10-lot
 * order). Any other order on the account is left alone and counts against
 * the budget. Orders of the P1 series are left to maker.ts.
 *
 * A quote the matcher rejected is retried after a growing delay, not on the
 * next 5 % mark move; after RETRY.attempts failures it is parked for
 * RETRY.parkMs. A parked or waiting slot keeps its place in the budget, so a
 * lower-priority order does not take it and get cancelled again later.
 */

export const NEAR_STRIKES = 7;
export const LEVELS = [
  { level: 1, mult: 1, lots: 5 },
  { level: 2, mult: 2, lots: 10 },
] as const;
/** Half-spread of level 1, as a share of the mark. */
export const SPREAD = 0.06;
/** An open quote is replaced once its price is this share of the mark away from the target. */
export const DRIFT = 0.05;
export const RETRY = { baseMs: 15_000, maxMs: 240_000, attempts: 5, parkMs: 15 * 60_000 } as const;

export type Side = "bid" | "ask";
export type Level = 1 | 2;

export interface Instrument {
  instrument_name: string;
  series_id: number;
  strike: number;
  expiry: number;
  option_type: string;
}
export interface Ticker {
  mark_price: number | null;
  mark_status: string;
  index_price: number | null;
  band: { floor: number; cap: number } | null;
}
export interface OpenOrder {
  instrument_name: string;
  direction: "buy" | "sell";
  amount_lots: number;
  filled_lots: number;
  pending_lots: number;
  limit_price: number;
  nonce: string;
  signed_by: string;
  client_order_id: string | null;
}

/** The client order id the maker gives its orders: "mk.L1.<nonce>", "mk.L2.<nonce>", "mk.P1.<nonce>". */
export const tagFor = (kind: "L1" | "L2" | "P1", nonce: bigint | string) => `mk.${kind}.${nonce}`;

/** Is this order one the maker placed? */
export function isMakerOrder(o: OpenOrder): boolean {
  if (o.client_order_id) return o.client_order_id.startsWith("mk.");
  return o.signed_by === "session" && (o.amount_lots === 5 || o.amount_lots === 10);
}

/**
 * Open orders the ladder may hold: the account limit less a margin, the
 * orders that are not the maker's, and the P1 quotes (2 per P1 series, or as
 * many as are open).
 */
export function ladderBudget(open: OpenOrder[], p1: Set<string>, maxOrders: number, margin: number): number {
  const p1Open = open.filter((o) => p1.has(o.instrument_name)).length;
  const others = open.filter((o) => !p1.has(o.instrument_name) && !isMakerOrder(o)).length;
  return Math.max(0, maxOrders - margin - others - Math.max(p1Open, 2 * p1.size));
}

/** The ladder level of a maker order, or null for a P1 order or one that is not on the ladder. */
export function levelOf(o: OpenOrder): Level | null {
  const tag = o.client_order_id;
  if (tag?.startsWith("mk.L1.")) return 1;
  if (tag?.startsWith("mk.L2.")) return 2;
  if (tag) return null;
  return o.amount_lots === 5 ? 1 : o.amount_lots === 10 ? 2 : null;
}

/**
 * The n strikes closest to the index (ties: the lower strike first), as a
 * rank by strike: 0 is the closest. Strikes outside the window are absent.
 * The trader's option chain uses the same window.
 */
export function nearRanks(strikes: number[], index: number | null, n = NEAR_STRIKES): Map<number, number> {
  const all = [...new Set(strikes)];
  if (index == null) return new Map();
  const sorted = all.sort((a, b) => Math.abs(a - index) - Math.abs(b - index) || a - b).slice(0, n);
  return new Map(sorted.map((s, i) => [s, i]));
}

export interface RetryEntry {
  attempts: number;
  nextAt: number;
  reason: string;
  /** The mark when it last failed: a move of DRIFT or more clears the entry. */
  mark: number;
  parked: boolean;
}

/** Rejected quotes, by slot key, and when each may be tried again. */
export class RetryBook {
  entries = new Map<string, RetryEntry>();
  private readonly r: typeof RETRY;
  constructor(r: typeof RETRY = RETRY) {
    this.r = r;
  }

  fail(key: string, reason: string, mark: number, now: number): RetryEntry {
    const prev = this.entries.get(key);
    const attempts = prev && !prev.parked ? prev.attempts + 1 : 1;
    const parked = attempts >= this.r.attempts;
    const delay = parked ? this.r.parkMs : Math.min(this.r.maxMs, this.r.baseMs * 2 ** (attempts - 1));
    const e = { attempts, nextAt: now + delay, reason, mark, parked };
    this.entries.set(key, e);
    return e;
  }

  ok(key: string) {
    this.entries.delete(key);
  }

  /** The entry that still holds this slot back, or null if it may be tried now. */
  waiting(key: string, mark: number, now: number): RetryEntry | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (Math.abs(mark - e.mark) >= DRIFT * Math.max(e.mark, 1)) {
      this.entries.delete(key);
      return null;
    }
    return now < e.nextAt ? e : null;
  }

  /** Forget slots that are no longer planned (series gone, past cutoff). */
  keepOnly(keys: Set<string>) {
    for (const k of this.entries.keys()) if (!keys.has(k)) this.entries.delete(k);
  }
}

export const slotKey = (instrument: string, side: Side, level: Level) => `${instrument}|${side}|L${level}`;

export interface Place {
  key: string;
  instrument: Instrument;
  side: Side;
  level: Level;
  lots: number;
  price: number;
  mark: number;
}

export interface Plan {
  cancels: { order: OpenOrder; why: string }[];
  places: Place[];
  /** Series quoted on one side only, or not at all, and why. */
  gaps: string[];
  budget: number;
  used: number;
}

interface Slot {
  key: string;
  inst: Instrument;
  side: Side;
  level: Level;
  lots: number;
  price: number;
  mark: number;
  group: number;
  rank: number;
}

export interface PlanInput {
  instruments: Instrument[];
  tickers: Map<string, Ticker>;
  open: OpenOrder[];
  /** Series on fixed P1 quotes: not planned here, and their orders are not touched. */
  p1: Set<string>;
  /** Open orders the account may hold for the ladder (after P1 and a margin). */
  budget: number;
  retry: RetryBook;
  now: number;
}

export function plan(input: PlanInput): Plan {
  const { instruments, tickers, open, p1, retry, now } = input;
  const ladder = instruments.filter((i) => !p1.has(i.instrument_name));
  const index = [...tickers.values()].find((t) => t.index_price != null)?.index_price ?? null;

  const ranks = new Map<number, Map<number, number>>();
  for (const e of new Set(ladder.map((i) => i.expiry))) {
    ranks.set(e, nearRanks(ladder.filter((i) => i.expiry === e).map((i) => i.strike), index));
  }

  // Every slot the maker would like to hold, with the reason a side is left
  // empty when it cannot be quoted at all.
  const slots: Slot[] = [];
  const blocked = new Map<string, string>();
  for (const inst of ladder) {
    const t = tickers.get(inst.instrument_name);
    const rank = ranks.get(inst.expiry)?.get(inst.strike);
    const near = rank != null;
    if (!t || t.mark_status !== "ok" || !t.band || t.mark_price == null) {
      for (const l of LEVELS) for (const side of ["bid", "ask"] as const) blocked.set(slotKey(inst.instrument_name, side, l.level), `mark ${t?.mark_status ?? "missing"}`);
      continue;
    }
    const m = t.mark_price;
    const half = Math.max(1, Math.round(m * SPREAD));
    for (const l of LEVELS) {
      const bid = Math.round(m - l.mult * half);
      const ask = Math.round(m + l.mult * half);
      const group = (near ? 0 : 2) + (l.level - 1);
      const base = { inst, level: l.level as Level, lots: l.lots, mark: m, group, rank: rank ?? Math.abs(inst.strike - (index ?? inst.strike)) };
      const bk = slotKey(inst.instrument_name, "bid", l.level);
      const ak = slotKey(inst.instrument_name, "ask", l.level);
      if (m < 2) blocked.set(bk, "mark below 2").set(ak, "mark below 2");
      else {
        if (bid < 1 || bid < t.band.floor) blocked.set(bk, `bid ${bid} below the band floor ${t.band.floor}`);
        else if (t.band.cap < 1 || bid > t.band.cap) blocked.set(bk, `bid ${bid} above the band cap ${t.band.cap}`);
        else slots.push({ ...base, key: bk, side: "bid", price: bid });
        if (ask < t.band.floor) blocked.set(ak, `ask ${ask} below the band floor ${t.band.floor}`);
        else slots.push({ ...base, key: ak, side: "ask", price: ask });
      }
    }
  }
  slots.sort(
    (a, b) =>
      a.group - b.group ||
      a.rank - b.rank ||
      a.inst.expiry - b.inst.expiry ||
      a.inst.strike - b.inst.strike ||
      a.inst.option_type.localeCompare(b.inst.option_type) ||
      (a.side === b.side ? 0 : a.side === "bid" ? -1 : 1),
  );

  // The maker's ladder orders by slot; anything else of the maker's on a
  // ladder series is surplus. Orders that are not the maker's are left alone.
  const mine = new Map<string, OpenOrder[]>();
  const cancels: Plan["cancels"] = [];
  const ladderNames = new Set(ladder.map((i) => i.instrument_name));
  for (const o of open) {
    if (p1.has(o.instrument_name) || !isMakerOrder(o)) continue;
    const lvl = levelOf(o);
    if (!ladderNames.has(o.instrument_name) || lvl == null) {
      if (ladderNames.has(o.instrument_name)) cancels.push({ order: o, why: "not a ladder order" });
      continue;
    }
    const k = slotKey(o.instrument_name, o.direction === "buy" ? "bid" : "ask", lvl);
    mine.set(k, [...(mine.get(k) ?? []), o]);
  }

  const places: Place[] = [];
  const planned = new Set<string>();
  const waitingWhy = new Map<string, string>();
  let used = 0;
  for (const s of slots) {
    const have = mine.get(s.key) ?? [];
    mine.delete(s.key);
    if (used >= input.budget) {
      for (const o of have) cancels.push({ order: o, why: "over the order budget" });
      blocked.set(s.key, "order budget");
      continue;
    }
    planned.add(s.key);
    const left = (o: OpenOrder) => o.amount_lots - o.filled_lots - o.pending_lots;
    const good = have.filter((o) => Math.abs(o.limit_price - s.price) < DRIFT * s.mark && left(o) * 2 >= s.lots);
    const keep = good[0];
    for (const o of have) if (o !== keep) cancels.push({ order: o, why: good.length > 1 && o !== keep && good.includes(o) ? "duplicate" : "requote" });
    used++;
    if (keep) continue;
    const w = retry.waiting(s.key, s.mark, now);
    if (w) {
      waitingWhy.set(s.key, `${w.reason}, ${w.parked ? "parked" : "retry"} in ${Math.ceil((w.nextAt - now) / 1000)}s`);
      continue;
    }
    places.push({ key: s.key, instrument: s.inst, side: s.side, level: s.level, lots: s.lots, price: s.price, mark: s.mark });
  }
  // Maker orders left over belong to slots that cannot be quoted now (mark
  // not valid, outside the band): pull them.
  for (const [k, os] of mine) for (const o of os) cancels.push({ order: o, why: blocked.get(k) ?? "no longer quoted" });
  retry.keepOnly(planned);

  // One line per series that is not quoted on both sides at level 1.
  const gaps: string[] = [];
  for (const inst of ladder) {
    const sides = (["bid", "ask"] as const).map((side) => {
      const k = slotKey(inst.instrument_name, side, 1);
      if (planned.has(k) && !waitingWhy.has(k)) return null;
      return `${side}: ${waitingWhy.get(k) ?? blocked.get(k) ?? "not planned"}`;
    });
    const missing = sides.filter(Boolean);
    if (missing.length === 0) continue;
    const near = ranks.get(inst.expiry)?.has(inst.strike) ? "near" : "far";
    gaps.push(`${inst.instrument_name} (${near}) ${missing.length === 2 ? "no quotes" : "one-sided"}: ${missing.join("; ")}`);
  }
  return { cancels, places, gaps, budget: input.budget, used };
}
