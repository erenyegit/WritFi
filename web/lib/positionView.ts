/**
 * What Portfolio says about one position: where it stands, what comes back and
 * in which asset, and how far BTC is from its target. Amounts are the
 * contract's own integers (USDC 1e6, BTC and prices 1e8), so a figure on screen
 * is the figure that settles.
 *
 * No imports on purpose: the tests run this file directly.
 */

const OPEN = 1;
const SETTLED = 2;

/** The part of an on-chain position this file reads (OnchainPosition in abi.ts). */
export interface PositionTerms {
  isPut: boolean;
  strike: bigint;
  qty: bigint;
  expiry: bigint;
  collateral: bigint;
  premium: bigint;
  settlementPrice: bigint;
  assigned: boolean;
  state: number;
}

export interface Payment {
  token: "USDC" | "BTC";
  amount: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** What the trade at the target is worth in USDC, rounded up as the contract does. */
export const tradeUsdc = (p: Pick<PositionTerms, "strike" | "qty">) => ceilDiv(p.strike * p.qty, 10n ** 10n);

/** What the writer locked. */
export const locked = (p: PositionTerms): Payment => ({ token: p.isPut ? "USDC" : "BTC", amount: p.collateral });

/** What reaches the writer's wallet at settlement. The premium, paid at opening, is not in it. */
export const paid = (p: PositionTerms, trades: boolean): Payment =>
  !trades ? locked(p) : p.isPut ? { token: "BTC", amount: p.qty } : { token: "USDC", amount: tradeUsdc(p) };

/**
 * Where a position stands: "running" until its fixing, "fixed" for the moment
 * the price needs to publish, "due" once anyone can settle it, then "settled".
 */
export type Stage = "running" | "fixed" | "due" | "settled";

export function stageOf(p: PositionTerms, now: number, settleAfterSec: number): Stage {
  if (p.state !== OPEN) return "settled";
  const expiry = Number(p.expiry);
  return now < expiry ? "running" : now < expiry + settleAfterSec ? "fixed" : "due";
}

/** Whether the trade would happen at this price (USD). Exactly at the target it does not. */
export const wouldTrade = (p: Pick<PositionTerms, "isPut" | "strike">, spot: number) => {
  const strike = Number(p.strike) / 1e8;
  return p.isPut ? spot < strike : spot > strike;
};

/** A price first seen this long ago (seconds) is not "today's" any more: two refreshes in a row have failed. */
const PRICE_GOOD_FOR = 90;

/** Whether a price first seen at `seen` can still speak for now. */
export const priceIsOld = (seen: number, now: number) => now - seen > PRICE_GOOD_FOR;

/** Where the target lies from today's price: percent, signed, and a place on a line with that price at 50. */
export function targetPlace(strike: bigint, spot: number) {
  const pct = (Number(strike) / 1e8 / spot - 1) * 100;
  const reach = pct === 0 ? 0 : Math.min(45, Math.max(5, Math.abs(pct) * 3.4));
  return { pct, at: 50 + Math.sign(pct) * reach };
}

/**
 * The price per BTC with the premium counted in, USD 1e8, to a cent and cut
 * against the writer: a buy price never reads lower than it is, a sale price
 * never higher. Unlike the ticket's (earnScenario.ts), the strike may have cents.
 */
export function effectiveTarget(p: Pick<PositionTerms, "isPut" | "strike" | "qty" | "premium">): bigint | null {
  if (p.qty <= 0n) return null;
  const cent = 1_000_000n;
  const all = p.strike * p.qty + (p.isPut ? -1n : 1n) * p.premium * 10n ** 10n;
  return (p.isPut ? ceilDiv(all, p.qty * cent) : all / (p.qty * cent)) * cent;
}

/**
 * The position with BTC at `price` (USD 1e8) at expiry, next to holding what it
 * locked: what it ends with and what holding would have, both in USDC at that
 * price, and the difference with the premium counted once.
 */
export function versusHeld(p: Pick<PositionTerms, "isPut" | "strike" | "qty" | "collateral" | "premium">, price: bigint) {
  const trades = p.isPut ? price < p.strike : price > p.strike;
  const coins = (price * p.qty) / 10n ** 10n;
  /** Whether it ends as BTC, whose worth is then a matter of the price. */
  const inBtc = trades === p.isPut;
  const ends = inBtc ? coins : p.isPut ? p.collateral : tradeUsdc(p);
  const held = p.isPut ? p.collateral : coins;
  return { trades, inBtc, ends, held, difference: ends + p.premium - held };
}

/** How a settled position ended: the verb of its trade, or that there was none. */
export const outcomeVerb = (p: Pick<PositionTerms, "isPut" | "assigned">) => (!p.assigned ? null : p.isPut ? "Bought" : "Sold");

/** What the amount in the wallet is: the trade's proceeds, or the collateral itself. */
export const paidTitle = (p: Pick<PositionTerms, "assigned">) => (p.assigned ? "Received at settlement" : "Collateral returned");

/** Where BTC finished against the target. */
export const finished = (p: Pick<PositionTerms, "strike" | "settlementPrice">) =>
  p.settlementPrice < p.strike ? "below" : p.settlementPrice > p.strike ? "above" : "exactly at";

type Row<P> = { id: bigint; pos: P };

/** Open positions: the ones waiting to settle first, then the nearest expiry; newest first within one. */
export function openOrder<P extends PositionTerms>(rows: readonly Row<P>[]): Row<P>[] {
  return rows
    .filter((r) => r.pos.state === OPEN)
    .sort((a, b) => Number(a.pos.expiry - b.pos.expiry) || (a.id < b.id ? 1 : -1));
}

/** Settled positions: the latest expiry first, newest first within one. */
export function historyOrder<P extends PositionTerms>(rows: readonly Row<P>[]): Row<P>[] {
  return rows
    .filter((r) => r.pos.state === SETTLED)
    .sort((a, b) => Number(b.pos.expiry - a.pos.expiry) || (a.id < b.id ? 1 : -1));
}

export type SideFilter = "all" | "put" | "call";
export type SortBy = "date" | "date-last" | "near" | "amount" | "premium";

/** What a list shows and in which order. */
export interface Choice {
  side: SideFilter;
  /** One expiry day (daysOf), or null for all of them. */
  day: number | null;
  by: SortBy;
}

export const EVERYTHING: Choice = { side: "all", day: null, by: "date" };
/** Fewer rows than this and there is nothing to filter: no choices are shown, and none apply. */
const FILTER_FROM = 4;
export const canFilter = (rows: readonly unknown[]) => rows.length >= FILTER_FROM;

/** The start of the UTC day a position expires on: short ones can end at several times of one day. */
const dayOf = (p: PositionTerms) => Number(p.expiry) - (Number(p.expiry) % 86_400);

/** The expiry days among these rows, in their order. */
export const daysOf = (rows: readonly Row<PositionTerms>[]) => [...new Set(rows.map((r) => dayOf(r.pos)))];

/**
 * The part of a choice the page still shows a control for. Rows settle and leave
 * a list while it is open, and a choice nobody can see must not go on hiding or
 * ordering what is left.
 */
export function inForce(rows: readonly Row<PositionTerms>[], pick: Choice): Choice {
  if (!canFilter(rows)) return EVERYTHING;
  const days = daysOf(rows);
  return {
    side: pick.side,
    day: days.length > 1 && pick.day !== null && days.includes(pick.day) ? pick.day : null,
    by: days.length === 1 && pick.by === "date-last" ? "date" : pick.by,
  };
}

/** The rows of one side, of one expiry day, or both. A day none of them has filters nothing: its positions moved on. */
export function narrow<P extends PositionTerms>(rows: readonly Row<P>[], side: SideFilter, day: number | null): Row<P>[] {
  const only = day !== null && daysOf(rows).includes(day) ? day : null;
  return rows.filter((r) => (side === "all" || r.pos.isPut === (side === "put")) && (only === null || dayOf(r.pos) === only));
}

/** In another order. Rows that tie, and all of them by "date", stay in the order they came in. */
export function sortRows<P extends PositionTerms>(rows: readonly Row<P>[], by: SortBy, spot?: number): Row<P>[] {
  const last = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);
  const away = (p: PositionTerms) => (spot ? Math.abs(Number(p.strike) / 1e8 - spot) : 0);
  const order: Record<SortBy, (a: P, b: P) => number> = {
    date: () => 0,
    "date-last": (a, b) => last(a.expiry, b.expiry),
    near: (a, b) => away(a) - away(b),
    amount: (a, b) => last(a.qty, b.qty),
    premium: (a, b) => last(a.premium, b.premium),
  };
  return [...rows].sort((a, b) => order[by](a.pos, b.pos));
}

