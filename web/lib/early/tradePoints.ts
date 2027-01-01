/**
 * Writ Points for positions written on the desk. The first position is the
 * "Write your first option" step (its 200 WP, quests.ts); every position after
 * it is an extra position, puts and calls alike, and earns by how many extra
 * positions the wallet has had credited that UTC day (by the day each one is
 * counted): TRADE_TIERS, 2 at 50 WP and then 8 at 40 WP unless the build sets
 * NEXT_PUBLIC_EARLY_TRADE_TIERS, from the UTC day TRADE_TIERS_FROM; before it,
 * BEFORE_TIERS (10 at 50 WP). Past the last tier a position is still
 * counted, as not credited, and never brings WP later. A position counts once,
 * by chain, contract and position id (early_trades), and keeps the WP it was
 * credited with (early_trades.wp), so a later change of tiers never changes
 * points already given.
 *
 * No imports on purpose: the tests run this file directly, database part
 * included (tests/trade-count.test.mjs runs it on PGlite).
 */

/** `positions` extra positions in a day, each worth `wp`, after the tiers before it. */
export interface TradeTier {
  positions: number;
  wp: number;
}

/** The day's extra positions: the first 2 at 50 WP each, the next 8 at 40 WP each (420 WP at most). */
export const DEFAULT_TRADE_TIERS: readonly TradeTier[] = [
  { positions: 2, wp: 50 },
  { positions: 8, wp: 40 },
];

/**
 * Reads tiers written as "2x50,8x40": count x WP, in the order a day's extra
 * positions reach them. Anything else (an empty part, a zero count, a
 * non-integer, more than 100 positions or 10,000 WP a position) is null, and
 * the defaults hold.
 */
export function parseTradeTiers(raw: string | undefined | null): TradeTier[] | null {
  if (!raw || !raw.trim()) return null;
  const tiers: TradeTier[] = [];
  for (const part of raw.split(",")) {
    const m = /^\s*(\d{1,3})\s*x\s*(\d{1,5})\s*$/i.exec(part);
    if (!m) return null;
    const positions = Number(m[1]);
    const wp = Number(m[2]);
    if (positions < 1 || wp > 10_000) return null;
    tiers.push({ positions, wp });
  }
  return tiers.reduce((n, t) => n + t.positions, 0) <= 100 ? tiers : null;
}

/**
 * NEXT_PUBLIC_ so the page and the server read the same value: Next writes it
 * into both at build time, so a change takes a rebuild (a redeploy on Coolify,
 * with the variable available at build time).
 */
export const TRADE_TIERS: readonly TradeTier[] =
  parseTradeTiers(process.env.NEXT_PUBLIC_EARLY_TRADE_TIERS) ?? DEFAULT_TRADE_TIERS;

/** Extra positions a wallet is credited for in one UTC day under the tiers; the rest are counted with no WP. */
export const EXTRA_POSITIONS_PER_DAY = TRADE_TIERS.reduce((n, t) => n + t.positions, 0);

/** The most extra positions can bring in one UTC day under the tiers. */
export const MAX_EXTRA_WP_PER_DAY = TRADE_TIERS.reduce((n, t) => n + t.positions * t.wp, 0);

/**
 * What every extra position was worth before tiers, and so before each row
 * kept its own WP: rows with no `wp` that were credited brought this much,
 * except the wallet's first, which was the step's.
 */
export const LEGACY_EXTRA_POSITION_WP = 50;

/** The rule until TRADE_TIERS_FROM: 10 extra positions a day at 50 WP each. */
export const BEFORE_TIERS: readonly TradeTier[] = [{ positions: 10, wp: LEGACY_EXTRA_POSITION_WP }];

/** The UTC day the tiers start, unless the build sets NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM. */
export const DEFAULT_TRADE_TIERS_FROM = "2026-12-21";

/**
 * Reads a start day written "YYYY-MM-DD" (00:00 UTC that day) as epoch ms.
 * Anything else is null, and the default holds: tiers start at the start of a
 * UTC day, never part way through one.
 */
export function parseTiersFrom(raw: string | undefined | null): number | null {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(raw ?? "");
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === `${m[1]}-${m[2]}-${m[3]}` ? ms : null;
}

/** 00:00 UTC of the day the tiers start, as epoch ms. */
export const TRADE_TIERS_FROM: number =
  parseTiersFrom(process.env.NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM) ?? (parseTiersFrom(DEFAULT_TRADE_TIERS_FROM) as number);

/** The tiers in force at `ms` (epoch ms). */
export const tradeTiersAt = (ms: number): readonly TradeTier[] => (ms >= TRADE_TIERS_FROM ? TRADE_TIERS : BEFORE_TIERS);

