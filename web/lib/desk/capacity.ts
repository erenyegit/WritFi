/**
 * How much the desk can still quote, side by side, for /api/health and the
 * operations alert. It answers the question the floors raise: the site can be
 * up, priced and settling, and still refuse every new position because the
 * maker's free book is at its floor.
 *
 * It applies the rules a held quote meets (quote.ts priceQuote, then
 * admission.ts admit), to the cells the board lists:
 *   - size in whole lots, notional at least the contract's minimum and at most
 *     its maximum, and inside the market's open-interest cap (which, like the
 *     floors, can close a side);
 *   - the premium as priceQuote computes it, capped by the maker's premium cap;
 *     a premium that rounds to zero, or reaches the notional, is not quoted;
 *   - what the maker's free book gives up (quote.ts makerNeed): a put's size
 *     in BTC and its premium in USDC; a covered call's notional plus its
 *     premium in USDC;
 *   - which must leave the free balances, less every quote still held, at or
 *     above the floors (admission.ts); a call must also leave the put reserve,
 *     so the call side's USDC room is the room less the reserve.
 * New positions are refused outright while the market is paused or the maker
 * inactive.
 *
 * The smallest position at a cell is the fewest whole lots that pass those
 * size and premium rules. A side is "open" when it fits the room at every
 * quotable listed cell, "partial" at some, "closed" at none, and "unknown"
 * when the book or the prices could not be read: never counted as open, and
 * never as empty either. A cell no size can be quoted at, whatever the room,
 * is left out of the count (`unquotable`): funding would not open it.
 *
 * Short test expiries are not counted: their sizes are capped well below a
 * Friday position's, so a side open on the Friday cells is open for them too.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** One listed cell: its strike and the desk's bid for it. */
export interface Cell {
  /** Strike, USD 1e8. */
  strike: bigint;
  /** pricing.ts priceOption(...).bidPerBtc: USD per 1 BTC of size, before the maker's cap. */
  bidPerBtc: number;
}

export interface CapacityInput {
  usdcFree: bigint;
  btcFree: bigint;
  floorUsdc: bigint;
  floorBtc: bigint;
  /** USDC above the floor kept for put premiums: calls must leave it (admission.ts putReserveUsdc). */
  putReserveUsdc?: bigint;
  /** What quotes held in this process may still take (admission.ts heldNeed). */
  heldUsdc: bigint;
  heldBtc: bigint;
  /** The contract's position bounds and open interest, USDC 1e6. */
  minNotional: bigint;
  maxNotional: bigint;
  maxTotalNotional: bigint;
  totalOpenNotional: bigint;
  /** Whole lots, sats. */
  lot: bigint;
  /** The maker's on-chain premium cap, USDC 1e6 per BTC; 0 means none. */
  maxPremiumPerBtc: bigint;
  /** Why nothing is quoted at all (market paused, maker inactive), or null. */
  halted: string | null;
  puts: Cell[];
  calls: Cell[];
}

export type SideState = "open" | "partial" | "closed" | "unknown";

export interface Side {
  state: SideState;
  /** Quotable listed cells whose smallest position fits, of all quotable ones. */
  cellsOpen: number;
  cells: number;
  /** Listed cells no size can be quoted at, whatever the room. */
  unquotable: number;
  /** The largest size every quotable listed cell can take right now, BTC 1e8, whole lots. */
  maxQtyEveryCell: bigint;
  /** The smallest position at the cell where it needs the most: what that takes. */
  smallest: { qty: bigint; btc: bigint; usdc: bigint } | null;
}

