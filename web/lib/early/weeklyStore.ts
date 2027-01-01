/**
 * The weekly path's records and its payment (the rules: weekly.ts, the sums:
 * weeklyCalc.ts).
 *
 * Nothing here reads the chain. Which positions were opened, for which fixing
 * and how they ended is sent in (api/early/week/positions) by a job with its
 * own endpoint, so neither the keeper nor the site's reads carry any of it.
 *
 * A week goes through two steps, both safe to repeat and to run twice at once:
 *   worked out  once, in one transaction, when its Friday is over and every
 *               position for it has ended: one row per wallet with its grant.
 *               The rows do not change after that.
 *   paid        wallet by wallet, one transaction each: the grant, the balance
 *               and the row's outcome commit together or not at all. A wallet
 *               the database refuses is left for the next run; the others go on.
 * A friend's week pays its inviter after it has been paid itself.
 * With a reserve for reviews (weekly.ts), a wallet a person clears is paid the
 * pool's share like the others, and the rest out of the reserve of a week that is
 * over (shareReserve, payRest).
 *
 * Between a week's settlement and its working out, a check from outside names
 * the wallets a person should look at (recordCheck). What it looks at is not
 * known here, only a code per wallet. Those are not paid until someone decides.
 * A wallet a list marks for review waits in the same way, week by week, until
 * someone decides on the wallet (standingOf).
 *
 * The team's own wallets (wpTeam.ts) have a row that says so, and nothing else.
 *
 * In shadow the first step is all there is.
 */
import { createHash } from "node:crypto";

import { getAddress } from "viem";

import type { Db, Query } from "./db";
import {
  closesAt,
  dayOf,
  expiryOf,
  inForce,
  isList,
  isSource,
  isWeek,
  LISTS,
  openBy,
  opensAt,
  payout,
  shiftWeek,
  weekAt,
  weeklyRules,
  weeklyTrouble,
  type Payout,
  type Source,
  type WeeklyRules,
} from "./weekly";
import { inTime, isProven, MARKED, placeOf, referralShare, restsOnX, share, totals, UNCHECKED, workOut, type WeekResult, type WeekTotals, type WeekWallet } from "./weeklyCalc";
import { heldFilter } from "./wpHold";
import { creditOnce, lockWpState, stopsEnforced } from "./wpStop";
import { teamAmong, teamFilter } from "./wpTeam";

/**
 * An index, made once. "if not exists" alone locks the table against writes
 * before it looks, at every start of the server, a payment in progress included.
 */
export const index = (name: string, on: string) =>
  `do $$ begin if to_regclass('${name}') is null then create index if not exists ${name} on ${on}; end if; end $$`;

export const WEEKLY_SCHEMA = [
  // Positions as the feed sent them; `ended` is filled in once and never changed.
  `create table if not exists early_week_positions (
    chain_id   integer not null,
    contract   text not null,
    position   text not null,
    address    text not null,
    opened_at  timestamptz not null,
    expiry     timestamptz not null,
    ended      text check (ended in ('settled', 'closed')),
    ended_at   timestamptz,
    created_at timestamptz not null default now(),
    primary key (chain_id, contract, position)
  )`,
  index("early_week_positions_expiry", "early_week_positions (expiry)"),
  index("early_week_positions_address", "early_week_positions (address, expiry)"),
  // Every opening and ending from `since` to `through` has been sent, with no gap.
  `create table if not exists early_week_feed (
    id      integer primary key check (id = 1),
    since   timestamptz not null,
    through timestamptz not null,
    at      timestamptz not null default now()
  )`,
  // A signed-in wallet looked at its own positions on Portfolio: one row a UTC day.
  `create table if not exists early_week_visits (
    address text not null references early_users (address),
    day     text not null,
    at      timestamptz not null default now(),
    primary key (address, day)
  )`,
  `create table if not exists early_week_tasks (
    week       text primary key,
    title      text not null,
    url        text not null,
    question   text not null,
    options    jsonb not null,
    answer     integer not null,
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists early_week_learned (
    address text not null references early_users (address),
    week    text not null,
    at      timestamptz not null default now(),
    primary key (address, week)
  )`,
  // A wallet's standing. `decided`: by a person, which no list changes afterwards.
  // `pay_hold`: what it is granted waits, unpaid, until someone lifts it.
  `create table if not exists early_week_standing (
    address    text primary key,
    state      text not null default 'unproven' check (state in ('proven', 'unproven', 'review')),
    source     text,
    decided    boolean not null default false,
    pay_hold   boolean not null default false,
    -- The last week a person's decision counts for, by its Friday. null: until changed.
    until      text,
    -- The list a wallet let in by a person was proven by, which it goes back to after that week.
    listed     text,
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists early_week_standing_log (
    id      bigint generated always as identity primary key,
    at      timestamptz not null default now(),
    address text not null,
    action  text not null,
    by      text not null,
    note    text
  )`,
  index("early_week_standing_log_address", "early_week_standing_log (address)"),
  // The check of a week: that it was done, and the wallets it asks a person to look at.
  `create table if not exists early_week_checks (
    week text primary key,
    at   timestamptz not null default now()
  )`,
  `create table if not exists early_week_hits (
    week    text not null,
    address text not null,
    code    text not null,
    at      timestamptz not null default now(),
    primary key (week, address)
  )`,
  `create table if not exists early_week_runs (
    mode        text not null check (mode in ('shadow', 'live')),
    week        text not null,
    season      text not null,
    settings    jsonb not null,
    totals      jsonb not null,
    checked     boolean not null,
    worked_out  timestamptz not null default now(),
    approved_at timestamptz,
    approved_by text,
    primary key (mode, week)
  )`,
  // outcome: null until it is dealt with, then paid, blocked, denied, none (nothing was completed) or team.
  // rest: what a cleared wallet is owed over the pool's share it was paid (owed_week, owed_start), while
  // that is paid apart, and rest_week and rest_start what of it has been. open: paid that share for want
  // of a decision, and can still be cleared; due: cleared, and not all paid yet. Neither ends by itself.
  // review: why it waits, or null. Until it is decided nothing is paid; own_week and own_start are
  // what its own fund grants, for a wallet that is cleared. No foreign key to early_users: checking it
  // would lock every wallet of the week until its working out commits, and the site with them.
  `create table if not exists early_week_results (
    mode       text not null,
    week       text not null,
    address    text not null,
    standing   text not null,
    source     text,
    complete   boolean not null,
    option_wp  integer not null,
    visit_wp   integer not null,
    learn_wp   integer not null,
    start_wp   integer not null,
    week_grant integer not null check (week_grant >= 0),
    start_grant integer not null check (start_grant >= 0),
    fund       text not null,
    review     text,
    own_week   integer not null check (own_week >= 0),
    own_start  integer not null check (own_start >= 0),
    decision   text check (decision in ('clear', 'refuse', 'expired')),
    decided_at timestamptz,
    inviter    text,
    inviter_waits boolean not null default false,
    outcome    text check (outcome in ('paid', 'blocked', 'denied', 'none', 'team')),
    week_paid  integer not null default 0 check (week_paid between 0 and greatest(week_grant, own_week)),
    start_paid integer not null default 0 check (start_paid between 0 and greatest(start_grant, own_start)),
    settled_at timestamptz,
    rest       text check (rest in ('open', 'due', 'paid', 'refused', 'blocked', 'team')),
    owed_week  integer not null default 0 check (owed_week >= 0),
    owed_start integer not null default 0 check (owed_start >= 0),
    rest_week  integer not null default 0 check (rest_week between 0 and owed_week),
    rest_start integer not null default 0 check (rest_start between 0 and owed_start),
    attempts   integer not null default 0,
    error      text,
    primary key (mode, week, address),
    foreign key (mode, week) references early_week_runs (mode, week)
  )`,
  index("early_week_results_open", "early_week_results (week) where outcome is null"),
  index("early_week_results_address", "early_week_results (address, mode)"),
  index("early_week_results_inviter", "early_week_results (inviter) where inviter is not null"),
  // The reserve for cleared reviews, shared out once for each week it is of, and what each wallet has of it.
  `create table if not exists early_week_reserves (
    week    text primary key,
    wp      integer not null,
    asked   integer not null,
    granted integer not null check (granted between 0 and wp),
    at      timestamptz not null default now()
  )`,
  `create table if not exists early_week_rests (
    week     text not null,
    address  text not null,
    source   text not null,
    week_wp  integer not null check (week_wp >= 0),
    start_wp integer not null check (start_wp >= 0),
    outcome  text check (outcome in ('paid', 'blocked', 'denied', 'team')),
    at       timestamptz not null default now(),
    settled_at timestamptz,
    primary key (week, address, source)
  )`,
  index("early_week_rests_open", "early_week_rests (week) where outcome is null"),
  // The inviter's part of a friend's paid week: one row per friend and week, whoever runs it.
  `create table if not exists early_week_referrals (
    week     text not null,
    referred text not null references early_users (address),
    inviter  text not null references early_users (address),
    season   text not null,
    base_wp  integer not null,
    wp       integer not null check (wp >= 0),
    outcome  text not null check (outcome in ('paid', 'blocked', 'team')),
    at       timestamptz not null default now(),
    primary key (week, referred)
  )`,
  index("early_week_referrals_inviter", "early_week_referrals (inviter, season)"),
];

/** Why a request was turned down, in words for whoever runs it. */
export class WeekRefused extends Error {}

const ADDRESS = /^0x[0-9a-f]{40}$/;
const lower = (a: unknown) => (typeof a === "string" ? a.trim().toLowerCase() : "");
const at = (sec: number) => new Date(sec * 1000).toISOString();
const seconds = (d: Date | string) => new Date(d).getTime() / 1000;
const words = (v: unknown, min: number, max: number) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length >= min && s.length <= max ? s : null;
};

