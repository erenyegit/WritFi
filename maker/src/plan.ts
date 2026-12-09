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
 * Only the maker's own orders are touched: an order is the maker's when its
 * own journal (journal.ts, kept next to the session key) recorded that nonce
 * with the same client order id before sending it, or when the operator
 * listed the nonce in MAKER_ADOPT_NONCES (orders placed before the journal
 * existed). Size, price or signer type never make an order the maker's. Any
 * other order on the account is left alone and counts against the budget.
 * The maker never quotes a price that would trade with one of those orders.
 * Orders of the P1 series are left to maker.ts.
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
/**
 * Rejections a move of the mark can cure, because the price was the problem.
 * Others (insufficient_balance, rate_limited, session_invalid, …) do not
 * depend on the mark, so a move does not shorten their wait.
 */
export const PRICE_REASONS: ReadonlySet<string> = new Set(["price_band", "bad_price", "mark_unavailable"]);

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

/** Decides whether an open order is the maker's, from its durable records (see journal.ts). */
export type Owns = (o: OpenOrder) => boolean;

/**
 * Open orders the ladder may hold: the account limit less a margin, the
 * orders that are not the maker's, and the P1 quotes (2 per P1 series, or as
 * many as are open).
 */
export function ladderBudget(open: OpenOrder[], p1: Set<string>, maxOrders: number, margin: number, owns: Owns): number {
  const p1Open = open.filter((o) => p1.has(o.instrument_name)).length;
  const others = open.filter((o) => !p1.has(o.instrument_name) && !owns(o)).length;
  return Math.max(0, maxOrders - margin - others - Math.max(p1Open, 2 * p1.size));
}

/**
 * The ladder level of one of the maker's orders, from its tag. Null for a P1
 * order or an adopted order from before the tags: on a ladder series those
 * are cancelled and replaced by tagged ones.
 */
export function levelOf(o: OpenOrder): Level | null {
  const tag = o.client_order_id;
  if (tag?.startsWith("mk.L1.")) return 1;
  if (tag?.startsWith("mk.L2.")) return 2;
  return null;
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
  /** The mark when it last failed: for a price reason, a move of DRIFT or more clears the entry. */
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
    // Once parked, a slot stays parked: each later failure waits parkMs again,
    // rather than starting a new 15 s, 30 s, … series.
    const attempts = prev ? prev.attempts + 1 : 1;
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
    if (PRICE_REASONS.has(e.reason) && Math.abs(mark - e.mark) >= DRIFT * Math.max(e.mark, 1)) {
      this.entries.delete(key);
      return null;
    }
    return now < e.nextAt ? e : null;
  }

  /**
   * Forget slots whose series is no longer quoted (gone, past cutoff, P1). A
   * slot that only dropped out of the budget this round keeps its entry, so
   * its count and wait are still there when it comes back.
   */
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
  /** The ladder series in the near window, by instrument name. */
  near: string[];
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
  owns: Owns;
}

