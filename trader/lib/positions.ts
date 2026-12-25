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

import { isLive } from "./series.ts";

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
  /** Tradable: open series, before its trading stop. */
  | { phase: "live" }
  /** Size 0: closed with trades; only the realized P&L is left. */
  | { phase: "flat" }
  /** Open series between its trading stop and expiry: no more orders. */
  | { phase: "cutoff"; expiry: number }
  /** Expired, no settlement price recorded yet. */
  | { phase: "awaiting"; expiry: number }
  /**
   * Final: settled at `price` (null on a cancelled series, or while the
   * instrument list has not caught up). `cash` is the tUSDC this account
   * receives (+) or pays (-) at settlement; `credited` once it was processed
   * into the balance, null when not known (a snapshot not polled by a session
   * that does not already say processed); `total` is the trade P&L plus the
   * settlement result.
   */
  | { phase: "settled" | "cancelled"; expiry: number | null; price: number | null; cash: number | null; credited: boolean | null; total: number | null };

/**
 * `fresh`: the current session's poll returned the position data recently
 * (positionsFresh). When not, whether this account's settlement was processed
 * is unknown, unless the data already says it was (that never reverts).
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
    if (!inst || isLive(inst, now)) return { phase: "live" };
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
    // `settled` only ever turns true, so a snapshot that says processed stays
    // processed. Fresh but behind the instrument list (polled before the
    // series ended): not processed yet. Otherwise a snapshot: unknown.
    credited: sameData && p.settled ? true : !fresh ? null : false,
    total,
  };
}

/**
 * Counted in "Positions (n)": a size whose settlement this account has not had
 * yet. That is live, past the cut-off, waiting for the price, or final but not
 * processed into the balance (credited false). A final row whose processing is
 * unknown (credited null: no fresh position data) is not counted; the tab shows
 * it apart (positionsTabLabel).
 */
export const isOpenPosition = (ph: PositionPhase) =>
  ph.phase === "live" || ph.phase === "cutoff" || ph.phase === "awaiting" || ((ph.phase === "settled" || ph.phase === "cancelled") && ph.credited === false);

/**
 * A final row whose processing into the balance is not known (the shown
 * positions are not fresh: no session, or this session's polls are failing);
 * shown apart from the count.
 */
export const settlementUnknown = (ph: PositionPhase) => (ph.phase === "settled" || ph.phase === "cancelled") && ph.credited === null;

/**
 * Rounds of account polls (one every 1.5 s) without an answer, in a row,
 * before the shown positions count as a snapshot: about 4.5 s, so one dropped
 * request does not flicker. A round goes without an answer when its poll
 * fails (an error, no answer within the read timeout) or is still unanswered
 * when the next one is due (a matcher that holds the connection open). Counted
 * by rounds, not by the clock, so a background tab whose timers are throttled
 * is not taken for a stale one (AccountPolls).
 */
export const FAILED_POLLS_BEFORE_STALE = 3;

/**
 * The `fresh` argument of positionPhase. `from` is the login token whose poll
 * returned the shown positions, or null once polls keep failing. Not fresh: no
 * session, a rejoin before its first answer, or failing polls (the rows would
 * otherwise say "being credited" for as long as the failure lasts).
 */
export const positionsFresh = (token: string | null, from: string | null) => !!token && from === token;

/** The session state the unknown-settlement wording depends on. */
export type SessionNeed = {
  /** A session key is active in this browser. */
  active: boolean;
  /** It is logged in to the matcher (a token is set). */
  signedIn: boolean;
  /** The key is on chain but no longer active (the ticket offers a renewal). */
  renew: boolean;
  /** A step of starting a session is in progress in the ticket (its buttons are off meanwhile). */
  starting: boolean;
  /**
   * The ticket's button that starts a session ("Join", "Renew", "Sign again",
   * "Deposit", "Start session") while it can be pressed, else null.
   */
  button: string | null;
};

/**
 * The line above the rows (and the tab's hover) when `count` final rows have
 * an unknown processing state. Without an active session it says one is
 * needed to update them and names the ticket's button for it.
 */
export function unknownNote(count: number, s: SessionNeed): string {
  const unknown = `whether the settlement of ${count === 1 ? "1 position" : `${count} positions`} has been processed for this account is not known`;
  if (!s.active)
    return (
      `Positions are not updated without ${s.renew ? "an active" : "a"} session: ${unknown}. ` +
      (s.starting
        ? "A session is being started in the ticket; this updates once it is active."
        : s.button
          ? `To update, use “${s.button}” in the ticket.`
          : "To update, start a session in the ticket.")
    );
  return s.signedIn
    ? `Waiting for this session's next account update: ${unknown} yet.`
    : `The session is still signing in: ${unknown} yet. This updates once it has signed in.`;
}

/**
 * The line above rows of tradable positions or open orders that are not being
 * updated (`fresh` false): after a session has ended, or while the matcher does
 * not answer. Without it a size, a price or an open order from before would
 * read as the state now. `at`: when they were last updated, as text.
 */
export function snapshotNote(what: "positions" | "orders", at: string | null, s: SessionNeed): string {
  const since = at ? `the last update at ${at}` : "the last update";
  const rows =
    what === "positions"
      ? `Sizes are from ${since}; marks and unrealized P&L are left out, and Close is off until then`
      : `These orders were open at ${since}; they may have filled or ended since`;
  if (s.active)
    return s.signedIn ? `The matcher is not answering; this page keeps trying. ${rows}.` : `The session is signing in. ${rows}.`;
  const how = s.starting ? "A session is being started in the ticket." : s.button ? `To update, use “${s.button}” in the ticket.` : "To update, start a session in the ticket.";
  const ends = what === "orders" ? " Orders signed by a session key end with that session." : "";
  return `Not updated without ${s.renew ? "an active" : "a"} session. ${rows}.${ends} ${how}`;
}

/**
 * The Positions tab's label. Rows with an unknown settlement are shown apart
 * from the count, so it is not read as a firm number; without an active
 * session the label itself says one is needed. `fresh` false: the count is of
 * the last update, not of now.
 */
export const positionsTabLabel = (counted: number, unknown: number, active: boolean, fresh = true) =>
  `Positions (${counted}${counted > 0 && !fresh ? " not updated" : ""}${unknown > 0 ? ` + ${unknown} unknown${active ? "" : ", session needed"}` : ""})`;