function need(): WeeklyRules {
  const rules = weeklyRules();
  if (!rules) throw new WeekRefused(weeklyTrouble() ?? "The weekly path is off.");
  return rules;
}

// ---------------------------------------------------------------- positions sent in

export interface Contract {
  chainId: number;
  /** Lowercase. */
  address: string;
}

export interface FeedInput {
  positions: { position: string; address: string; opened: string; expiry: string }[];
  endings: { position: string; ended: "settled" | "closed"; ended_at: string }[];
  /** The stretch of time this call completes, or null when it is not complete yet. */
  read: { from: string; through: string } | null;
}

export const MAX_POSITIONS_PER_CALL = 1000;

/** Reads the feed's call, all or nothing: one malformed row refuses it. */
export function readFeed(raw: unknown, contract: Contract, now = Date.now()): FeedInput {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (lower(r.contract) !== contract.address || r.chainId !== contract.chainId) throw new WeekRefused("Those are positions of another contract.");
  const latest = now / 1000 + 60;
  const time = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 1_700_000_000 ? (v as number) : null);
  const rows = <T>(what: string, list: unknown, read: (x: Record<string, unknown>, id: string, bad: (why: string) => Error) => T): T[] => {
    if (!Array.isArray(list)) throw new WeekRefused(`${what}: not a list.`);
    if (list.length > MAX_POSITIONS_PER_CALL) throw new WeekRefused(`${what}: at most ${MAX_POSITIONS_PER_CALL} at a time.`);
    const seen = new Set<string>();
    return list.map((x, i) => {
      const bad = (why: string) => new WeekRefused(`${what} ${i + 1}: ${why}.`);
      const id = String((x as { id?: unknown } | null)?.id ?? "");
      if (!/^[1-9]\d{0,19}$/.test(id) || seen.has(id)) throw bad("no id, or the same one twice");
      seen.add(id);
      return read(x as Record<string, unknown>, id, bad);
    });
  };
  const positions = rows("positions", r.positions ?? [], (p, position, bad) => {
    const address = lower(p.writer);
    if (!ADDRESS.test(address)) throw bad("not a wallet address");
    const opened = time(p.openedAt);
    const expiry = time(p.expiry);
    if (opened === null || expiry === null || opened > latest || expiry <= opened) throw bad("times out of range");
    return { position, address, opened: at(opened), expiry: at(expiry) };
  });
  const endings = rows("endings", r.endings ?? [], (e, position, bad) => {
    const ended = e.ended;
    if (ended !== "settled" && ended !== "closed") throw bad("unknown ending");
    const endedAt = time(e.endedAt);
    if (endedAt === null || endedAt > latest) throw bad("time out of range");
    return { position, ended: ended as "settled" | "closed", ended_at: at(endedAt) };
  });
  if (r.through === undefined && r.from === undefined) return { positions, endings, read: null };
  const from = time(r.from);
  const through = time(r.through);
  if (from === null || through === null || from > through || through > now / 1000) throw new WeekRefused("The time read is out of range.");
  return { positions, endings, read: { from: at(from), through: at(through) } };
}

/**
 * Keeps what the feed sent, in the caller's transaction. The same again changes
 * nothing. What disagrees with the record, or with the wallet the site itself
 * read for a position, refuses the call, and so does a stretch of time that
 * leaves a gap after the one before it. Endings of positions opened before the
 * feed began are not known here and are passed over.
 */
export async function recordFeed(q: Query, contract: Contract, feed: FeedInput) {
  const key = [contract.chainId, contract.address];
  const sent = `jsonb_to_recordset($3::text::jsonb) as g(position text, address text, opened timestamptz, expiry timestamptz)`;
  const opened = JSON.stringify(feed.positions);
  const added = await q(
    `insert into early_week_positions (chain_id, contract, position, address, opened_at, expiry)
     select $1::int, $2::text, g.position, g.address, g.opened, g.expiry from ${sent} order by g.position
     on conflict do nothing returning position`,
    [...key, opened],
  );
  const gone = `jsonb_to_recordset($3::text::jsonb) as g(position text, ended text, ended_at timestamptz)`;
  const endings = JSON.stringify(feed.endings);
  // Settling reverts before the fixing, and a position can be given up only before it.
  const right = `(g.ended = 'settled') = (g.ended_at >= p.expiry) and g.ended_at >= p.opened_at`;
  const ended = await q(
    `update early_week_positions p set ended = g.ended, ended_at = g.ended_at from ${gone}
      where p.chain_id = $1::int and p.contract = $2::text and p.position = g.position and p.ended is null and ${right} returning p.position`,
    [...key, endings],
  );
  const wrong = [
    ...(await q<{ position: string }>(
      `select g.position from ${sent}
         join early_week_positions p on p.chain_id = $1::int and p.contract = $2::text and p.position = g.position
         left join early_trades t on t.chain_id = $1::int and t.contract = $2::text and t.position = g.position
        where p.address <> g.address or p.opened_at <> g.opened or p.expiry <> g.expiry or t.address <> g.address limit 1`,
      [...key, opened],
    )),
    ...(await q<{ position: string }>(
      `select g.position from ${gone} join early_week_positions p on p.chain_id = $1::int and p.contract = $2::text and p.position = g.position
        where p.ended is distinct from g.ended or not (${right}) limit 1`,
      [...key, endings],
    )),
  ];
  if (wrong.length) throw new WeekRefused(`Position ${wrong[0].position} does not agree with the record.`);
  if (feed.read) {
    await q(`insert into early_week_feed (id, since, through) values (1, $1, $1) on conflict do nothing`, [feed.read.from]);
    const [had] = await q<{ gap: boolean }>(`select through < $1 as gap from early_week_feed where id = 1 for update`, [feed.read.from]);
    if (had.gap) throw new WeekRefused("There is a gap between the last stretch read and this one.");
    await q(
      `update early_week_feed set since = least(since, $1::timestamptz), through = greatest(through, $2::timestamptz), at = now() where id = 1`,
      [feed.read.from, feed.read.through],
    );
  }
  const read = await feedRead(q);
  return { added: added.length, ended: ended.length, through: read ? at(read.through) : null };
}

/** The time the feed has read without a gap, in seconds. */
async function feedRead(q: Query): Promise<{ since: number; through: number } | null> {
  const [f] = await q<{ since: Date; through: Date }>(`select since, through from early_week_feed where id = 1`);
  return f ? { since: seconds(f.since), through: seconds(f.through) } : null;
}

// ---------------------------------------------------------------- where the earlier rules end

/** Kept once it is final; ids only grow, so nothing opened later can move it. */
let boundary: { key: string; last: bigint } | null = null;

/**
 * The last position opened before the weekly path began. `final` once the feed
 * has read past that moment; until then a higher id may still turn out to be an
 * earlier position, and is left for the next count.
 */
export async function earlierPositions(q: Query, contract: Contract, startsAt: number): Promise<{ last: bigint; final: boolean }> {
  const key = `${contract.chainId}:${contract.address}:${startsAt}`;
  if (boundary?.key === key) return { last: boundary.last, final: true };
  // First, so that a feed arriving in between cannot make an incomplete answer look final.
  const read = await feedRead(q);
  const final = !!read && read.since <= startsAt && read.through >= startsAt;
  const [row] = await q<{ last: string | null }>(
    `select greatest(
       (select max(position::numeric) from early_trades where chain_id = $1 and contract = $2 and counted_at < $3),
       (select max(position::numeric) from early_week_positions where chain_id = $1 and contract = $2 and opened_at < $3))::text as last`,
    [contract.chainId, contract.address, at(startsAt)],
  );
  const last = BigInt(row?.last ?? 0);
  if (final) boundary = { key, last };
  return { last, final };
}

/** Tests only. */
export const _forgetBoundary = () => {
  boundary = null;
};

// ---------------------------------------------------------------- the steps

/** Notes that the wallet looked at its own positions today (UTC, by the database's clock). Once a day. */
export async function recordVisit(q: Query, address: string): Promise<boolean> {
  const rules = weeklyRules();
  if (!rules || Date.now() / 1000 < rules.startsAt) return false;
  await q(
    `insert into early_week_visits (address, day)
     select address, to_char(now() at time zone 'utc', 'YYYY-MM-DD') from early_users where address = $1
     on conflict do nothing`,
    [lower(address)],
  );
  return true;
}

export interface WeekTask {
  week: string;
  title: string;
  url: string;
  question: string;
  options: string[];
  answer: number;
}

export async function setTask(q: Query, raw: Record<string, unknown>): Promise<WeekTask> {
  const week = raw.week;
  if (!isWeek(week)) throw new WeekRefused("The week is its Friday, YYYY-MM-DD.");
  const title = words(raw.title, 3, 120);
  const question = words(raw.question, 3, 300);
  if (!title || !question) throw new WeekRefused("Give the task a title and a question.");
  let url: URL | null = null;
  try {
    url = new URL(String(raw.url ?? ""));
  } catch {
    // refused below
  }
  if (url?.protocol !== "https:") throw new WeekRefused("The task needs an https link.");
  const options = Array.isArray(raw.options) ? raw.options.map((o) => words(o, 1, 200)) : [];
  if (options.length < 2 || options.length > 6 || options.some((o) => o === null)) throw new WeekRefused("Give 2 to 6 answers to choose from.");
  const answer = raw.answer;
  if (!Number.isInteger(answer) || (answer as number) < 0 || (answer as number) >= options.length) throw new WeekRefused("Say which answer is right.");
  await q(
    `insert into early_week_tasks (week, title, url, question, options, answer) values ($1, $2, $3, $4, $5::text::jsonb, $6)
     on conflict (week) do update set title = excluded.title, url = excluded.url, question = excluded.question,
       options = excluded.options, answer = excluded.answer, updated_at = now()`,
    [week, title, url.href, question, JSON.stringify(options), answer],
  );
  return { week, title, url: url.href, question, options: options as string[], answer: answer as number };
}

