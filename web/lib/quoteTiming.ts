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
