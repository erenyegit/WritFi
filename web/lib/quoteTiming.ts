/**
 * When a ticket should swap its quote for a fresh one before the wallet opens.
 *
 * A signed quote is valid until its deadline, and the transaction has to land
 * by then: the wallet's confirmation (10 to 20 seconds in Rabby) and the block
 * both come out of what is left. So the quote goes to the wallet as it is only
 * while most of its life remains; otherwise the ticket asks for a new one first.
 *
 * No imports on purpose: the tests run this file directly.
 */

/**
 * A quote's deadline on this device's clock. The deadline is the server's time,
 * and a device clock can be off by minutes: compared as it is, a clock 17
 * seconds fast asks for a new quote every second, and a slow one keeps showing
 * a quote that has run out. So the time left comes from the server (its `now`,
 * sent with the quote) and counts from the arrival. Without it, an older
 * server, the deadline is taken as it is.
 */
export const localDeadline = (deadline: number, serverNow: number | undefined, arrivedAt: number) =>
  serverNow !== undefined && Number.isFinite(serverNow) ? arrivedAt + (deadline - serverNow) : deadline;

/** How far this device's clock is ahead of the server's, in seconds; `last` when the server did not say. */
export const aheadOf = (serverNow: number | undefined, arrivedAt: number, last: number) =>
  serverNow !== undefined && Number.isFinite(serverNow) ? arrivedAt - serverNow : last;

/**
 * The same for the time a wallet's room frees up: `ahead` is how far this
 * device's clock is ahead of the server's (aheadOf). On a clock that is ahead,
 * the raw time is past already and the ticket would forget the refusal at once.
 */
export const withLocalFreesAt = <T extends { freesAt?: number }>(room: T, ahead: number): T =>
  room.freesAt === undefined ? room : { ...room, freesAt: room.freesAt + ahead };

/** Share of a quote's life that must remain when the writer signs. */
export const SIGN_SHARE = 0.75;
/** Never less than this many seconds left. */
export const SIGN_MIN_S = 3;
/** Never more is asked than this, however long the quote lives. */
export const SIGN_MAX_S = 45;

/**
 * Whether a quote with `left` seconds to its deadline, out of a life of `life`
 * seconds (deadline minus when it arrived), should be replaced before signing.
 */
export function needsFreshQuote(left: number, life: number): boolean {
  const need = Math.max(SIGN_MIN_S, Math.min(SIGN_MAX_S, life * SIGN_SHARE));
  return left < need;
}