export interface Capacity {
  state: "known" | "unknown";
  /** Free minus floor minus held; negative means the held quotes already reach below the floor. */
  roomUsdc: bigint;
  /** What a call may use: roomUsdc less the put reserve; negative when the reserve is not there. */
  callRoomUsdc: bigint;
  roomBtc: bigint;
  put: Side;
  call: Side;
  reason?: string;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const E10 = 10n ** 10n;
const E8 = 100_000_000n;

/** Mirror of quote.ts notionalUsdc: strike (1e8) x qty (1e8) -> USDC (1e6), rounded up. */
export const notionalOf = (strike: bigint, qty: bigint) => ceilDiv(strike * qty, E10);

/** The fewest whole lots whose notional reaches the minimum. */
export function smallestQty(strike: bigint, minNotional: bigint, lot: bigint): bigint {
  if (strike <= 0n || lot <= 0n) throw new Error("bad strike or lot");
  let qty = ceilDiv(ceilDiv(minNotional * E10, strike), lot) * lot;
  if (qty <= 0n) qty = lot;
  while (notionalOf(strike, qty) < minNotional) qty += lot;
  return qty;
}

/** The premium a quote of this size carries: exactly as priceQuote computes it, capped as the contract caps it. */
export function premiumFor(cell: Cell, qty: bigint, maxPremiumPerBtc: bigint): bigint {
  let p = BigInt(Math.floor(cell.bidPerBtc * (Number(qty) / 1e8) * 1e6));
  if (maxPremiumPerBtc > 0n) {
    const cap = (maxPremiumPerBtc * qty) / E8;
    if (p > cap) p = cap;
  }
  return p;
}

/** What one position of this size takes from the maker's free book (quote.ts makerNeed). */
export function needOf(isPut: boolean, cell: Cell, qty: bigint, maxPremiumPerBtc: bigint) {
  const premium = premiumFor(cell, qty, maxPremiumPerBtc);
  return isPut ? { btc: qty, usdc: premium } : { btc: 0n, usdc: notionalOf(cell.strike, qty) + premium };
}

/** Whether priceQuote would quote this size at all, whatever the maker holds and the market's open interest. */
function quotable(cell: Cell, qty: bigint, c: CapacityInput): boolean {
  const notional = notionalOf(cell.strike, qty);
  if (notional < c.minNotional || notional > c.maxNotional) return false;
  const premium = premiumFor(cell, qty, c.maxPremiumPerBtc);
  return premium > 0n && premium < notional;
}

/** Quotable, inside the market's open-interest cap, and inside the room above the floors. */
function fits(isPut: boolean, cell: Cell, qty: bigint, c: CapacityInput, roomBtc: bigint, roomUsdc: bigint): boolean {
  if (!quotable(cell, qty, c)) return false;
  if (c.totalOpenNotional + notionalOf(cell.strike, qty) > c.maxTotalNotional) return false;
  const n = needOf(isPut, cell, qty, c.maxPremiumPerBtc);
  return n.btc <= roomBtc && n.usdc <= roomUsdc;
}

/** The fewest whole lots this cell can be quoted at, or null if none (within a bounded search). */
function smallestQuotable(cell: Cell, c: CapacityInput): bigint | null {
  let qty = smallestQty(cell.strike, c.minNotional, c.lot);
  // A premium that rounds to zero at the minimum size is quoted a few lots up.
  for (let i = 0; i < 1000; i++, qty += c.lot) {
    const notional = notionalOf(cell.strike, qty);
    if (notional > c.maxNotional) return null;
    if (quotable(cell, qty, c)) return qty;
    if (premiumFor(cell, qty, c.maxPremiumPerBtc) >= notional) return null;
  }
  return null;
}

/** The largest whole-lot size at or above `from` this cell takes inside the room; 0 when none. */
function maxQty(isPut: boolean, cell: Cell, from: bigint, c: CapacityInput, roomBtc: bigint, roomUsdc: bigint): bigint {
  if (!fits(isPut, cell, from, c, roomBtc, roomUsdc)) return 0n;
  // Every bound grows with size, so the largest that fits is found by bisection over lots.
  let lo = from / c.lot;
  let hi = lo * 2n + 1n;
  while (fits(isPut, cell, hi * c.lot, c, roomBtc, roomUsdc)) {
    lo = hi;
    hi = hi * 2n + 1n;
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (fits(isPut, cell, mid * c.lot, c, roomBtc, roomUsdc)) lo = mid;
    else hi = mid;
  }
  return lo * c.lot;
}

function side(isPut: boolean, cells: Cell[], c: CapacityInput, roomBtc: bigint, roomUsdc: bigint): Side {
  let open = 0;
  let counted = 0;
  let unquotable = 0;
  let every: bigint | null = null;
  let dearest: { qty: bigint; btc: bigint; usdc: bigint } | null = null;
  for (const cell of cells) {
    const qty = smallestQuotable(cell, c);
    if (qty === null) {
      unquotable++;
      continue;
    }
    counted++;
    const need = needOf(isPut, cell, qty, c.maxPremiumPerBtc);
    const ok = !c.halted && fits(isPut, cell, qty, c, roomBtc, roomUsdc);
    if (ok) open++;
    const m = ok ? maxQty(isPut, cell, qty, c, roomBtc, roomUsdc) : 0n;
    every = every === null || m < every ? m : every;
    // Where it needs the most: of BTC for a put (then USDC), of USDC for a call.
    const key = (n: { btc: bigint; usdc: bigint }) => (isPut ? n.btc * 1_000_000_000_000n + n.usdc : n.usdc);
    if (!dearest || key(need) > key(dearest)) dearest = { qty, ...need };
  }
  if (!counted) return { state: "unknown", cellsOpen: 0, cells: 0, unquotable, maxQtyEveryCell: 0n, smallest: null };
  const state: SideState = open === counted ? "open" : open === 0 ? "closed" : "partial";
  return { state, cellsOpen: open, cells: counted, unquotable, maxQtyEveryCell: every ?? 0n, smallest: dearest };
}

const unknownSide: Side = { state: "unknown", cellsOpen: 0, cells: 0, unquotable: 0, maxQtyEveryCell: 0n, smallest: null };

/** The capacity, or "unknown" with the reason when an input is missing. */
export function capacity(input: CapacityInput | { unknown: string }): Capacity {
  if ("unknown" in input) {
    return { state: "unknown", roomUsdc: 0n, callRoomUsdc: 0n, roomBtc: 0n, put: unknownSide, call: unknownSide, reason: input.unknown };
  }
  const roomUsdc = input.usdcFree - input.floorUsdc - input.heldUsdc;
  const roomBtc = input.btcFree - input.floorBtc - input.heldBtc;
  const callRoomUsdc = roomUsdc - (input.putReserveUsdc ?? 0n);
  const put = side(true, input.puts, input, roomBtc, roomUsdc);
  const call = side(false, input.calls, input, roomBtc, callRoomUsdc);
  const notes = [
    input.halted,
    put.state === "unknown" && "no quotable put cell",
    call.state === "unknown" && "no quotable call cell",
  ].filter(Boolean);
  return { state: "known", roomUsdc, callRoomUsdc, roomBtc, put, call, ...(notes.length ? { reason: notes.join("; ") } : {}) };
}

/**
 * The site's state in one word, for a monitor that wants more than up or down.
 * "impaired" is the 503 case. Otherwise capacity decides: both sides closed is
 * "no_capacity"; a side that cannot be read is "capacity_unknown"; a side
 * closed or open at only some cells is "limited".
 */
export function siteState(ok: boolean, cap: Pick<Capacity, "put" | "call">) {
  if (!ok) return "impaired" as const;
  const s = [cap.put.state, cap.call.state];
  if (s.every((x) => x === "closed")) return "no_capacity" as const;
  if (s.includes("unknown")) return "capacity_unknown" as const;
  if (s.some((x) => x === "closed" || x === "partial")) return "limited" as const;
  return "ok" as const;
}
