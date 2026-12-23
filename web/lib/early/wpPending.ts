/**
 * The first position's WP, kept apart until the day it was counted on has been
 * checked. While EARLY_FIRST_OPTION_PENDING=on, "Write your first option" puts
 * its WP here instead of on the pass: they are in no balance and in no rank.
 * Once the points watch says the UTC day is over, final and checked
 * (api/early/stops/checked), they are added, or, for a wallet stopped by then
 * (wpStop.ts), go on record at 0 WP. A referral that qualifies while the
 * friend's own are waiting is decided with them (store.ts, settleFirstOptions).
 *
 * Nothing here is on a timer: with no word from the watch they go on waiting.
 * Turning the setting off changes new positions only; those waiting still wait
 * for the check.
 *
 * Tested through the store itself (tests/wp-pending.test.mjs).
 */
type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export const PENDING_SCHEMA = [
  // One row per wallet, kept after it is settled. outcome: credited, blocked or already.
  `create table if not exists early_wp_pending (
    address    text primary key references early_users (address),
    points     integer not null,
    detail     text,
    opened_at  timestamptz not null default now(),
    due_at     timestamptz not null,
    settled_at timestamptz,
    outcome    text
  )`,
  `create index if not exists early_wp_pending_due on early_wp_pending (due_at) where settled_at is null`,
  // How far the chain has been checked, every finding up to there received. It only moves forward.
  `create table if not exists early_wp_checked (
    id          integer primary key check (id = 1),
    through     timestamptz not null,
    final_block bigint not null,
    version     text not null,
    at          timestamptz not null default now()
  )`,
];

export const firstOptionWaits = () => process.env.EARLY_FIRST_OPTION_PENDING === "on";

/**
 * The end of the UTC day it is counted on. A position is never counted before it
 * is on chain, so its own day is over by then too; the minute covers a block's
 * clock running ahead of the database's.
 */
const DUE = `(date_trunc('day', (now() + interval '1 minute') at time zone 'utc') + interval '1 day') at time zone 'utc'`;

/**
 * Puts the first position's WP on hold, once, in the caller's transaction with
 * the wallet's row locked. Returns the WP that started waiting now; null when
 * they do not wait and the caller credits the step as usual.
 */
export async function holdFirstOption(q: Q, step: { address: string; quest: string; points: number; detail: string }): Promise<number | null> {
  if (await waiting(q, step.address)) return 0;
  if (!firstOptionWaits()) return null;
  if ((await q(`select 1 from early_quests where address = $1 and quest = $2`, [step.address, step.quest])).length) return 0;
  // A row settled with nothing on record (a held wallet, since released) starts over.
  await q(
    `insert into early_wp_pending (address, points, detail, due_at) values ($1, $2, $3, ${DUE})
     on conflict (address) do update set points = excluded.points, detail = excluded.detail, opened_at = now(),
       due_at = excluded.due_at, settled_at = null, outcome = null`,
    [step.address, step.points, step.detail],
  );
  return step.points;
}

/** The wallet's first position WP still waiting, or null. */
export async function waiting(q: Q, address: string): Promise<{ points: number; due: string } | null> {
  const [row] = await q<{ points: number; due_at: Date | string }>(
    `select points, due_at from early_wp_pending where address = $1 and settled_at is null`,
    [address],
  );
  return row ? { points: row.points, due: new Date(row.due_at).toISOString() } : null;
}

export class CheckRefused extends Error {}

export interface Checked {
  /** Every position opened before this has been judged. */
  through: Date;
  finalBlock: number;
  version: string;
}

/** Reads the watch's word that the chain is checked up to a moment. */
export function readChecked(raw: unknown): Checked {
  const r = (raw ?? {}) as Record<string, unknown>;
  const through = Number(r.through);
  if (!Number.isSafeInteger(through) || through < 1_700_000_000 || through > Date.now() / 1000) throw new CheckRefused("The time checked is out of range.");
  const finalBlock = Number(r.finalBlock);
  if (!Number.isSafeInteger(finalBlock) || finalBlock < 1) throw new CheckRefused("There is no final block.");
  if (typeof r.version !== "string" || !/^[a-z0-9./_-]{1,40}$/i.test(r.version)) throw new CheckRefused("There is no rule version.");
  return { through: new Date(through * 1000), finalBlock, version: r.version };
}

export const recordChecked = (q: Q, c: Checked) =>
  q(
    `insert into early_wp_checked as had (id, through, final_block, version) values (1, $1, $2, $3)
     on conflict (id) do update set through = excluded.through, final_block = excluded.final_block, version = excluded.version, at = now()
       where excluded.through >= had.through`,
    [c.through.toISOString(), c.finalBlock, c.version],
  );

/** Wallets whose day has been checked and whose WP still wait, oldest first. */
export const dueFirstOptions = async (q: Q, limit: number): Promise<string[]> =>
  (
    await q<{ address: string }>(
      `select p.address from early_wp_pending p join early_wp_checked c on c.id = 1
        where p.settled_at is null and p.due_at <= c.through order by p.due_at, p.opened_at, p.address limit $1`,
      [limit],
    )
  ).map((r) => r.address);

export const markSettled = (q: Q, address: string, outcome: string) =>
  q(`update early_wp_pending set settled_at = now(), outcome = $2 where address = $1`, [address, outcome]);
