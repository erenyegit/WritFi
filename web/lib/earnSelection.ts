/** Amounts shared by the Earn board and ticket; USDC uses the contract's ceiling. */
export const EARN_LOT = 0.0001;
export const floorEarnLot = (v: number) => Math.floor(v / EARN_LOT + 1e-9) * EARN_LOT;

/** Both sides need cash for the upfront premium; calls also reserve the strike. */
export function makerEarnCapacity(isPut: boolean, strike: number, perBtc: number | undefined, maker: {
  active: boolean; putCapacityBtc: number; callCapacityUsdc: number; maxPremiumPerBtc: number;
  /** Puts may use USDC that calls must leave (the put reserve). Absent from an older server. */
  putPremiumUsdc?: number;
} | null) {
  if (!maker) return Infinity;
  if (!maker.active) return 0;
  const estimate = perBtc !== undefined && Number.isFinite(perBtc) ? Math.max(0, perBtc) : strike * 0.05;
  const premium = Math.min(estimate, maker.maxPremiumPerBtc > 0 ? maker.maxPremiumPerBtc : Infinity);
  return Math.max(0, isPut ? Math.min(maker.putCapacityBtc, premium > 0 ? (maker.putPremiumUsdc ?? maker.callCapacityUsdc) / premium : Infinity)
    : maker.callCapacityUsdc / (strike + premium));
}

/**
 * The room for this ticket, the maker's or everyone's together. The market's figures leave out what every
 * live quote holds, this ticket's own included, so while it has a quote for
 * `quotedQty` that much is certainly there. Without this, a maker near its limit
 * would look full because of the quote on screen, and the ticket would drop it.
 */
export const roomWithQuote = (room: number, quotedQty: number) => Math.max(room, quotedQty);

export function validEarnSize(size: string) {
  const n = Number(size);
  return size.trim() !== "" && Number.isFinite(n) && n > 0 && n * 1e8 <= Number.MAX_SAFE_INTEGER &&
    Math.abs(n / EARN_LOT - Math.round(n / EARN_LOT)) < 1e-6;
}

export function earnAmounts(strike: number, size: string) {
  if (!validEarnSize(size) || !Number.isSafeInteger(strike) || strike <= 0) return null;
  const sats = BigInt(Math.round(Number(size) * 1e8));
  const notional = (BigInt(strike) * sats + 99n) / 100n;
  return { sats, notional };
}

export function estimatedPremium(perBtc: number, size: string): bigint | null {
  if (!validEarnSize(size) || !Number.isFinite(perBtc) || perBtc < 0) return null;
  return BigInt(Math.floor(perBtc * Number(size) * 1e6));
}

/** Never display/sign a quote for the previous size, wallet, price or date. */
export function quoteMatchesSelection(q: {
  writer: string; isPut: boolean; strike: string; qty: string; expiry: string;
}, p: { writer?: string; isPut: boolean; strike: number; size: string; expiry: number }) {
  const amounts = earnAmounts(p.strike, p.size);
  if (!amounts || !p.writer) return false;
  try {
    return q.writer.toLowerCase() === p.writer.toLowerCase() && q.isPut === p.isPut &&
      BigInt(q.strike) === BigInt(p.strike) * 100_000_000n && BigInt(q.qty) === amounts.sats &&
      BigInt(q.expiry) === BigInt(p.expiry);
  } catch { return false; }
}
