/**
 * At most `max` attempts per key in any window of `windowMs`. An attempt over
 * the limit is refused and not counted, so a client that keeps asking gets its
 * full rate back as soon as the window moves on. Memory is bounded: a key holds
 * at most `max` times, and idle keys are dropped. `max` 0 means no limit.
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private sweptAt = 0;
  private max: number;
  private windowMs: number;
  private now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Whether this attempt is within the limit; it is counted when it is. */
  take(key: string): boolean {
    if (this.max === 0) return true;
    const now = this.now();
    if (now - this.sweptAt >= this.windowMs) {
      this.sweptAt = now;
      for (const [k, t] of this.hits) if (now - t[t.length - 1] >= this.windowMs) this.hits.delete(k);
    }
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    const ok = recent.length < this.max;
    if (ok) recent.push(now);
    this.hits.set(key, recent);
    return ok;
  }

  /** Keys held in memory. */
  get size(): number {
    return this.hits.size;
  }
}
