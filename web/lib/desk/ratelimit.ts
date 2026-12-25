/**
 * A small fixed-window limiter, per server instance.
 *
 * Serverless instances do not share memory, so this is not a hard global cap;
 * it stops one client from hammering one instance, which is the common case
 * (a stuck polling loop, a script). The routes it guards sign quotes and spend
 * the paid Pyth key, so even that much is worth having.
 */

import type { NextRequest } from "next/server";

const buckets = new Map<string, { count: number; resetAt: number }>();

export function clientKey(req: NextRequest, scope: string) {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "local";
  return `${scope}:${ip}`;
}

/** Buckets kept at most, live ones included. */
const MAX_BUCKETS = 50_000;

/** Which wallets each client has asked for, and until when (ms) each counts. */
const members = new Map<string, Map<string, number>>();

/**
 * True when `member` is one of at most `limit` different ones this key has
 * asked for within `windowMs`. Asking again for the same one is always fine.
 */
export function allowDistinct(key: string, member: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (members.size > 10_000) {
    for (const [k, m] of members) if ([...m.values()].every((until) => until <= now)) members.delete(k);
  }
  const live = members.get(key) ?? new Map<string, number>();
  for (const [k, until] of live) if (until <= now) live.delete(k);
  if (!live.has(member) && live.size >= limit) return false;
  live.set(member, now + windowMs);
  members.set(key, live);
  return true;
}

/** True when this request is within `limit` per `windowMs` for its key. */
export function allow(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (buckets.size > 10_000) {
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    // Still too many: the oldest go, so memory stays bounded whoever is asking.
    for (const k of buckets.keys()) {
      if (buckets.size <= MAX_BUCKETS) break;
      buckets.delete(k);
    }
  }
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  b.count += 1;
  return b.count <= limit;
}