export type LearnOutcome = "done" | "wrong" | "none";

/** This week's task, answered. A wrong answer is said at once and can be tried again. */
export async function learn(q: Query, address: string, answer: unknown, now = Date.now()): Promise<LearnOutcome> {
  const week = weekAt(now / 1000);
  const [task] = await q<{ answer: number }>(`select answer from early_week_tasks where week = $1`, [week]);
  if (!task) return "none";
  if (answer !== task.answer) return "wrong";
  await q(
    `insert into early_week_learned (address, week) select address, $2 from early_users where address = $1 on conflict do nothing`,
    [lower(address), week],
  );
  return "done";
}

// ---------------------------------------------------------------- a wallet's standing

const log = (q: Query, addresses: string[], action: string, by: string, note: string | null) =>
  q(`insert into early_week_standing_log (address, action, by, note) select a, $2, $3, $4 from unnest($1::text[]) as a`, [addresses, action, by, note]);

const who = (v: unknown) => {
  const by = words(v, 2, 60);
  if (!by) throw new WeekRefused("Say who is asking (2 to 60 characters).");
  return by;
};
const why = (v: unknown) => {
  const note = words(v, 3, 500);
  if (!note) throw new WeekRefused("Give the reason (3 to 500 characters).");
  return note;
};

export const MAX_LISTED = 1000;
const LOCK = 7240121;
/** Lists that were closed when the weekly path began to pay: whoever comes later is let in by a person, within that limit. */
const CLOSED: readonly Source[] = ["x_list", "path_b", "early"];

/**
 * Takes in a reviewed list: wallets proven by a source, or marked for review.
 * What a person decided stays. A mark for review is taken over a listing, never
 * the other way round, so a marked wallet is proven by a person or not at all.
 * On two lists the order of LISTS decides, not the order they came in. Once a week
 * has been approved to be paid, nobody can be added to a closed list. A list with
 * one of the team's own wallets on it is refused.
 */
export async function listStanding(q: Query, raw: Record<string, unknown>) {
  const by = who(raw.by);
  const note = why(raw.note);
  const source = raw.source;
  if (!isList(source)) throw new WeekRefused("Name the source of the list.");
  const state = raw.state;
  if (state !== "proven" && state !== "review") throw new WeekRefused("The list is of proven wallets, or of wallets to review.");
  const all = Array.isArray(raw.wallets) ? raw.wallets.map(lower) : [];
  if (!all.length || all.length > MAX_LISTED) throw new WeekRefused(`Give 1 to ${MAX_LISTED} wallets.`);
  if (!all.every((a) => ADDRESS.test(a))) throw new WeekRefused("Something in the list is not a wallet address.");
  const wallets = [...new Set(all)].sort();
  const team = await teamAmong(q, wallets);
  if (team.size) throw new WeekRefused(`${team.size} of these are the team's own. Take them out of the list.`);
  if (CLOSED.includes(source)) {
    await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
    const [more] = await q<{ n: number }>(
      `select count(*)::int as n from unnest($1::text[]) as a
        where exists (select 1 from early_week_runs where mode = 'live' and approved_at is not null)
          and not exists (select 1 from early_week_standing s where s.address = a and $2 in (s.source, s.listed))`,
      [wallets, source],
    );
    if (more.n) throw new WeekRefused(`${source} is closed since the first week was approved, and ${more.n} of these are not on it. Let them in one by one, as manual.`);
  }
  const changed = await q<{ address: string }>(
    `insert into early_week_standing as had (address, state, source) select a, $2, $3 from unnest($1::text[]) as a
     on conflict (address) do update set state = excluded.state, source = excluded.source, updated_at = now()
       where not had.decided and (
         (had.state <> excluded.state and (excluded.state = 'review' or had.state = 'unproven'))
         or (had.state = 'proven' and excluded.state = 'proven' and array_position($4::text[], excluded.source) > array_position($4::text[], had.source)))
     returning address`,
    [wallets, state, source, [...LISTS]],
  );
  if (changed.length) await log(q, changed.map((r) => r.address), `${state}:${source}`, by, note);
  return { given: wallets.length, changed: changed.length, kept: wallets.length - changed.length };
}

const ONE = ["decide", "hold", "lift", "deny"] as const;

/** On record for a wallet that was let in, and for nothing else: what the month's limit is counted by. */
const LET_IN = "decide:proven:manual:new";

/**
 * Room for one more let in by a person this UTC month, or the reason there is none.
 * Counted from the log, which only grows, so taking somebody out again gives no
 * place back. The caller holds the lock, so two at once cannot both have the last place.
 */
async function letIn(q: Query, address: string): Promise<void> {
  const settings = payout();
  if (typeof settings === "string") throw new WeekRefused(settings);
  if (settings.manualMonth === null) throw new WeekRefused("Nobody can be let in by hand: EARLY_WEEKLY_MANUAL_MONTH is none.");
  const month = `date_trunc('month', now() at time zone 'utc')`;
  const [m] = await q<{ n: number; mine: boolean; next: string }>(
    `select count(distinct address)::int as n, coalesce(bool_or(address = $2), false) as mine, to_char(${month} + interval '1 month', 'YYYY-MM-DD') as next
       from early_week_standing_log where action like $1 || '%' and at >= ${month} at time zone 'utc'`,
    [LET_IN, address],
  );
  if (!m.mine && m.n >= settings.manualMonth) {
    throw new WeekRefused(`${m.n} wallets have been let in this month, and ${settings.manualMonth} is the most (EARLY_WEEKLY_MANUAL_MONTH). The next can be from ${m.next}, 00:00 UTC.`);
  }
}

/**
 * One wallet, by a person: `decide` its standing (up to a last week, if one is
 * given; from the next on it stands as it would without a decision), `hold` what it is granted
 * until `lift`, or `deny` every grant of its that is still unpaid.
 *
 * Proven by a person is `manual`, always up to a last week and only so many a month
 * (letIn). A list's own name can be given only to a wallet that is on it, so nobody
 * comes to be paid in full any other way.
 *
 * A wallet marked for review: the word on it settles the weeks that waited for that
 * alone. Proven, they are cleared; unproven, they are paid the pool's share and no more.
 */
export async function standingOf(q: Query, raw: Record<string, unknown>) {
  const address = lower(raw.address);
  if (!ADDRESS.test(address)) throw new WeekRefused("That is not a wallet address.");
  const action = raw.action;
  if (action !== undefined) {
    if (!ONE.includes(action as "hold")) throw new WeekRefused("Unknown action.");
    const by = who(raw.by);
    const note = why(raw.note);
    let said = String(action);
    if (action === "decide") {
      const state = raw.state;
      if (state !== "proven" && state !== "unproven" && state !== "review") throw new WeekRefused("Decide proven, unproven or review.");
      if (raw.source !== undefined && raw.source !== "manual" && !isList(raw.source)) throw new WeekRefused("Unknown source.");
      const until = raw.until;
      if (until !== undefined && (!isWeek(until) || state !== "proven" || closesAt(until) <= Date.now() / 1000)) throw new WeekRefused("The last week is a Friday to come, YYYY-MM-DD, of a wallet decided as proven.");
      if ((await teamAmong(q, [address])).size) throw new WeekRefused("That is one of the team's own wallets.");
      await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
      const [had] = await q<{ state: string; source: string | null; listed: string | null; stands: boolean }>(
        `select state, source, listed, until is null or until >= $2 as stands from early_week_standing where address = $1 for update`,
        [address, weekAt(Date.now() / 1000)],
      );
      // The source stays with the wallet, and its weekly limit with it, unless another is given.
      const list = had?.source === "manual" ? had.listed : (had?.source ?? null);
      const source = String(raw.source ?? had?.source ?? "manual");
      if (source !== "manual" && source !== list) throw new WeekRefused(`The wallet is not on ${source}. A person lets it in as manual.`);
      const fresh = state === "proven" && source === "manual" && !(had?.state === "proven" && had.source === "manual" && had.stands);
      if (state === "proven" && source === "manual" && until === undefined) throw new WeekRefused("Say the last week it is let in for (until), a Friday.");
      if (fresh) await letIn(q, address);
      await q(
        `insert into early_week_standing (address, state, source, decided, until, listed) values ($1, $2, $3, true, $4, $5)
         on conflict (address) do update set state = excluded.state, source = excluded.source, decided = true, until = excluded.until, listed = excluded.listed, updated_at = now()`,
        // One a person has set aside (unproven, review) has no list to go back to.
        [address, state, source, until ?? null, source === "manual" && (had?.source === "manual" || had?.state === "proven") ? list : null],
      );
      if (had?.state === "review" && state !== "review") await settleMarked(q, address, state === "proven", { by, note });
      said = `${fresh ? LET_IN : `decide:${state}:${source}`}${until ? `:until:${until}` : ""}`;
    } else if (action === "deny") {
      const rows = await q(
        `update early_week_results set outcome = 'denied', settled_at = now()
          where mode = 'live' and address = $1 and outcome is null returning week`,
        [address],
      );
      const rests = await q(`update early_week_results set rest = 'refused', inviter = case when rest = 'due' then inviter end where mode = 'live' and address = $1 and rest in ('open', 'due') returning week`, [address]);
      await q(`update early_week_rests set outcome = 'denied', settled_at = now() where address = $1 and outcome is null`, [address]);
      said = `deny:${rows.length + rests.length}`;
    } else {
      await q(
        `insert into early_week_standing (address, pay_hold) values ($1, $2)
         on conflict (address) do update set pay_hold = excluded.pay_hold, updated_at = now()`,
        [address, action === "hold"],
      );
    }
    await log(q, [address], said, by, note);
  }
  const [row] = await q<{ state: string; source: string | null; decided: boolean; pay_hold: boolean; until: string | null }>(
    `select state, source, decided, pay_hold, until from early_week_standing where address = $1`,
    [address],
  );
  const weeks = await q(
    `select mode, week, standing, source, fund, complete, week_grant, start_grant, review, own_week, own_start, decision, outcome, week_paid, start_paid, rest, owed_week, owed_start, rest_week, rest_start, error
       from early_week_results where address = $1 order by week, mode`,
    [address],
  );
  const history = await q<{ at: Date }>(`select at, action, by, note from early_week_standing_log where address = $1 order by id`, [address]);
  return {
    address: getAddress(address),
    state: row?.state ?? "unproven",
    source: row?.source ?? null,
    decided: row?.decided ?? false,
    payHold: row?.pay_hold ?? false,
    until: row?.until ?? null,
    weeks,
    log: history.map((h) => ({ ...h, at: new Date(h.at).toISOString() })),
  };
}

