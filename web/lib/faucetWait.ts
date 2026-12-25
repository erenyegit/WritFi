/**
 * Seconds until the test faucet can be used again. The contract answers with
 * the wait left at the moment it was read, so the count starts there: added to
 * the current time instead, it would never go down.
 *
 * No imports on purpose: the tests run this file directly.
 */
export const faucetWait = (waitAtRead: number, readAtMs: number, now: number) =>
  waitAtRead > 0 ? Math.max(0, Math.floor(readAtMs / 1000) + waitAtRead - now) : 0;