export function plan(input: PlanInput): Plan {
  const { instruments, tickers, open, p1, retry, now, owns } = input;
  const ladder = instruments.filter((i) => !p1.has(i.instrument_name));
  const index = [...tickers.values()].find((t) => t.index_price != null)?.index_price ?? null;

  const ranks = new Map<number, Map<number, number>>();
  for (const e of new Set(ladder.map((i) => i.expiry))) {
    ranks.set(e, nearRanks(ladder.filter((i) => i.expiry === e).map((i) => i.strike), index));
  }

  // Orders on the account that are not the maker's: a quote of the maker's
  // must not trade with them (that would fill someone's order from the same
  // account), so a side that would cross one is left empty.
  const guard = new Map<string, { bid?: OpenOrder; ask?: OpenOrder }>();
  for (const o of open) {
    if (owns(o) || o.amount_lots - o.filled_lots - o.pending_lots <= 0) continue;
    const g = guard.get(o.instrument_name) ?? {};
    if (o.direction === "buy" && (!g.bid || o.limit_price > g.bid.limit_price)) g.bid = o;
    if (o.direction === "sell" && (!g.ask || o.limit_price < g.ask.limit_price)) g.ask = o;
    guard.set(o.instrument_name, g);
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
    const g = guard.get(inst.instrument_name) ?? {};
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
        else if (g.ask && bid >= g.ask.limit_price) blocked.set(bk, `bid ${bid} would trade with order ${g.ask.nonce} (sell @ ${g.ask.limit_price}) on the same account`);
        else slots.push({ ...base, key: bk, side: "bid", price: bid });
        if (ask < t.band.floor) blocked.set(ak, `ask ${ask} below the band floor ${t.band.floor}`);
        else if (g.bid && ask <= g.bid.limit_price) blocked.set(ak, `ask ${ask} would trade with order ${g.bid.nonce} (buy @ ${g.bid.limit_price}) on the same account`);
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
    if (p1.has(o.instrument_name) || !owns(o)) continue;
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
  const known = new Set<string>();
  for (const inst of ladder) for (const l of LEVELS) for (const side of ["bid", "ask"] as const) known.add(slotKey(inst.instrument_name, side, l.level));
  retry.keepOnly(known);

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
  const near = ladder.filter((i) => ranks.get(i.expiry)?.has(i.strike)).map((i) => i.instrument_name);
  return { cancels, places, gaps, budget: input.budget, used, near };
}

export interface StatusInput {
  open: OpenOrder[];
  owns: Owns;
  p1: Set<string>;
  /** Near series of this round's plan. */
  near: string[];
  /** Expiry (unix s) of every live instrument, by name: for the per-expiry count. */
  expiryOf: Map<string, number>;
  /** This round's gaps (plan.gaps). */
  gaps: string[];
  budget: number;
  maxOrders: number;
}

/**
 * One status report from the open orders read at the start of a round, so
 * it shows what the previous rounds left on the book: how many orders the
 * account holds and whose they are, how many near series the maker quotes on
 * both sides (any level), and why the others are not.
 */
export function statusReport(x: StatusInput): string[] {
  const mine = x.open.filter((o) => x.owns(o));
  const p1Open = x.open.filter((o) => x.p1.has(o.instrument_name)).length;
  const others = x.open.filter((o) => !x.owns(o) && !x.p1.has(o.instrument_name)).length;
  const ladderMine = mine.filter((o) => !x.p1.has(o.instrument_name)).length;
  const sides = (name: string) => {
    const os = mine.filter((o) => o.instrument_name === name);
    return { bid: os.some((o) => o.direction === "buy"), ask: os.some((o) => o.direction === "sell") };
  };
  const byExpiry = new Map<number, { two: number; all: number }>();
  const notTwo: string[] = [];
  for (const name of x.near) {
    const e = x.expiryOf.get(name) ?? 0;
    const c = byExpiry.get(e) ?? { two: 0, all: 0 };
    c.all++;
    const sd = sides(name);
    if (sd.bid && sd.ask) c.two++;
    else notTwo.push(`${name} ${sd.bid ? "bid only" : sd.ask ? "ask only" : "no quotes"}`);
    byExpiry.set(e, c);
  }
  const two = [...byExpiry.values()].reduce((a, c) => a + c.two, 0);
  const perExpiry = [...byExpiry.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([e, c]) => `${new Date(e * 1000).toISOString().slice(0, 10)} ${c.two}/${c.all}`)
    .join(", ");
  const why = (name: string) => x.gaps.find((g) => g.startsWith(`${name} `))?.replace(/^\S+ \(near\) /, "");
  const lines = [
    `status: ${x.open.length} of ${x.maxOrders} open orders on the account: ${ladderMine} ladder (budget ${x.budget}), ${p1Open} P1, ${others} left alone`,
    `status: near series quoted on both sides: ${two} of ${x.near.length}${perExpiry ? ` (${perExpiry})` : ""}`,
  ];
  for (const n of notTwo) lines.push(`status:   ${n}${why(n.split(" ")[0]) ? `: ${why(n.split(" ")[0])}` : ": quoted this round, not on the book yet"}`);
  const far = x.gaps.filter((g) => g.includes(" (far) ")).length;
  if (far) lines.push(`status: ${far} far series not fully quoted (see the quote gap lines)`);
  return lines;
}

/**
 * A gap line without the numbers that move with the mark every round (prices,
 * band floors, retry seconds). Order nonces (13 digits or more) stay, so a gap
 * blocked by a different order counts as a change.
 */
export const gapKey = (g: string): string => {
  const i = g.indexOf(" ");
  return i < 0 ? g : g.slice(0, i) + g.slice(i).replace(/(?<!\d)\d{1,12}(?:\.\d+)?(?!\d)/g, "#");
};

/**
 * Which gap lines to log this round: a series whose gap is new or has a new
 * cause, and the series whose gap closed. A gap whose prices move with the
 * mark but whose cause stays the same is logged once.
 */
export class GapLog {
  private last = new Map<string, string>();
  update(gaps: string[]): { added: string[]; closed: string[] } {
    const now = new Map<string, { key: string; line: string }>();
    for (const g of gaps) now.set(g.split(" ")[0], { key: gapKey(g), line: g });
    const added = [...now].filter(([name, v]) => this.last.get(name) !== v.key).map(([, v]) => v.line);
    const closed = [...this.last.keys()].filter((name) => !now.has(name));
    this.last = new Map([...now].map(([name, v]) => [name, v.key]));
    return { added, closed };
  }
}

/** The answer of the matcher's private/get_balance (tUSDC, decimal strings). */
export interface Collateral {
  balance: string;
  locked: string;
  reserve: string;
  free: string;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * One status line on the account's collateral as the matcher counts it, read
 * when the status lines are written. A failed or malformed read says so and
 * shows no figures, so an earlier reading is never passed off as current.
 */
export function collateralLine(read: { ok: true; value: unknown } | { ok: false; error: string }): string {
  if (!read.ok) return `status: collateral: not read this time (${read.error.slice(0, 120)}); no figures shown`;
  const v = read.value as Partial<Collateral> | null;
  const fields = ["balance", "locked", "reserve", "free"] as const;
  if (!v || fields.some((f) => typeof v[f] !== "string" || !DECIMAL.test(v[f] as string)))
    return "status: collateral: not read this time (unexpected answer from private/get_balance); no figures shown";
  return (
    `status: collateral (tUSDC, as the matcher counts it): balance ${v.balance} deposited in clearing; ` +
    `locked ${v.locked} by open short positions; reserve ${v.reserve} held for open orders and pending fills; ` +
    `free ${v.free} left for new orders`
  );
}