/** What the open positions lock and paid, and what every position ever paid. */
export function totals(rows: readonly Row<PositionTerms>[]) {
  const t = { usdc: 0n, btc: 0n, openPremium: 0n, premium: 0n };
  for (const { pos } of rows) {
    t.premium += pos.premium;
    if (pos.state !== OPEN) continue;
    t.openPremium += pos.premium;
    if (pos.isPut) t.usdc += pos.collateral;
    else t.btc += pos.collateral;
  }
  return t;
}

/** 1e8 units as a plain decimal, every digit of it: 4990050000000 -> "49900.5". */
function plain8(v: bigint): string {
  const frac = (v % 10n ** 8n).toString().padStart(8, "0").replace(/0+$/, "");
  return `${v / 10n ** 8n}${frac ? `.${frac}` : ""}`;
}

/** The target a link asks for. Only a reused one may lie between two dollars, which no listed target does. */
export function askedStrike(text: string | null, reuse: boolean): number | null {
  const strike = Number(text);
  return strike > 0 && (Number.isSafeInteger(strike) || (reuse && Number.isFinite(strike))) ? strike : null;
}

/**
 * An Earn link with the same side, target and amount; the date is left to the
 * page, which takes the next listed one. `reuse` has it ask for a new target
 * when this one is no longer listed, instead of taking another by itself. Earn
 * lists whole dollars and a short test position's target can lie between two:
 * it goes out as it was, so it is never taken for its neighbour.
 */
export function sameTermsHref(p: Pick<PositionTerms, "isPut" | "strike" | "qty">): string {
  return `/earn?side=${p.isPut ? "put" : "call"}&strike=${plain8(p.strike)}&qty=${plain8(p.qty)}&reuse=1`;
}

/** The page's address: the wallet looked up, the open tab and the receipt on screen. */
export interface PortfolioPlace {
  addr: string | null;
  history: boolean;
  receipt: bigint | null;
}

export function readPlace(q: { get(name: string): string | null }): PortfolioPlace {
  const receipt = q.get("receipt");
  return {
    addr: q.get("addr"),
    history: q.get("tab") === "history",
    receipt: receipt !== null && /^\d{1,15}$/.test(receipt) ? BigInt(receipt) : null,
  };
}

export function placeHref(p: PortfolioPlace): string {
  const q = new URLSearchParams();
  if (p.addr) q.set("addr", p.addr);
  if (p.history) q.set("tab", "history");
  if (p.receipt !== null) q.set("receipt", String(p.receipt));
  const s = q.toString();
  return s ? `/positions?${s}` : "/positions";
}
