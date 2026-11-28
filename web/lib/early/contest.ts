/**
 * "Explain a BTC option to a friend": a contest on X, entered from Early
 * access. People quote the challenge post with their answer and their invite
 * link, then send the link to their quote post here.
 *
 * - One entry per wallet and one per X account, kept as sent: no edit, no
 *   delete, no second entry. The table's keys hold that, not the page.
 * - An entry is the text sent, kept exactly as sent: any text, a link or not.
 *   Nothing is checked on X or against the challenge post. The team checks
 *   the rules when it picks the winners, then gives their WP (a gift) and the
 *   USDC by hand. The step itself credits nothing. Pages show the text as a
 *   link only when it is a safe absolute http(s) URL (entryLink.ts).
 * - The challenge post and the closing time are set from /early/admin, at
 *   runtime: the step shows once the post is set, and takes entries until the
 *   closing time, by the database's clock.
 *
 * No imports on purpose: the tests run this file directly, on PGlite.
 */

export const CONTEST_ID = "explain_btc_option";
export const CONTEST_QUEST = "explain_option";

/** Part of lib/early/db.ts's schema. Creating it is a write to the production database, once (if not exists). */
export const CONTEST_SCHEMA = [
  `create table if not exists early_contests (
    id          text primary key,
    post_url    text,
    closes_at   timestamptz,
    updated_at  timestamptz not null default now()
  )`,
  `create table if not exists early_contest_entries (
    contest       text not null references early_contests (id),
    address       text not null references early_users (address),
    x_id          text not null,
    x_handle      text not null,
    url           text not null,
    submitted_at  timestamptz not null default now(),
    primary key (contest, address)
  )`,
  `create unique index if not exists early_contest_entries_x on early_contest_entries (contest, x_id)`,
];

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export type ContestRefusal = "not_open" | "closed" | "already" | "x_taken" | "empty" | "too_long";

export class ContestRefused extends Error {
  readonly reason: ContestRefusal;
  constructor(message: string, reason: ContestRefusal) {
    super(message);
    this.reason = reason;
  }
}

export interface ContestSettings {
  /** The challenge post on X; null while the contest is not shown. */
  postUrl: string | null;
  closesAt: Date | null;
  /** The post is set and the closing time has not come, by the database's clock. */
  open: boolean;
}

export interface Entry {
  address: string;
  xId: string;
  xHandle: string;
  url: string;
  submittedAt: Date;
}

/** The longest entry kept: room for any link, and a bound on what one request can store. */
export const MAX_ENTRY_CHARS = 2000;

/**
 * The entry as sent, unchanged: not trimmed, not checked for a domain or a
 * post. Only an empty entry (or one of spaces only) and one longer than
 * MAX_ENTRY_CHARS are refused.
 */
export function entryText(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) throw new ContestRefused("Paste the link to your quote post.", "empty");
  if (text.length > MAX_ENTRY_CHARS) {
    throw new ContestRefused(`That is longer than ${MAX_ENTRY_CHARS} characters. Paste just the link.`, "too_long");
  }
  return text;
}

export async function contestSettings(q: Q, id = CONTEST_ID): Promise<ContestSettings> {
  const [row] = await q<{ post_url: string | null; closes_at: Date | string | null; open: boolean }>(
    `select post_url, closes_at, (post_url is not null and (closes_at is null or now() < closes_at)) as open
       from early_contests where id = $1`,
    [id],
  );
  if (!row) return { postUrl: null, closesAt: null, open: false };
  return { postUrl: row.post_url, closesAt: row.closes_at ? new Date(row.closes_at) : null, open: !!row.open };
}

/** Sets the challenge post (null hides the step) and the closing time. */
export async function setContest(q: Q, input: { postUrl: string | null; closesAt: Date | null }, id = CONTEST_ID) {
  await q(
    `insert into early_contests (id, post_url, closes_at, updated_at) values ($1, $2, $3, now())
     on conflict (id) do update set post_url = excluded.post_url, closes_at = excluded.closes_at, updated_at = now()`,
    [id, input.postUrl, input.closesAt ? input.closesAt.toISOString() : null],
  );
}

/**
 * Records one entry, once. Refused while the contest is not open, after it
 * closes, or when this wallet or this X account has an entry already: nothing
 * is replaced.
 */
export async function enterContest(
  q: Q,
  input: { address: string; xId: string; xHandle: string; url: unknown },
  id = CONTEST_ID,
): Promise<Entry> {
  const settings = await contestSettings(q, id);
  if (!settings.postUrl) throw new ContestRefused("This contest is not open yet.", "not_open");
  if (!settings.open) throw new ContestRefused("Entries for this contest are closed.", "closed");
  const url = entryText(input.url);
  const [row] = await q<{ submitted_at: Date | string }>(
    `insert into early_contest_entries (contest, address, x_id, x_handle, url) values ($1, $2, $3, $4, $5)
     on conflict do nothing returning submitted_at`,
    [id, input.address, input.xId, input.xHandle, url],
  );
  if (!row) {
    const mine = await entryOf(q, input.address, id);
    if (mine) throw new ContestRefused("You have already sent your entry. It cannot be changed.", "already");
    throw new ContestRefused("This X account has already sent an entry from another wallet.", "x_taken");
  }
  return { address: input.address, xId: input.xId, xHandle: input.xHandle, url, submittedAt: new Date(row.submitted_at) };
}

export async function entryOf(q: Q, address: string, id = CONTEST_ID): Promise<Entry | null> {
  const [row] = await q<{ x_id: string; x_handle: string; url: string; submitted_at: Date | string }>(
    `select x_id, x_handle, url, submitted_at from early_contest_entries where contest = $1 and address = $2`,
    [id, address],
  );
  return row
    ? { address, xId: row.x_id, xHandle: row.x_handle, url: row.url, submittedAt: new Date(row.submitted_at) }
    : null;
}

/** Every entry, oldest first. */
export async function contestEntries(q: Q, id = CONTEST_ID): Promise<Entry[]> {
  const rows = await q<{ address: string; x_id: string; x_handle: string; url: string; submitted_at: Date | string }>(
    `select address, x_id, x_handle, url, submitted_at from early_contest_entries where contest = $1
      order by submitted_at, address`,
    [id],
  );
  return rows.map((r) => ({
    address: r.address,
    xId: r.x_id,
    xHandle: r.x_handle,
    url: r.url,
    submittedAt: new Date(r.submitted_at),
  }));
}