/** Extra positions credited a day under `tiers`. */
export const positionsPerDay = (tiers: readonly TradeTier[]) => tiers.reduce((n, t) => n + t.positions, 0);

/** The most extra positions bring in a day under `tiers`. */
export const maxWpPerDay = (tiers: readonly TradeTier[]) => tiers.reduce((n, t) => n + t.positions * t.wp, 0);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "21 December": the tiers' start day as the page says it (UTC, the same on the server and the page). */
export function tiersStartLabel(ms: number = TRADE_TIERS_FROM): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** WP for the day's extra position number `index` (0 = the day's first extra position); 0 past the tiers. */
export function extraPositionWp(index: number, tiers: readonly TradeTier[] = TRADE_TIERS): number {
  let left = index;
  for (const t of tiers) {
    if (left < t.positions) return t.wp;
    left -= t.positions;
  }
  return 0;
}

/** "+50 WP each for the first 2, then +40 WP each for the next 8": the tiers as the page says them. */
export function describeTradeTiers(tiers: readonly TradeTier[] = TRADE_TIERS): string {
  if (tiers.length === 1) return `+${tiers[0].wp} WP each, for up to ${tiers[0].positions}`;
  return tiers
    .map((t, i) => `${i === 0 ? "" : "then "}+${t.wp} WP each for the ${i === 0 ? "first" : "next"} ${t.positions}`)
    .join(", ");
}

/**
 * WP beyond the first-position step, from the wallet's rows: `legacyCredited`
 * credited rows with no `wp` (counted before rows kept their WP; the first of
 * them was the step) and `wp`, the sum of the rows that kept theirs. A wallet
 * with rows of both kinds had its first row before any that kept a WP.
 */
export const extraTradePoints = ({ legacyCredited, wp }: { legacyCredited: number; wp: number }) =>
  LEGACY_EXTRA_POSITION_WP * Math.max(0, legacyCredited - 1) + wp;

/** One wallet's positions on one contract ($1 address, $2 chain, $3 contract), as extraTradePoints reads them. */
export const TRADE_TOTALS_SQL = `select count(*)::int as counted,
       (count(*) filter (where credited and wp is null))::int as legacy_credited,
       coalesce(sum(wp), 0)::int as wp
  from early_trades where address = $1 and chain_id = $2 and contract = $3`;

/**
 * The positions table, part of lib/early/db.ts's schema. Creating it is a
 * write to the production database, done once when a version with it first
 * connects (if not exists: nothing else changes).
 */
export const TRADE_SCHEMA = [
  // tx_hash is set when the count came from the opening's own OptionWritten log.
  `create table if not exists early_trades (
    chain_id    integer not null,
    contract    text not null,
    position    text not null,
    address     text not null references early_users (address),
    tx_hash     text,
    counted_at  timestamptz not null default now(),
    primary key (chain_id, contract, position)
  )`,
  `create index if not exists early_trades_address on early_trades (address)`,
  // false: counted past the day's EXTRA_POSITIONS_PER_DAY, with no WP. Rows from
  // before the daily limit were all credited, which the default keeps.
  `alter table early_trades add column if not exists credited boolean not null default true`,
  // The extra WP this position brought: 0 for the first position (its WP is the
  // step's) and for one not credited. Null on rows counted before rows kept
  // their WP; those that were credited brought LEGACY_EXTRA_POSITION_WP.
  `alter table early_trades add column if not exists wp integer`,
];

/** 00:00 UTC today, on the database's clock, the same one counted_at is set with. */
const DAY_START = `(date_trunc('day', now() at time zone 'utc') at time zone 'utc')`;

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export interface TradeCount {
  /** The wallet's positions counted, all told. */
  counted: number;
  /** The positions this call counted, oldest first, each with the WP it brought. */
  added: { position: string; points: number }[];
  /** WP this call added in all, the first-position step's included. */
  points: number;
  /** Of the positions this call counted, those past the day's limit, with no WP. */
  capped: number;
  /** Set when the wallet earns no WP (wpHold.ts, wpStop.ts): its positions are counted with none. */
  held?: true;
  /** Once the weekly path pays: of `counted`, the positions opened before it. */
  earlier?: number;
}

/**
 * Counts positions for one wallet inside the caller's transaction. It locks
 * the wallet's early_users row first, so two counts for the same wallet run one
 * after the other: the second sees the first's positions, and two positions
 * found at once by two requests still come to 200 + 50, not 200 twice over a
 * lost 50. The key on early_trades keeps a position from counting twice.
 *
 * `firstStep` credits the first-position step once and returns the WP it
 * added (0 when it was already credited, as for a wallet that took it before
 * positions were counted here). Of the positions counted now, the wallet's
 * first ever brings that step; every other brings extraPositionWp(n), n being
 * how many extra positions the wallet has had credited today (UTC, by the
 * database's clock, rows counted before tiers included), and nothing once n
 * reaches the day's limit. The tiers are those in force on the database's
 * clock (tradeTiersAt), so the switch happens at 00:00 UTC on TRADE_TIERS_FROM.
 */