// ---------------------------------------------------------------- the check, and what waits for a person

export const MAX_HITS = 1000;

/**
 * What the check says about a week: { week, hits: [{ address, code }], done }.
 * Hits can come in several calls; `done` with the last says it covered the week.
 * Once the week has been worked out without it, it still settles the wallets
 * that waited for it: the ones it does not name are cleared. The others have
 * been dealt with by then, and a name among them is only counted (`late`).
 */
export async function recordCheck(q: Query, raw: Record<string, unknown>) {
  const week = raw.week;
  if (!isWeek(week)) throw new WeekRefused("The week is its Friday, YYYY-MM-DD.");
  if (raw.done === true && Date.now() / 1000 < expiryOf(week)) throw new WeekRefused("That week has not settled yet.");
  const list = raw.hits ?? [];
  if (!Array.isArray(list) || list.length > MAX_HITS) throw new WeekRefused(`Give a list of at most ${MAX_HITS} hits.`);
  const hits = new Map<string, string>();
  for (const h of list as Record<string, unknown>[]) {
    const address = lower(h?.address);
    const code = h?.code;
    if (!ADDRESS.test(address) || typeof code !== "string" || !/^[a-z0-9_-]{1,24}$/.test(code) || code === UNCHECKED || code === MARKED) {
      throw new WeekRefused("A hit is a wallet address and a short code.");
    }
    hits.set(address, code);
  }
  // With working out, so a week never sees half of a check.
  await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
  if ((await q(`select 1 from early_week_checks where week = $1`, [week])).length) throw new WeekRefused("The check of that week is already done.");
  const added = await q(
    `insert into early_week_hits (week, address, code) select $1::text, g.address, g.code
       from jsonb_to_recordset($2::text::jsonb) as g(address text, code text) order by g.address
     on conflict (week, address) do update set code = excluded.code returning address`,
    [week, JSON.stringify([...hits].map(([address, code]) => ({ address, code })))],
  );
  const out = { hits: added.length, done: raw.done === true, cleared: 0, late: 0 };
  if (!out.done) return out;
  await q(`insert into early_week_checks (week) values ($1)`, [week]);
  await q(
    `update early_week_results r set review = h.code from early_week_hits h
      where r.week = $1 and h.week = r.week and h.address = r.address and r.review = any($2::text[]) and r.decision is null and r.outcome is null`,
    [week, [UNCHECKED, MARKED]],
  );
  out.cleared = (
    await q(
      `update early_week_results set decision = 'clear', decided_at = now()
        where week = $1 and review = $2 and decision is null and outcome is null returning address`,
      [week, UNCHECKED],
    )
  ).length;
  const [late] = await q<{ n: number }>(
    `select count(*)::int as n from early_week_results r join early_week_hits h on h.week = r.week and h.address = r.address
      where r.mode = 'live' and r.week = $1 and r.complete and r.review is null`,
    [week],
  );
  out.late = late.n;
  return out;
}

/**
 * A person's word on wallets in review: { week, wallets, action: clear | refuse }.
 * Cleared, a wallet is paid what its own fund grants; refused, nothing. One that
 * was paid the pool's share for want of a decision can still be decided, however
 * long it has waited: cleared, it is paid the difference; refused, no more.
 */
export async function decideReview(q: Query, raw: Record<string, unknown>) {
  const { week, action } = raw;
  if (!isWeek(week)) throw new WeekRefused("The week is its Friday, YYYY-MM-DD.");
  if (action !== "clear" && action !== "refuse") throw new WeekRefused("Clear or refuse.");
  const by = who(raw.by);
  const note = why(raw.note);
  const wallets = Array.isArray(raw.wallets) ? [...new Set(raw.wallets.map(lower))].sort() : [];
  if (!wallets.length || wallets.length > MAX_LISTED || !wallets.every((a) => ADDRESS.test(a))) throw new WeekRefused(`Give 1 to ${MAX_LISTED} wallet addresses.`);
  const rows = await q<{ address: string }>(
    `update early_week_results set decision = $3, decided_at = now(),
            outcome = case when $3 = 'refuse' then 'denied' end, settled_at = case when $3 = 'refuse' then now() end
      where mode = 'live' and week = $1 and address = any($2::text[]) and review is not null and decision is null and outcome is null
      returning address`,
    [week, wallets, action],
  );
  const late = await q<{ address: string; owed_week: number; owed_start: number; reserved: boolean }>(
    `update early_week_results r set decision = $3, decided_at = now(), inviter = case when $3 = 'clear' then r.inviter end,
            rest = case when $3 = 'refuse' then 'refused' when r.owed_week + r.owed_start > 0 then 'due' else 'paid' end
       from early_week_runs w
      where r.mode = 'live' and r.week = $1 and r.address = any($2::text[]) and r.rest = 'open'
        and w.mode = r.mode and w.week = r.week
      returning r.address, r.owed_week, r.owed_start, ${RESERVED} as reserved`,
    [week, wallets, action],
  );
  // Of a source with no limit, or whose limit kept its part: nothing to wait for.
  const own = action === "clear" ? late.filter((r) => !r.reserved && r.owed_week + r.owed_start > 0) : [];
  if (own.length) {
    await q(
      `insert into early_week_rests (week, address, source, week_wp, start_wp)
       select $1, g.address, 'own', g.owed_week, g.owed_start from jsonb_to_recordset($2::text::jsonb) as g(address text, owed_week int, owed_start int)`,
      [week, JSON.stringify(own)],
    );
  }
  const decided = [...rows, ...late].map((r) => r.address);
  if (decided.length) await log(q, decided, `review:${action}:${week}`, by, note);
  return { given: wallets.length, decided: decided.length };
}

/** The weeks that wait only because the wallet was marked, once a person has said what it is. */
async function settleMarked(q: Query, address: string, proven: boolean, who: { by: string; note: string }) {
  const waits = `mode = 'live' and address = $1 and review = $2`;
  if (!proven) {
    await q(
      `update early_week_results set own_week = week_grant, own_start = start_grant, inviter = null, decision = 'clear', decided_at = now()
        where ${waits} and decision is null and outcome is null`,
      [address, MARKED],
    );
    await q(`update early_week_results set rest = 'refused', inviter = null, decided_at = now() where ${waits} and rest = 'open'`, [address, MARKED]);
    return;
  }
  const weeks = await q<{ week: string }>(`select week from early_week_results where ${waits} and (rest = 'open' or (decision is null and outcome is null)) order by week`, [address, MARKED]);
  for (const { week } of weeks) await decideReview(q, { week, wallets: [address], action: "clear", ...who });
}

/** Worked out with a reserve, and its source has a limit: what it is owed over the pool's share is the reserve's. */
const RESERVED = `(w.settings->>'reviewReserve' is not null and w.settings->'caps'->>r.fund is not null)`;

/** A result that can be paid now; $n: the days after which an undecided review pays the pool's share, or null. */
const READY = (n: number) =>
  `(r.review is null or r.decision = 'clear' or (r.decision is null and w.worked_out < now() - $${n}::float8 * interval '1 day'))`;

// ---------------------------------------------------------------- working a week out

/**
 * Of these wallets, those that were credited the first position's WP under the
 * earlier rules (the step `testnet` with WP on it, or its WP still waiting for
 * their day's check): the start bonus is the same thing under another name, and
 * nobody gets both. A step on record at 0 WP brought nothing and does not count.
 * `before`: in shadow the earlier rules go on paying beside it, so only what they
 * paid until the first week compared with them counts there.
 */
export async function hadStart(q: Query, addresses: string[], before: number | null = null): Promise<Set<string>> {
  const rows = await q<{ address: string }>(
    `select address from early_quests
      where address = any($1::text[]) and quest = 'testnet' and points > 0 and ($2::timestamptz is null or done_at < $2::timestamptz)
     union
     select address from early_wp_pending
      where address = any($1::text[]) and settled_at is null and ($2::timestamptz is null or opened_at < $2::timestamptz)`,
    [addresses, before === null ? null : at(before)],
  );
  return new Set(rows.map((r) => r.address));
}

/** The other way round: the start bonus has been paid, so a position from before the weekly path counted late brings no first-position WP. */
export const startPaid = async (q: Query, address: string) =>
  (await q(`select 1 from early_quests where address = $1 and (quest = 'week-start' or quest like 'week-start:%') and points > 0`, [address])).length > 0;

