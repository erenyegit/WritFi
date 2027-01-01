import { createHmac, randomBytes } from "node:crypto";

/** Callers remembered at most within one window. */
const MAX_CALLERS = 50_000;

/**
 * True while a caller is within `limit` in the running window, for the daily
 * counter. The shared limiter (desk/ratelimit.ts) keys on the address itself and
 * can hold it past its minute; here no address is ever kept. A caller is known
 * by a digest made with a key that exists for one window only, and when the
 * window ends the digests and the key go, whether or not anyone calls again.
 */
export function windowLimit(limit: number, windowMs = 60_000, later: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms).unref?.()) {
  let open: { key: Buffer; counts: Map<string, number> } | null = null;
  return (caller: string): boolean => {
    if (!open) {
      open = { key: randomBytes(32), counts: new Map() };
      later(() => (open = null), windowMs);
    }
    const { key, counts } = open;
    const id = createHmac("sha256", key).update(caller).digest("base64url");
    const n = (counts.get(id) ?? 0) + 1;
    // Full: the oldest goes, so memory stays bounded whoever is asking.
    if (n === 1 && counts.size >= MAX_CALLERS) counts.delete(counts.keys().next().value as string);
    counts.set(id, n);
    return n <= limit;
  };
}