export async function countTrades(
  q: Q,
  input: {
    /** Lowercase. */
    address: string;
    chainId: number;
    /** Lowercase. */
    contract: string;
    ids: readonly string[];
    /** The opening this call checked, set on the positions its log showed. */
    tx?: { hash: string; ids: readonly string[] } | null;
    firstStep: (q: Q, firstPosition: string) => Promise<number>;
    /** WP held after a review, or stopped: count the positions, credit none and leave the step alone. */
    held?: boolean;
    /**
     * Set once the weekly path pays instead (weekly.ts): positions up to `last`
     * were opened before it and earn as ever; later ones are counted with no WP
     * here. While `final` is false a later one may still turn out to be an
     * earlier position, so it is left for the next count.
     */
    earlier?: { last: bigint; final: boolean };
  },
): Promise<TradeCount> {
  const { address, chainId, contract } = input;
  const [me] = await q(`select address from early_users where address = $1 for update`, [address]);
  if (!me) throw new Error("no early access account for this wallet");

  const { earlier } = input;
  const later = (id: string) => !!earlier && BigInt(id) > earlier.last;
  const ids = [...new Set(input.ids)].filter((id) => !later(id) || earlier!.final).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  // What the wallet has so far, and its extra positions credited today: the
  // credited rows counted since 00:00 UTC, less the first-position step's own
  // row when that was counted today too (and credited: it is not on a wallet that was blocked then).
  const [had] = await q<{ before: number; extra_today: number; now_ms: number }>(
    `select count(*)::int as before,
            (extract(epoch from now()) * 1000)::float8 as now_ms,
            (count(*) filter (where credited and counted_at >= ${DAY_START}))::int
              - (case when min(counted_at) >= ${DAY_START}
                       and (array_agg(credited order by counted_at, position::numeric))[1] then 1 else 0 end) as extra_today
       from early_trades where address = $1 and chain_id = $2 and contract = $3`,
    [address, chainId, contract],
  );
  let extraToday = Math.max(0, had?.extra_today ?? 0);
  const tiers = tradeTiersAt(Number(had?.now_ms ?? Date.now()));
  const perDay = positionsPerDay(tiers);

  // Early access asks about every position the wallet ever wrote each time it opens:
  // those already here are skipped, not tried again one by one under the row lock.
  const known = new Set(
    (
      await q<{ position: string }>(`select position from early_trades where address = $1 and chain_id = $2 and contract = $3`, [
        address,
        chainId,
        contract,
      ])
    ).map((r) => r.position),
  );

  // The wallet's first position is the first that earns under these rules: a later one takes no place.
  const before = earlier ? [...known].filter((id) => !later(id)).length : (had?.before ?? 0);

  const added: { position: string; first: boolean; credited: boolean; wp: number }[] = [];
  for (const id of ids) {
    if (known.has(id)) continue;
    const weekly = later(id);
    const first = before + added.length === 0 && !weekly;
    const wp = first || weekly || input.held ? 0 : extraPositionWp(extraToday, tiers);
    const credited = !input.held && !weekly && (first || extraToday < perDay);
    const fromTx = input.tx && input.tx.ids.includes(id) ? input.tx.hash : null;
    const rows = await q(
      `insert into early_trades (chain_id, contract, position, address, tx_hash, credited, wp)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict do nothing returning position`,
      [chainId, contract, id, address, fromTx, credited, credited ? wp : 0],
    );
    if (!rows.length) continue;
    if (!first && credited) extraToday++;
    added.push({ position: id, first, credited, wp: credited ? wp : 0 });
  }

  const mine = await q<{ position: string }>(
    `select position from early_trades where address = $1 and chain_id = $2 and contract = $3
      order by position::numeric`,
    [address, chainId, contract],
  );
  const counted = mine.length;
  const step = counted > 0 && !input.held && !later(mine[0].position) ? await input.firstStep(q, mine[0].position) : 0;
  const extra = added.reduce((n, a) => n + (a.first ? 0 : a.wp), 0);
  if (extra > 0) await q(`update early_users set points = points + $2 where address = $1`, [address, extra]);

  return {
    counted,
    added: added.map((a) => ({ position: a.position, points: a.first ? step : a.wp })),
    points: step + extra,
    capped: input.held ? 0 : added.filter((a) => !a.credited && !later(a.position)).length,
    ...(input.held ? { held: true as const } : {}),
    ...(earlier ? { earlier: mine.filter((m) => !later(m.position)).length } : {}),
  };
}