/** Everything a week still waits for before it can be worked out. Empty: ready. */
async function missing(q: Query, rules: WeeklyRules, week: string, contract: Contract, now: number): Promise<string[]> {
  const out: string[] = [];
  if (now / 1000 < closesAt(week)) return [`${week} is not over before ${at(closesAt(week))}.`];
  const read = await feedRead(q);
  if (!read || read.since > rules.startsAt) out.push(`Positions have not been read from the start, ${at(rules.startsAt)}.`);
  else if (read.through < expiryOf(week)) out.push(`Positions have been read up to ${at(read.through)}, not past the fixing.`);
  const [open] = await q<{ n: number }>(
    `select count(*)::int as n from early_week_positions p join early_users u on u.address = p.address
      where p.chain_id = $1 and p.contract = $2 and p.expiry = $3 and p.opened_at >= $4 and p.ended is null`,
    [contract.chainId, contract.address, at(expiryOf(week)), at(rules.startsAt)],
  );
  if (open.n) out.push(`${open.n} positions for it have not been settled, or not been read as settled.`);
  if (stopsEnforced()) {
    const [c] = await q<{ through: Date }>(`select through from early_wp_checked where id = 1`);
    if (!c || seconds(c.through) < expiryOf(week)) out.push("The review of new positions has not passed the fixing.");
  }
  if (week > rules.from) {
    const last = shiftWeek(week, -1);
    const [run] = await q<{ approved: boolean }>(`select approved_at is not null as approved from early_week_runs where mode = $1 and week = $2`, [rules.mode, last]);
    if (!run) out.push(`${last} has not been worked out.`);
    else if (rules.mode === "live") {
      // Which of last week's count as completed is known only once each has been dealt with, or tried.
      const [left] = await q<{ n: number }>(
        `select count(*)::int as n from early_week_results r left join early_week_standing s on s.address = r.address
          where r.mode = 'live' and r.week = $1 and r.outcome is null and r.attempts = 0 and not coalesce(s.pay_hold, false)
            and (r.review is null or r.decision = 'clear')`,
        [last],
      );
      if (!run.approved) out.push(`${last} has not been approved.`);
      else if (left.n) out.push(`${left.n} wallets of ${last} have not been paid yet.`);
    }
  }
  return out;
}

async function readWeek(q: Query, rules: WeeklyRules, pay: Payout, week: string, contract: Contract) {
  const held = await heldFilter(q, "u.address");
  const team = (await teamFilter(q, "u.address")) ?? "false";
  // Live, a position that has earned under the earlier rules (a late switch) does not earn here as well.
  const positions = await q<{ address: string; opened: string | number; ended: "settled" | "closed" | null }>(
    `select p.address, extract(epoch from p.opened_at)::float8 as opened, p.ended
       from early_week_positions p join early_users u on u.address = p.address
       left join early_trades t on t.chain_id = p.chain_id and t.contract = p.contract and t.position = p.position
      where p.chain_id = $1 and p.contract = $2 and p.expiry = $3 and p.opened_at >= $4
        and ($5::boolean or t.credited is not true)`,
    [contract.chainId, contract.address, at(expiryOf(week)), at(rules.startsAt), rules.mode === "shadow"],
  );
  const by = new Map<string, WeekWallet>();
  for (const p of positions) {
    const w = by.get(p.address) ?? { address: p.address, positions: [], visits: [], learned: false, team: false, blocked: false, standing: "unproven", source: null, oldX: false, joined: "", before: 0, hadStart: false, hit: null };
    by.set(p.address, { ...w, positions: [...w.positions, { openedAt: Number(p.opened), ended: p.ended }] });
  }
  const addresses = [...by.keys()];
  const [check] = await q<{ at: Date }>(`select at from early_week_checks where week = $1`, [week]);
  const people = await q<{
    address: string;
    referred_by: string | null;
    joined: string | number;
    team: boolean;
    free: boolean;
    stopped: boolean;
    old_x: boolean;
    state: WeekWallet["standing"] | null;
    source: string | null;
  }>(
    `select u.address, u.referred_by, extract(epoch from u.joined_at)::float8 as joined, ${team} as team, ${held} as free,
            exists (select 1 from early_wp_stops s where s.address = u.address and s.released_at is null) as stopped,
            -- One linked after the week's check was not looked at by it: this week it is paid as without one.
            coalesce(u.x_id is not null and u.x_created_at < $2::timestamptz and u.x_snapshot_at <= coalesce($3::timestamptz, 'infinity'), false) as old_x,
            -- After the last week of a person's decision, the list it was on before it.
            case when s.until is null or s.until >= $4 then s.state when s.listed is not null then 'proven' end as state,
            case when s.until is null or s.until >= $4 then s.source else s.listed end as source
       from early_users u left join early_week_standing s on s.address = u.address
      where u.address = any($1::text[])
         or u.address in (select referred_by from early_users where address = any($1::text[]))`,
    [addresses, pay.xBefore === null ? null : at(pay.xBefore), check ? new Date(check.at).toISOString() : null, week],
  );
  const before = new Map<string, number>();
  for (const b of await q<{ address: string; n: number }>(
    `select address, count(*)::int as n from early_week_results
      where mode = $1 and week >= $2 and week < $3 and complete and (outcome is null or outcome = 'paid') group by address`,
    [rules.mode, rules.from, week],
  )) before.set(b.address, b.n);
  // A row with no source says only that its pay is held: the wallet stands as it would without one.
  const known = new Map(
    people.map((p) => {
      const source = isSource(p.source) ? p.source : null;
      return [p.address, { ...p, source, standing: (source && p.state) || ("unproven" as const), oldX: p.old_x, before: before.get(p.address) ?? 0 }];
    }),
  );
  for (const [address, w] of by) {
    const p = known.get(address)!;
    by.set(address, { ...w, team: p.team, standing: p.standing, source: p.source, oldX: p.oldX, before: p.before, joined: weekAt(Number(p.joined)), blocked: !p.free || (stopsEnforced() && p.stopped) });
  }
  const started = await hadStart(q, addresses, rules.mode === "shadow" ? rules.comparedAt : null);
  const hits = new Set<string>();
  const set = (address: string, more: (w: WeekWallet) => Partial<WeekWallet>) => {
    const w = by.get(address);
    if (w) by.set(address, { ...w, ...more(w) });
  };
  for (const a of started) set(a, () => ({ hadStart: true }));
  for (const v of await q<{ address: string; day: string }>(
    `select address, day from early_week_visits where day between $1 and $2`,
    [dayOf(opensAt(week)), week],
  )) set(v.address, (w) => ({ visits: [...w.visits, v.day] }));
  for (const l of await q<{ address: string }>(`select address from early_week_learned where week = $1`, [week])) set(l.address, () => ({ learned: true }));
  for (const h of await q<{ address: string; code: string }>(`select address, code from early_week_hits where week = $1`, [week])) {
    hits.add(h.address);
    set(h.address, () => ({ hit: h.code }));
  }

  const rows = workOut(week, [...by.values()], pay, !!check);
  /** The inviter is owed a part when both are proven. Decided now, with the rest. */
  const inviter = (r: WeekResult) => {
    const by = known.get(r.address)?.referred_by;
    const p = by && by !== r.address ? known.get(by) : undefined;
    const place = p && placeOf(p, pay.caps);
    const owed = !!place && r.complete && isProven(r.fund) && isProven(place.fund);
    // One that rests on an X account waits for the check, and one the check names or a list marks for a person: like its own week.
    return { inviter: owed ? p!.address : null, inviter_waits: owed && (restsOnX(place.source) || place.standing === "review" || hits.has(p!.address)) };
  };
  return { rows, inviter, checked: !!check };
}

const CHUNK = 2000;

const print = (addresses: string[]) => createHash("sha256").update(addresses.join(",")).digest("hex");
export type ListsUsed = Record<string, { wallets: number; review: number; fingerprint: string; reviewPrint?: string }>;

/**
 * What was on each list, so a week's record says which lists it was worked out
 * with: how many are proven by it and how many marked for review, and the SHA-256
 * of the addresses of each, sorted, with commas between. The team's own are on none.
 */
async function listsUsed(q: Query, week: string): Promise<ListsUsed> {
  const team = await teamFilter(q, "address");
  const rows = await q<{ address: string; source: string; state: string }>(
    `select address, source, state from (
       select address, case when until is null or until >= $1 then source else listed end as source, case when until is null or until >= $1 then state else 'proven' end as state
         from early_week_standing) s
      where source is not null and state <> 'unproven'${team ? ` and not ${team}` : ""} order by address collate "C"`,
    [week],
  );
  return Object.fromEntries(
    [...new Set(rows.map((r) => r.source))].sort().map((source) => {
      const of = (state: string) => rows.filter((r) => r.source === source && r.state === state).map((r) => r.address);
      const review = of("review");
      return [source, { wallets: of("proven").length, review: review.length, fingerprint: print(of("proven")), ...(review.length ? { reviewPrint: print(review) } : {}) }];
    }),
  );
}

/** The team's own wallets that have an account, as they were left out of the week. null: nothing marks them (wpTeam.ts). */
async function teamLeftOut(q: Query): Promise<{ wallets: number; fingerprint: string } | null> {
  const team = await teamFilter(q, "address");
  if (!team) return null;
  const rows = await q<{ address: string }>(`select address from early_users where ${team} order by address collate "C"`);
  return { wallets: rows.length, fingerprint: print(rows.map((r) => r.address)) };
}

