/**
 * Where a position row stands once its series can no longer be traded, so the
 * row says it plainly and the tab counter agrees with the rows. Plain
 * functions of the matcher's position, the instrument list and the clock.
 *
 * Settlement follows WritClearing.settleAccounts: a long receives lots x
 * payoff_per_lot; a short pays lots x min(payoff_per_lot, collateral_per_lot)
 * out of its locked collateral; a cancelled series pays nothing either way and
 * releases the collateral.
 */

type Pos = {
  amount_lots: number;
  average_price: number | null;
  realized_pnl: number;
  series_state: string;
  settled?: boolean;
};
type Inst = {
  state: string;
  cutoff: number;
  expiry: number;
  collateral_per_lot: string;
  settlement_price?: number | null;
  payoff_per_lot?: string | null;
};

export type PositionPhase =
  /** Tradable: open series, before its cut-off. */
  | { phase: "live" }
  /** Size 0: closed with trades; only the realized P&L is left. */
  | { phase: "flat" }
  /** Open series between its cut-off and expiry: no more orders. */
  | { phase: "cutoff"; expiry: number }
  /** Expired, no settlement price recorded yet. */
  | { phase: "awaiting"; expiry: number }
  /**
   * Final: settled at `price` (null on a cancelled series, or while the
   * instrument list has not caught up). `cash` is the tUSDC this account
   * receives (+) or pays (-) at settlement; `credited` once it reached the
   * balance, null when not known (the position data predates the end of the
   * series, e.g. no session is polling it); `total` is the trade P&L plus the
   * settlement result.
   */
  | { phase: "settled" | "cancelled"; expiry: number | null; price: number | null; cash: number | null; credited: boolean | null; total: number | null };

/**
 * `fresh`: the position data is still being polled (a session is active).
 * When it is not, whether this account's settlement was processed is unknown.
 */
export function positionPhase(p: Pos, inst: Inst | undefined, now: number, fresh = true): PositionPhase {
  if (p.amount_lots === 0) return { phase: "flat" };
  // The instrument list can be newer than the position (it is polled without a
  // session); once it says the series ended, that wins over an "open" position.
  const ended = !!inst && (inst.state === "finalized" || inst.state === "cancelled");
  const state = p.series_state === "open" && ended ? inst!.state : p.series_state;
  const sameData = state === p.series_state;
  if (state === "open") {
    // A series the instrument list does not show (hidden) keeps the row as it was.
    if (!inst || (inst.state === "open" && inst.cutoff > now)) return { phase: "live" };
    if (inst.state === "open" && now < inst.expiry) return { phase: "cutoff", expiry: inst.expiry };
    return { phase: "awaiting", expiry: inst.expiry };
  }
  const cancelled = state === "cancelled";
  const final = !!inst && inst.state === state;
  const payoff = cancelled ? 0 : final && inst!.payoff_per_lot != null ? Number(inst!.payoff_per_lot) : null;
  let cash: number | null = null;
  if (payoff != null) {
    const lots = Math.abs(p.amount_lots);
    const shortPays = Math.min(payoff, Number(inst?.collateral_per_lot ?? payoff));
    // `+ 0` turns a short's -0 (nothing to pay) into 0.
    cash = (p.amount_lots > 0 ? lots * payoff : -lots * shortPays) + 0;
  }
  // The open lots cost (long) or brought in (short) average_price / 100 tUSDC
  // each. Rounded to the cent so a break-even result is 0, not -0.00.
  const total =
    cash != null && p.average_price != null ? Math.round((p.realized_pnl + cash - (p.average_price * p.amount_lots) / 100) * 100) / 100 + 0 : null;
  return {
    phase: cancelled ? "cancelled" : "settled",
    expiry: inst?.expiry ?? null,
    price: !cancelled && final && inst!.settlement_price != null ? inst!.settlement_price : null,
    cash,
    credited: sameData && fresh ? !!p.settled : null,
    total,
  };
}

/**
 * Counted in "Positions (n)": a size whose settlement this account has not had
 * yet. That is live, past the cut-off, waiting for the price, or final but not
 * processed into the balance (credited false). A final row whose processing is
 * unknown (credited null: no fresh position data) is not counted.
 */
export const isOpenPosition = (ph: PositionPhase) =>
  ph.phase === "live" || ph.phase === "cutoff" || ph.phase === "awaiting" || ((ph.phase === "settled" || ph.phase === "cancelled") && ph.credited === false);
