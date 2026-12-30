/**
 * When a ticket asks again by itself after its quote request failed.
 *
 * Only for failures that pass on their own: the request never got an answer, a
 * rate limit (429), a server that cannot check its limits yet (503, the first
 * minute after a restart), and a desk or a market at its capacity. Anything else (a price
 * that is no longer listed, a wallet that has to sign in) needs the writer, and
 * asking again would only repeat the refusal.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** Between two automatic tries. Every open ticket does this, so it stays slow. */
export const QUOTE_RETRY_MS = 20_000;

export function quoteRetryable(err: unknown): boolean {
  // fetch() rejects with a TypeError when no answer came at all.
  if (err instanceof TypeError) return true;
  const e = err as { status?: unknown; code?: unknown } | null;
  return e?.status === 429 || e?.status === 503 || e?.code === "capacity" || e?.code === "market_full";
}