/** Works a week out and keeps it, once. In shadow it is worked out anew each time. */
async function keepWeek(q: Query, rules: WeeklyRules, pay: Payout, week: string, contract: Contract): Promise<{ totals: WeekTotals; fresh: boolean }> {
  const [had] = await q<{ totals: WeekTotals }>(`select totals from early_week_runs where mode = $1 and week = $2`, [rules.mode, week]);
  if (had && rules.mode === "live") return { totals: had.totals, fresh: false };
  if (had) await dropWeek(q, "shadow", week);
  const { rows, inviter, checked } = await readWeek(q, rules, pay, week, contract);
  const sum = totals(rows);
  const auto = rules.mode === "live" && !pay.approval;
  const settings = { ...pay, from: rules.from, inForce: inForce(rules, pay), lists: await listsUsed(q, week), team: await teamLeftOut(q) };
  await q(
    `insert into early_week_runs (mode, week, season, settings, totals, checked, approved_at, approved_by)
     values ($1, $2, $3, $4::text::jsonb, $5::text::jsonb, $7::boolean, case when $6::boolean then now() end, case when $6::boolean then 'settings' end)`,
    [rules.mode, week, pay.season, JSON.stringify(settings), JSON.stringify(sum), auto, checked],
  );
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK).map((r) => ({
      address: r.address,
      standing: r.standing,
      source: r.source,
      complete: r.complete,
      option_wp: r.option,
      visit_wp: r.visit,
      learn_wp: r.learn,
      start_wp: r.start,
      week_grant: r.week,
      start_grant: r.bonus,
      fund: r.fund,
      review: r.review,
      own_week: r.ownWeek,
      own_start: r.ownBonus,
      ...inviter(r),
      outcome: r.complete ? null : r.standing === "team" ? "team" : r.blocked ? "blocked" : "none",
    }));
    await q(
      `insert into early_week_results (mode, week, address, standing, source, complete, option_wp, visit_wp, learn_wp, start_wp, week_grant, start_grant,
         fund, review, own_week, own_start, inviter, inviter_waits, outcome)
       select $1, $2, g.* from jsonb_to_recordset($3::text::jsonb) as g(address text, standing text, source text, complete boolean, option_wp int,
         visit_wp int, learn_wp int, start_wp int, week_grant int, start_grant int,
         fund text, review text, own_week int, own_start int, inviter text, inviter_waits boolean, outcome text)`,
      [rules.mode, week, JSON.stringify(part)],
    );
  }
  return { totals: sum, fresh: true };
}

async function dropWeek(q: Query, mode: string, week: string) {
  await q(`delete from early_week_results where mode = $1 and week = $2`, [mode, week]);
  await q(`delete from early_week_runs where mode = $1 and week = $2`, [mode, week]);
}

/** Rolls a preview back: it counts exactly what keeping it would, and leaves nothing. */
class Preview extends Error {}

// ---------------------------------------------------------------- paying

interface Paid {
  outcome: "paid" | "blocked" | "team";
  /** WP added. */
  wp: number;
}

/** One wallet's week, in its own transaction. Null: nothing to do (dealt with meanwhile, on hold, in review, or not approved). */
async function payWallet(q: Query, week: string, address: string, reviewDays: number | null): Promise<Paid | null> {
  // Before any row lock (wpStop.ts, lock order).
  const [wp] = await lockWpState(q, address);
  const [run] = await q<{ ok: boolean }>(`select approved_at is not null as ok from early_week_runs where mode = 'live' and week = $1 for share`, [week]);
  if (!run?.ok) return null;
  const [row] = await q<{ week_grant: number; start_grant: number; own_week: number; own_start: number; review: string | null; decision: string | null; reserved: boolean }>(
    `select r.week_grant, r.start_grant, r.own_week, r.own_start, r.review, r.decision,
            r.review is not null and ${RESERVED} as reserved
       from early_week_results r join early_week_runs w on w.mode = r.mode and w.week = r.week
      where r.mode = 'live' and r.week = $1 and r.address = $2 and r.outcome is null and ${READY(3)} for update of r`,
    [week, address, reviewDays],
  );
  if (!row) return null;
  if ((await q(`select 1 from early_week_standing where address = $1 and pay_hold`, [address])).length) return null;
  const end = async (outcome: Paid["outcome"], weekPaid: number, startPaid: number): Promise<Paid> => {
    await q(
      `update early_week_results set outcome = $3, week_paid = $4, start_paid = $5, settled_at = now(), error = null
        where mode = 'live' and week = $1 and address = $2`,
      [week, address, outcome, weekPaid, startPaid],
    );
    return { outcome, wp: weekPaid + startPaid };
  };
  // Said to be the team's own since the week was worked out.
  if ((await teamAmong(q, [address])).size) return end("team", 0, 0);
  // Stopped or held by now: it earns nothing for this week, then or after a release.
  if (wp.blocked) return end("blocked", 0, 0);
  // The step's own key (early_quests) is a second lock on each amount: one a week, and the bonus once ever.
  const credit = async (quest: string, points: number) =>
    points > 0 && (await creditOnce(q, { address, quest, points, detail: `week ${week}` }, wp)) === "credited" ? points : 0;
  // Cleared: its own fund's grant, or the pool's where that is more. Nobody decided in time: the
  // pool's, as for any unproven wallet, and the rest, its inviter's part with it, once it is cleared.
  const more = row.decision === "clear" && row.own_week + row.own_start > row.week_grant + row.start_grant;
  const own = more && !row.reserved;
  const expired = row.review !== null && row.decision === null;
  if (expired) {
    await q(`update early_week_results set decision = 'expired', decided_at = now() where mode = 'live' and week = $1 and address = $2`, [week, address]);
  }
  const weekPaid = await credit(`week:${week}`, own ? row.own_week : row.week_grant);
  // Again here: a position from before the weekly path may have been counted since the week was worked out.
  const had = (await hadStart(q, [address])).size > 0;
  const start = had ? 0 : await credit("week-start", own ? row.own_start : row.start_grant);
  if (expired || (more && row.reserved)) {
    await q(`update early_week_results set rest = $5, owed_week = $3, owed_start = $4 where mode = 'live' and week = $1 and address = $2`, [
      week, address, Math.max(0, row.own_week - row.week_grant), had ? 0 : Math.max(0, row.own_start - row.start_grant), expired ? "open" : "due",
    ]);
  }
  return end("paid", weekPaid, start);
}

// ---------------------------------------------------------------- what a cleared wallet is owed over the pool's share

/**
 * Shares the reserve of each week that is over between those owed something and
 * cleared by its end. Those cleared in an earlier week come first, week by week, so
 * nobody who waits is passed; within one week it is in proportion when it is short.
 * What is not paid goes on to the next week's, for as long as it takes: being in the
 * right never runs out. What a week's reserve is not asked for is nobody's. Once a
 * week, in one transaction with its record, whoever runs it.
 */
async function shareReserve(q: Query, reserve: number, now: number): Promise<void> {
  await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
  const last = shiftWeek(weekAt(now / 1000), -1);
  const [had] = await q<{ week: string | null }>(`select max(week) as week from early_week_reserves`);
  for (let of = had?.week ? shiftWeek(had.week, 1) : last; of <= last; of = shiftWeek(of, 1)) {
    const due = await q<{ week: string; address: string; cleared: string | number; w: number; s: number }>(
      `select r.week, r.address, extract(epoch from r.decided_at)::float8 as cleared, r.owed_week - coalesce(x.w, 0) as w, r.owed_start - coalesce(x.s, 0) as s
         from early_week_results r
         left join (select week, address, sum(week_wp)::int as w, sum(start_wp)::int as s from early_week_rests group by 1, 2) x on x.week = r.week and x.address = r.address
        where r.mode = 'live' and r.rest = 'due' and r.decided_at < $1
          and r.owed_week + r.owed_start > coalesce(x.w + x.s, 0)`,
      [at(closesAt(of))],
    );
    const key = (d: { week: string; address: string }) => `${d.week}:${d.address}`;
    const shares = new Map<string, number>();
    let left = reserve;
    for (const cleared of [...new Set(due.map((d) => weekAt(Number(d.cleared))))].sort()) {
      const part = share(of, due.filter((d) => weekAt(Number(d.cleared)) === cleared).map((d) => ({ address: key(d), wp: d.w + d.s })), left);
      for (const [k, wp] of part) {
        shares.set(k, wp);
        left -= wp;
      }
    }
    const rows = due.flatMap((d) => {
      const wp = shares.get(key(d)) ?? 0;
      const start = Math.floor((wp * d.s) / (d.w + d.s));
      return wp > 0 ? [{ week: d.week, address: d.address, week_wp: wp - start, start_wp: start }] : [];
    });
    await q(`insert into early_week_reserves (week, wp, asked, granted) values ($1, $2, $3, $4)`, [
      of, reserve, due.reduce((n, d) => n + d.w + d.s, 0), rows.reduce((n, r) => n + r.week_wp + r.start_wp, 0),
    ]);
    await q(
      `insert into early_week_rests (week, address, source, week_wp, start_wp)
       select g.week, g.address, $1, g.week_wp, g.start_wp from jsonb_to_recordset($2::text::jsonb) as g(week text, address text, week_wp int, start_wp int)`,
      [of, JSON.stringify(rows)],
    );
  }
}

/** One wallet's part of a rest, in its own transaction, under a key of its own. */
async function payRest(q: Query, week: string, address: string, source: string): Promise<Paid | null> {
  const [wp] = await lockWpState(q, address);
  // The result first, as when a person denies it.
  if (!(await q(`select 1 from early_week_results where mode = 'live' and week = $1 and address = $2 and rest = 'due' for update`, [week, address])).length) return null;
  const [row] = await q<{ week_wp: number; start_wp: number }>(
    `select week_wp, start_wp from early_week_rests where week = $1 and address = $2 and source = $3 and outcome is null for update`,
    [week, address, source],
  );
  if (!row || (await q(`select 1 from early_week_standing where address = $1 and pay_hold`, [address])).length) return null;
  const end = (outcome: Paid["outcome"]) =>
    q(`update early_week_rests set outcome = $4, settled_at = now() where week = $1 and address = $2 and source = $3`, [week, address, source, outcome]);
  const none = (await teamAmong(q, [address])).size ? "team" : wp.blocked ? "blocked" : null;
  if (none) {
    await q(`update early_week_results set rest = $3 where mode = 'live' and week = $1 and address = $2`, [week, address, none]);
    await end(none);
    return { outcome: none, wp: 0 };
  }
  const credit = async (quest: string, points: number) =>
    points > 0 && (await creditOnce(q, { address, quest, points, detail: `week ${week}` }, wp)) === "credited" ? points : 0;
  const weekPaid = await credit(`week:${week}:rest:${source}`, row.week_wp);
  const start = (await hadStart(q, [address])).size ? 0 : await credit(`week-start:rest:${source}`, row.start_wp);
  await end("paid");
  await q(
    `update early_week_results r set rest_week = rest_week + $3, rest_start = rest_start + $4,
            rest = case when owed_week + owed_start <= (select sum(x.week_wp + x.start_wp) from early_week_rests x where x.week = r.week and x.address = r.address)
                         and not exists (select 1 from early_week_rests x where x.week = r.week and x.address = r.address and x.outcome is null) then 'paid' else 'due' end
      where mode = 'live' and week = $1 and address = $2`,
    [week, address, weekPaid, start],
  );
  return { outcome: "paid", wp: weekPaid + start };
}

