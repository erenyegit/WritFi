import type { Query } from "./early/db";

/**
 * How many browsers came by each day, as one number per day and name. Nothing
 * about who: no IP address, wallet, cookie, page or time of day is stored, and
 * nothing that is stored could tell two visitors apart.
 *
 * A browser reports each name at most once a day; it keeps that day in its own
 * storage and never sends it (countOnce.ts). Anyone can call the endpoint, so
 * these are good for trends, not for proof.
 */
export const COUNT_NAMES = [
  /** Opened any page of the desk. */
  "visit",
  /** Had a wallet connected. */
  "connect",
  /** Was on Earn while it had no room for anyone (marketFull.ts). */
  "full_seen",
  /** The same, with a wallet connected: came to write and could not. */
  "full_wallet",
] as const;
export type CountName = (typeof COUNT_NAMES)[number];

export const COUNT_SCHEMA = [
  `create table if not exists site_counts (
    day  date not null,
    name text not null,
    n    bigint not null default 0,
    primary key (day, name)
  )`,
];

/** The known names in a request's body, each once; null when it is not one of ours. */
export function namesIn(body: unknown): CountName[] | null {
  const given = (body as { names?: unknown } | null)?.names;
  if (!Array.isArray(given) || !given.length || given.length > COUNT_NAMES.length) return null;
  if (!given.every((g) => (COUNT_NAMES as readonly unknown[]).includes(g))) return null;
  return [...new Set(given as CountName[])];
}

const FLUSH_MS = 30_000;

/**
 * Adds up in memory and writes the sums every half minute, so a rush of
 * visitors is still a statement or two a minute for the database. What a
 * restart loses is at most that half minute; a write that fails stays in the
 * sums and goes out with the next one.
 */
export function counter(query: () => Promise<Query>, later: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms).unref?.()) {
  let sums = new Map<string, number>();
  let waiting = false;
  const plan = () => {
    if (waiting) return;
    waiting = true;
    later(() => void flush(), FLUSH_MS);
  };
  const bump = (key: string, n: number) => sums.set(key, (sums.get(key) ?? 0) + n);
  async function flush(): Promise<void> {
    waiting = false;
    const batch = sums;
    sums = new Map();
    const rows = [...batch].map(([key, n]) => [...key.split(" "), n] as [string, string, number]);
    if (!rows.length) return;
    try {
      const q = await query();
      // One statement: all of the batch is added, or none of it.
      await q(
        `insert into site_counts (day, name, n) select * from unnest($1::text[]::date[], $2::text[], $3::text[]::bigint[])
         on conflict (day, name) do update set n = site_counts.n + excluded.n`,
        [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => String(r[2]))],
      );
    } catch {
      for (const [key, n] of batch) bump(key, n);
      plan();
    }
  }
  return {
    add(names: readonly CountName[], now = Date.now()) {
      const day = new Date(now).toISOString().slice(0, 10);
      for (const name of names) bump(`${day} ${name}`, 1);
      plan();
    },
    flush,
  };
}
