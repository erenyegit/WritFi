/**
 * The public's short test expiries fall on shared slots, one every
 * PUBLIC_TEST_SLOT_SEC (the quarter hours, UTC), so the keeper settles each
 * slot's positions together, one Pyth update and one settleMany per 100
 * positions, instead of one expiry a minute. The server holds the rule
 * (quote.ts): a short test asked for any other time is refused, whatever minute
 * the page or the API sends. The team's tests are not on slots.
 *
 * No imports on purpose: the tests run this file directly.
 */

export const PUBLIC_TEST_SLOT_SEC = 15 * 60;

/** Whether `t` (unix seconds) is on a slot. */
export const onSlot = (t: number, slotSec = PUBLIC_TEST_SLOT_SEC) => Number.isInteger(t) && t % slotSec === 0;

/**
 * The first slot at least `leadSec` after `now`, never further out than
 * `maxLeadSec`: a lead too long for that is shortened to fit.
 */
export function slotExpiryAt(now: number, leadSec: number, maxLeadSec: number, slotSec = PUBLIC_TEST_SLOT_SEC) {
  const lead = Math.min(leadSec, maxLeadSec - slotSec);
  return Math.ceil((now + lead) / slotSec) * slotSec;
}