const dueRests = (q: Query, limit: number) =>
  q<{ week: string; address: string; source: string }>(
    `select x.week, x.address, x.source from early_week_rests x join early_week_results r on r.mode = 'live' and r.week = x.week and r.address = x.address
      where x.outcome is null and r.rest = 'due' and ${NOT_ON_HOLD("x.address")} order by x.source, x.week, x.address limit $1`,
    [limit],
  );

/** An inviter that waits: until the week's check is done, and has not named it or its own week has been cleared, and it is not marked for review. */
const INVITER_READY = `(not r.inviter_waits or (exists (select 1 from early_week_checks c where c.week = r.week)
  and (not exists (select 1 from early_week_hits h where h.week = r.week and h.address = r.inviter)
    or exists (select 1 from early_week_results i where i.mode = 'live' and i.week = r.week and i.address = r.inviter and i.decision = 'clear'))
  and not exists (select 1 from early_week_standing s where s.address = r.inviter and s.source is not null and s.state <> 'proven')))`;

/** A friend's week is all paid: its inviter's part is of the whole, once. */
const WHOLE = `(r.rest is null or r.rest not in ('open', 'due'))`;

/** An inviter's part of its friends' paid weeks, in one transaction with its row locked: the season's limit is counted there. */
async function payInviter(q: Query, inviter: string): Promise<number> {
  const [wp] = await lockWpState(q, inviter);
  await q(`select 1 from early_users where address = $1 for update`, [inviter]);
  if ((await q(`select 1 from early_week_standing where address = $1 and pay_hold`, [inviter])).length) return 0;
  const due = await q<{ week: string; referred: string; paid: number; season: string }>(
    `select r.week, r.address as referred, r.week_paid + r.rest_week as paid, w.season
       from early_week_results r join early_week_runs w on w.mode = r.mode and w.week = r.week
      where r.mode = 'live' and r.inviter = $1 and r.outcome = 'paid' and ${WHOLE} and ${INVITER_READY}
        and not exists (select 1 from early_week_referrals f where f.week = r.week and f.referred = r.address)
      order by r.week, r.address limit 1000`,
    [inviter],
  );
  const used = new Map<string, number>();
  for (const u of await q<{ season: string; wp: number }>(`select season, sum(wp)::int as wp from early_week_referrals where inviter = $1 group by season`, [inviter])) {
    used.set(u.season, u.wp);
  }
  const team = await teamAmong(q, [inviter, ...due.map((d) => d.referred)]);
  let sum = 0;
  for (const d of due) {
    const had = used.get(d.season) ?? 0;
    const none = team.has(inviter) || team.has(d.referred) ? "team" : wp.blocked ? "blocked" : null;
    const wpNow = none ? 0 : referralShare(d.paid, had);
    await q(
      `insert into early_week_referrals (week, referred, inviter, season, base_wp, wp, outcome) values ($1, $2, $3, $4, $5, $6, $7)`,
      [d.week, d.referred, inviter, d.season, d.paid, wpNow, none ?? "paid"],
    );
    used.set(d.season, had + wpNow);
    sum += wpNow;
  }
  if (sum > 0) await q(`update early_users set points = points + $2 where address = $1`, [inviter, sum]);
  return sum;
}

const NOT_ON_HOLD = (column: string) => `not exists (select 1 from early_week_standing s where s.address = ${column} and s.pay_hold)`;

const dueWallets = (q: Query, limit: number, reviewDays: number | null) =>
  q<{ week: string; address: string }>(
    `select r.week, r.address from early_week_results r join early_week_runs w on w.mode = r.mode and w.week = r.week
      where r.mode = 'live' and r.outcome is null and w.approved_at is not null and ${READY(2)} and ${NOT_ON_HOLD("r.address")}
      order by r.attempts, r.week, r.address limit $1`,
    [limit, reviewDays],
  );

const dueInviters = (q: Query, limit: number) =>
  q<{ inviter: string }>(
    `select distinct r.inviter from early_week_results r
      where r.mode = 'live' and r.outcome = 'paid' and r.inviter is not null and ${WHOLE} and ${INVITER_READY} and ${NOT_ON_HOLD("r.inviter")}
        and not exists (select 1 from early_week_referrals f where f.week = r.week and f.referred = r.address)
      order by r.inviter limit $1`,
    [limit],
  );

export interface PayReport {
  paid: number;
  /** Stopped or held by now: on record with nothing. */
  blocked: number;
  /** The team's own by now: the same. */
  team: number;
  /** Refused by the database this time; tried again by the next call. */
  failed: number;
  inviters: number;
  /** WP added by this call, inviters' parts included. */
  wp: number;
  /** Still due after this call, up to one call's worth. */
  left: number;
}

const PAY_AT_ONCE = 400;
const PAY_MS = 8_000;

async function pay(db: Db, { reviewDays, reviewReserve }: Payout, now: number): Promise<PayReport> {
  const report: PayReport = { paid: 0, blocked: 0, team: 0, failed: 0, inviters: 0, wp: 0, left: 0 };
  const until = Date.now() + PAY_MS;
  const text = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
  for (const { week, address } of await dueWallets(db.query, PAY_AT_ONCE, reviewDays)) {
    if (Date.now() > until) break;
    try {
      const done = await db.tx((q) => payWallet(q, week, address, reviewDays));
      if (!done) continue;
      report[done.outcome]++;
      report.wp += done.wp;
    } catch (err) {
      // Nothing of it was kept. It goes to the back, so one that keeps failing holds nobody up.
      report.failed++;
      console.error("[early] a wallet's week was not paid:", text(err));
      await db.query(
        `update early_week_results set attempts = attempts + 1, error = $3 where mode = 'live' and week = $1 and address = $2 and outcome is null`,
        [week, address, text(err)],
      );
    }
  }
  if (reviewReserve !== null) await db.tx((q) => shareReserve(q, reviewReserve, now));
  for (const { week, address, source } of await dueRests(db.query, PAY_AT_ONCE)) {
    if (Date.now() > until) break;
    try {
      const done = await db.tx((q) => payRest(q, week, address, source));
      if (!done) continue;
      report[done.outcome]++;
      report.wp += done.wp;
    } catch (err) {
      report.failed++;
      console.error("[early] the rest of a wallet's week was not paid:", text(err));
    }
  }
  for (const { inviter } of await dueInviters(db.query, PAY_AT_ONCE)) {
    if (Date.now() > until) break;
    try {
      report.wp += await db.tx((q) => payInviter(q, inviter));
      report.inviters++;
    } catch (err) {
      report.failed++;
      console.error("[early] an inviter's part was not paid:", text(err));
    }
  }
  report.left = (await dueWallets(db.query, PAY_AT_ONCE, reviewDays)).length + (await dueRests(db.query, PAY_AT_ONCE)).length + (await dueInviters(db.query, PAY_AT_ONCE)).length;
  return report;
}

export interface FinaliseReport {
  mode: "shadow" | "live";
  /** The settings this call went by. */
  inForce: string;
  /** The week this call looked at; null when every week that is over has been worked out. */
  week: string | null;
  /** worked out now, already on record, waiting for something, or a preview. */
  status: "kept" | "known" | "waiting" | "preview" | "none";
  waitingFor: string[];
  totals: WeekTotals | null;
  pay: PayReport | null;
}

/**
 * Moves the weekly path on: works out the first week that is over and is not on
 * record, and pays what is approved. Asking again goes on where the last call
 * stopped. Without `apply` nothing is kept and nothing is paid.
 */
export async function finalise(db: Db, contract: Contract, raw: { week?: unknown; apply?: unknown }, now = Date.now()): Promise<FinaliseReport> {
  const rules = need();
  const settings = payout();
  if (typeof settings === "string") throw new WeekRefused(settings);
  const apply = raw.apply === true;
  const report: FinaliseReport = { mode: rules.mode, inForce: inForce(rules, settings), week: null, status: "none", waitingFor: [], totals: null, pay: null };
  if (apply && rules.mode === "live") report.pay = await pay(db, settings, now);

  if (raw.week !== undefined) {
    if (!isWeek(raw.week) || raw.week < rules.from) throw new WeekRefused(`The week is a Friday from ${rules.from} on, YYYY-MM-DD.`);
    report.week = raw.week;
  } else {
    const have = new Set((await db.query<{ week: string }>(`select week from early_week_runs where mode = $1`, [rules.mode])).map((r) => r.week));
    for (let w = rules.from; closesAt(w) <= now / 1000; w = shiftWeek(w, 1)) {
      if (have.has(w)) continue;
      report.week = w;
      break;
    }
  }
  const week = report.week;
  if (!week) return report;
  try {
    await db.tx(async (q) => {
      await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
      const [had] = await q<{ totals: WeekTotals }>(`select totals from early_week_runs where mode = $1 and week = $2`, [rules.mode, week]);
      if (had && rules.mode === "live") {
        report.status = "known";
        report.totals = had.totals;
        return;
      }
      report.waitingFor = await missing(q, rules, week, contract, now);
      if (report.waitingFor.length && apply) {
        report.status = "waiting";
        return;
      }
      report.totals = (await keepWeek(q, rules, settings, week, contract)).totals;
      report.status = apply ? "kept" : "preview";
      if (!apply) throw new Preview();
    });
  } catch (err) {
    if (!(err instanceof Preview)) throw err;
  }
  // Approved by the settings: paid from this call on.
  if (apply && rules.mode === "live" && report.status === "kept" && !settings.approval) {
    const [first, more] = [report.pay!, await pay(db, settings, now)];
    const both = (k: keyof PayReport) => first[k] + more[k];
    report.pay = { paid: both("paid"), blocked: both("blocked"), team: both("team"), failed: both("failed"), inviters: both("inviters"), wp: both("wp"), left: more.left };
  }
  return report;
}

/** A person's word on a week worked out: `approve` lets it be paid; `discard` drops it, while nothing of it has been, to be worked out again. */
export async function decideWeek(q: Query, raw: Record<string, unknown>) {
  const { week, action } = raw;
  if (!isWeek(week)) throw new WeekRefused("The week is its Friday, YYYY-MM-DD.");
  const by = who(raw.by);
  await q(`select pg_advisory_xact_lock($1)`, [LOCK]);
  const [run] = await q<{ approved: boolean }>(`select approved_at is not null as approved from early_week_runs where mode = 'live' and week = $1 for update`, [week]);
  if (!run) throw new WeekRefused("That week has not been worked out.");
  if (action === "approve") {
    if (!run.approved) await q(`update early_week_runs set approved_at = now(), approved_by = $2 where mode = 'live' and week = $1`, [week, by]);
    return;
  }
  if (action !== "discard") throw new WeekRefused("Unknown action.");
  const later = await q(`select 1 from early_week_runs where mode = 'live' and week > $1 limit 1`, [week]);
  const paid = await q(`select 1 from early_week_results where mode = 'live' and week = $1 and (settled_at is not null or decision is not null) limit 1`, [week]);
  if (later.length || paid.length) throw new WeekRefused("Some of that week has been paid or decided, or a later one builds on it.");
  await dropWeek(q, "live", week);
}

// ---------------------------------------------------------------- for the team

/** The weeks on record, newest first, and one of them wallet by wallet. */
export async function weekRecord(q: Query, raw: Record<string, unknown>) {
  const rules = weeklyRules();
  const settings = payout();
  const runs = await q<{ mode: string; week: string; worked_out: Date; approved_at: Date | null }>(
    `select r.mode, r.week, r.season, r.settings, r.totals, r.checked, r.worked_out, r.approved_at, r.approved_by,
            x.paid, x.blocked, x.denied, x.left, x.held, x.review, x.failing, x.wp, x.owed, x.open, x.overdue,
            (select coalesce(sum(f.wp), 0)::int from early_week_referrals f where r.mode = 'live' and f.week = r.week) as referral_wp
       from early_week_runs r
       left join lateral (
         select count(*) filter (where w.outcome = 'paid')::int as paid, count(*) filter (where w.outcome = 'blocked')::int as blocked,
                count(*) filter (where w.outcome = 'denied')::int as denied, count(*) filter (where w.outcome is null)::int as left,
                count(*) filter (where w.outcome is null and s.pay_hold)::int as held,
                count(*) filter (where w.outcome is null and w.review is not null and w.decision is null)::int as review,
                count(*) filter (where w.outcome is null and w.attempts > 0)::int as failing,
                coalesce(sum(w.week_paid + w.start_paid + w.rest_week + w.rest_start), 0)::int as wp,
                coalesce(sum(w.owed_week + w.owed_start - w.rest_week - w.rest_start) filter (where w.rest = 'due'), 0)::int as owed,
                count(*) filter (where w.rest = 'open')::int as open,
                -- Nobody has decided on it in the days a review may take: late by the team, and still owed an answer.
                count(*) filter (where w.review is not null and (w.rest = 'open' or (w.outcome is null and w.decision is null))
                  and r.worked_out < now() - $1::float8 * interval '1 day')::int as overdue
           from early_week_results w left join early_week_standing s on s.address = w.address
          where w.mode = r.mode and w.week = r.week) x on true
      order by r.week desc, r.mode limit 60`,
    [typeof settings === "string" ? null : settings.claimDays],
  );
  let results: Record<string, unknown>[] | null = null;
  if (isWeek(raw.week) && (raw.mode === "shadow" || raw.mode === "live")) {
    const from = lower(raw.after);
    results = await q(
      `select address, standing, source, complete, option_wp, visit_wp, learn_wp, start_wp, week_grant, start_grant, fund,
              review, own_week, own_start, decision, inviter, outcome, week_paid, start_paid, rest, owed_week, owed_start, rest_week, rest_start, error
         from early_week_results where mode = $1 and week = $2 and address > $3 order by address limit 5000`,
      [raw.mode, raw.week, ADDRESS.test(from) ? from : ""],
    );
  }
  const [task] = await q<{ week: string }>(`select week, title, url, question, options, answer from early_week_tasks order by week desc limit 1`);
  const read = await feedRead(q);
  return {
    mode: rules?.mode ?? null,
    from: rules?.from ?? null,
    settings,
    inForce: rules && typeof settings !== "string" ? inForce(rules, settings) : null,
    through: read ? at(read.through) : null,
    task: task ?? null,
    runs: runs.map((r) => ({ ...r, worked_out: new Date(r.worked_out).toISOString(), approved_at: r.approved_at ? new Date(r.approved_at).toISOString() : null })),
    results,
  };
}

// ---------------------------------------------------------------- for the page

export interface WeeklyView {
  week: string;
  /** Seconds: the latest an option may be opened for it, its fixing, and the end of its Friday. */
  openBy: number;
  expiry: number;
  closes: number;
  /** todo; placed: open and in time; carried: settled; missed: too late for this week. */
  option: "todo" | "placed" | "carried" | "missed";
  visited: boolean;
  learned: boolean;
  task: Pick<WeekTask, "title" | "url" | "question" | "options"> | null;
  /** The week before, for a wallet that carried an option: WP only once they are on the pass. */
  last: { week: string; wp: number | null } | null;
  /** The start bonus can still come: neither it nor the first position's WP before it has been credited. */
  start: boolean;
  /** All its own weeks have added to the pass, and its friends' weeks. */
  earned: number;
  friends: number;
}

/**
 * The week as the page shows it. Only what is on the pass is given in WP. A
 * wallet that earns none is told no more than its steps (heldView.ts).
 */
export async function weeklyView(q: Query, contract: Contract, rules: WeeklyRules, wallet: string | null, blocked: boolean, now = Date.now()): Promise<WeeklyView> {
  const week = weekAt(now / 1000);
  const last = week > rules.from ? shiftWeek(week, -1) : null;
  const address = lower(wallet);
  const [[task], mine, visits, learned, [before], [sum], started] = await Promise.all([
    q<{ title: string; url: string; question: string; options: string[] }>(`select title, url, question, options from early_week_tasks where week = $1`, [week]),
    q<{ expiry: string; opened: string; ended: string | null }>(
      `select extract(epoch from expiry)::float8 as expiry, extract(epoch from opened_at)::float8 as opened, ended from early_week_positions
        where address = $1 and chain_id = $2 and contract = $3 and opened_at >= $4 and expiry = any($5::timestamptz[])`,
      [address, contract.chainId, contract.address, at(rules.startsAt), [week, ...(last ? [last] : [])].map((w) => at(expiryOf(w)))],
    ),
    q<{ day: string }>(`select day from early_week_visits where address = $1 and day between $2 and $3`, [address, dayOf(opensAt(week)), week]),
    q(`select 1 from early_week_learned where address = $1 and week = $2`, [address, week]),
    q<{ outcome: string | null; wp: number }>(
      `select outcome, week_paid + start_paid + rest_week + rest_start as wp from early_week_results where mode = 'live' and address = $1 and week = $2`,
      [address, last ?? ""],
    ),
    q<{ own: number; friends: number }>(
      `select (select coalesce(sum(week_paid + start_paid + rest_week + rest_start), 0)::int from early_week_results where mode = 'live' and address = $1) as own,
              (select coalesce(sum(wp), 0)::int from early_week_referrals where inviter = $1) as friends`,
      [address],
    ),
    address ? hadStart(q, [address]).then(async (had) => had.size > 0 || (await startPaid(q, address))) : false,
  ]);
  const of = (w: string) => mine.filter((p) => Number(p.expiry) === expiryOf(w) && p.ended !== "closed" && inTime(w, Number(p.opened)));
  const now_ = of(week);
  const opened = now_.length ? dayOf(Math.min(...now_.map((p) => Number(p.opened)))) : null;
  const carried = !!last && of(last).length > 0;
  return {
    week,
    openBy: openBy(week),
    expiry: expiryOf(week),
    closes: closesAt(week),
    option: now_.some((p) => p.ended === "settled") ? "carried" : now_.length ? "placed" : now / 1000 > openBy(week) ? "missed" : "todo",
    visited: opened !== null && visits.some((v) => v.day > opened),
    learned: learned.length > 0,
    task: task ? { title: task.title, url: task.url, question: task.question, options: task.options } : null,
    last:
      blocked || !last || before?.outcome === "blocked" || before?.outcome === "denied"
        ? null
        : before?.outcome === "paid"
          ? { week: last, wp: before.wp }
          : carried
            ? { week: last, wp: null }
            : null,
    start: !started,
    earned: blocked ? 0 : (sum?.own ?? 0),
    friends: blocked ? 0 : (sum?.friends ?? 0),
  };
}
