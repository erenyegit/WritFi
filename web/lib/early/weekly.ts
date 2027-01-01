/**
 * The weekly path: Writ Points earned by the week, in place of a fixed amount
 * per position. A wallet that opens an option at least 72 hours before a Friday
 * fixing and carries it to settlement completes that week. Coming back to
 * Portfolio on another day and the week's short task add to it, and only to a
 * completed week. Nothing is added before the week is finalised, after its
 * settlement (weeklyStore.ts).
 *
 * Everything here is off unless EARLY_WEEKLY says otherwise:
 *   shadow  weeks are worked out and kept for the team; nobody is paid or told,
 *           and the rules before it go on as they are.
 *   live    from the start of the first week (EARLY_WEEKLY_FROM) the weekly path
 *           pays, and joining, the first position and extra positions no longer
 *           do. A position opened before that finishes under the earlier rules.
 *
 * The settings and the calendar. No imports, so the page can use it too.
 */

/** What a completed week brings, at most, by step. */
export const OPTION_WP = 60;
export const VISIT_WP = 30;
export const LEARN_WP = 30;
export const WEEK_WP = OPTION_WP + VISIT_WP + LEARN_WP;
/** Once, with the second week a wallet completes. Not for one that was credited the first position's WP before (weeklyStore.ts, hadStart). */
export const START_WP = 200;
/** An option counts for its week when opened at least this long before the fixing. */
export const MIN_LEAD_SEC = 72 * 3600;
/** An inviter's share of a friend's finalised weekly WP, and the most of it in a season. */
export const REFERRAL_PCT = 10;
export const REFERRAL_SEASON_WP = 500;

const DAY = 86_400;
const FIX_HOUR = 8;

/**
 * How a wallet came to its standing. x_list and path_b are closed lists, and pay
 * in full. manual is a person's decision and path_a a list; each shares a limit of
 * its own. new_x is on no list: an X account made before EARLY_WEEKLY_X_BEFORE is
 * linked, and from the second completed week it shares a limit of its own. early is
 * a closed list of wallets with no proof that were here before: a limit of their own
 * in place of the pool, and in everything else unproven. All but the first two take
 * part only where their limit is set. Which one pays a wallet for which more than one
 * is true is decided in one place: placeOf (weeklyCalc.ts).
 */
export const SOURCES = ["x_list", "path_a", "path_b", "new_x", "manual", "early"] as const;
export type Source = (typeof SOURCES)[number];
export const isSource = (v: unknown): v is Source => SOURCES.some((s) => s === v);
/** The sources a reviewed list can name, the later taking the place of the earlier when a wallet is on two. */
export const LISTS = ["early", "path_a", "x_list", "path_b"] as const;
export const isList = (v: unknown): v is (typeof LISTS)[number] => LISTS.some((s) => s === v);

// ---------------------------------------------------------------- the calendar

/**
 * A week is named by its Friday, "2027-01-08" (UTC). It runs from the Saturday
 * before, 00:00 UTC, to the end of that Friday, so a look at Friday's result
 * still belongs to the week it settled.
 */
export const dayOf = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/** Midnight UTC of a "YYYY-MM-DD" day in seconds, or null when it is not one. */
function midnight(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && dayOf(ms / 1000) === day ? ms / 1000 : null;
}

/** True for a Friday written "YYYY-MM-DD": the epoch was a Thursday. */
export const isWeek = (v: unknown): v is string => {
  const at = typeof v === "string" ? midnight(v) : null;
  return at !== null && (at / DAY) % 7 === 1;
};

const start = (week: string) => midnight(week) as number;
/** The week's fixing, Friday 08:00 UTC, in seconds. */
export const expiryOf = (week: string) => start(week) + FIX_HOUR * 3600;
/** Saturday 00:00 UTC, when it begins. */
export const opensAt = (week: string) => start(week) - 6 * DAY;
/** The end of its Friday. No step is counted for it later, and it can be finalised from here on. */
export const closesAt = (week: string) => start(week) + DAY;
/** The latest an option for it may be opened. */
export const openBy = (week: string) => expiryOf(week) - MIN_LEAD_SEC;
export const shiftWeek = (week: string, by: number) => dayOf(start(week) + by * 7 * DAY);
/** The week a moment belongs to. */
export function weekAt(sec: number): string {
  const day = Math.floor(sec / DAY);
  return dayOf((day + ((8 - (day % 7)) % 7)) * DAY);
}

// ---------------------------------------------------------------- the settings (server)

export interface WeeklyRules {
  mode: "shadow" | "live";
  /** The first week. */
  from: string;
  /** When it begins, in seconds: positions opened and wallets joined from here on are under the weekly path. */
  startsAt: number;
  /**
   * Shadow only: from when it is compared with what is really paid, in seconds.
   * The weeks before are history, worked out so that a wallet's count of weeks is
   * right from the start; the earlier rules' first-position WP counts up to here.
   */
  comparedAt: number;
}

let warned = "";
const warn = (text: string) => {
  if (warned !== text) console.error(`[early] ${text}`);
  warned = text;
};

/** The weekly path as set, null while it is off, or why it stays off although it is set. */
function readRules(): WeeklyRules | string | null {
  const mode = process.env.EARLY_WEEKLY;
  if (!mode || mode === "off") return null;
  if (mode !== "shadow" && mode !== "live") return "EARLY_WEEKLY is shadow, live or off; the weekly path stays off.";
  const from = (process.env.EARLY_WEEKLY_FROM ?? "").trim();
  if (!isWeek(from)) return "EARLY_WEEKLY is set but EARLY_WEEKLY_FROM is not a Friday (YYYY-MM-DD); the weekly path stays off.";
  const compared = mode === "shadow" ? (process.env.EARLY_WEEKLY_SHADOW_FROM ?? "").trim() || from : from;
  if (!isWeek(compared) || compared < from) return "EARLY_WEEKLY_SHADOW_FROM is not a Friday from EARLY_WEEKLY_FROM on (YYYY-MM-DD); the weekly path stays off.";
  return { mode, from, startsAt: opensAt(from), comparedAt: opensAt(compared) };
}

/** The weekly path as set, or null while it is off or cannot be read. */
export function weeklyRules(): WeeklyRules | null {
  const rules = readRules();
  if (typeof rules !== "string") return rules;
  warn(rules);
  return null;
}

/** Why the weekly path stays off although it is set, for the team. null: it is on, or not set at all. */
export function weeklyTrouble(): string | null {
  const rules = readRules();
  return typeof rules === "string" ? rules : null;
}

/** Set once the weekly path pays: live, and its first week has begun. Until then the earlier rules hold. */
export function weeklyLive(now = Date.now()): WeeklyRules | null {
  const rules = weeklyRules();
  return rules?.mode === "live" && now / 1000 >= rules.startsAt ? rules : null;
}

export interface Payout {
  /** WP a week for all wallets with no proven standing together, the start bonus included. */
  pool: number;
  /**
   * joined: the pool goes in equal parts to the weeks its wallets joined Writ in,
   * and what one does not ask for to the others, so many joining at once share one
   * part. null: by what each wallet asks for, whenever it joined.
   */
  poolBy: "joined" | null;
  /** WP a week for all wallets of one source together, for the sources that have a limit. */
  caps: Partial<Record<Source, number>>;
  /** How many wallets a person can let in (manual) in one UTC month, at most. null: none at all. */
  manualMonth: number | null;
  /** new_x: the X account was made before this, in seconds. null: nobody is new_x. */
  xBefore: number | null;
  /** What the inviters' limit is counted over. */
  season: string;
  /** Days after which an undecided review pays the unproven share, and the rest once it is cleared. null: all of it waits for a person. */
  reviewDays: number | null;
  /**
   * Days, more than reviewDays, after which a review nobody has decided on is shown
   * to the team as late. It ends nothing: what a wallet may be owed never lapses, and
   * is over only once it is paid, or a person refuses it, or the wallet earns no WP.
   */
  claimDays: number | null;
  /**
   * WP a week for wallets a person clears, beside the limits. Set, 0 included: a
   * wallet in review takes no part of its source's limit from the others, and
   * cleared, what it is owed over the pool's share comes from here. null: its part
   * of its source's limit is kept for it, and is nobody's if it is refused.
   */
  reviewReserve: number | null;
  /** A person has to approve a week's results before any of them is paid. */
  approval: boolean;
}

const whole = (raw: string | undefined) => (/^\s*\d{1,9}\s*$/.test(raw ?? "") ? Number(raw) : null);

/** Every setting there is. Another one that begins like these is a name misspelt, or one that is no longer read. */
const SETTINGS = ["", "_FROM", "_SHADOW_FROM", "_POOL", "_POOL_BY", "_CAPS", "_MANUAL_MONTH", "_X_BEFORE", "_SEASON", "_REVIEW_DAYS", "_CLAIM_DAYS", "_REVIEW_RESERVE", "_APPROVAL"].map((n) => `EARLY_WEEKLY${n}`);
/** The sources EARLY_WEEKLY_CAPS has to say something of: without a limit they take no part, which nobody should learn from the results. */
const SAID = ["path_a", "new_x", "early", "manual"] as const;

/**
 * What a week's payment depends on, or why it cannot be worked out. Nothing here
 * has a default that pays: a setting left out, misspelt or unreadable is refused
 * by its name, and one that is not wanted is said to be `none`. So the settings in
 * force are the ones somebody wrote down, all of them (inForce).
 */
export function payout(): Payout | string {
  const strange = Object.keys(process.env).filter((k) => k.startsWith("EARLY_WEEKLY") && !SETTINGS.includes(k)).sort();
  if (strange.length) return `${strange.join(", ")}: there is no such setting.`;
  const env = (name: string) => process.env[`EARLY_WEEKLY_${name}`]?.trim();
  const missing = ["POOL", "POOL_BY", "CAPS", "MANUAL_MONTH", "X_BEFORE", "SEASON", "REVIEW_DAYS", "CLAIM_DAYS", "REVIEW_RESERVE", ...(process.env.EARLY_WEEKLY === "shadow" ? ["SHADOW_FROM"] : [])].filter((n) => !env(n));
  if (missing.length) return `Not set: ${missing.map((n) => `EARLY_WEEKLY_${n}`).join(", ")}.`;
  /** A whole number, null for `none`, or undefined when it is neither. */
  const orNone = (name: string) => (env(name) === "none" ? null : (whole(env(name)) ?? undefined));

  const pool = whole(env("POOL"));
  if (pool === null) return "EARLY_WEEKLY_POOL cannot be read.";
  const poolBy = env("POOL_BY");
  if (poolBy !== "joined" && poolBy !== "none") return "EARLY_WEEKLY_POOL_BY is joined, or none.";
  const caps: Payout["caps"] = {};
  const said = new Set<string>();
  for (const part of env("CAPS")!.split(",")) {
    const [name, wp, ...rest] = part.split(":").map((s) => s.trim());
    const n = wp === "none" ? null : (whole(wp) ?? undefined);
    if (!isSource(name) || n === undefined || rest.length || said.has(name)) return "EARLY_WEEKLY_CAPS cannot be read.";
    said.add(name);
    if (n !== null) caps[name] = n;
  }
  const unsaid = SAID.filter((n) => !said.has(n));
  if (unsaid.length) return `EARLY_WEEKLY_CAPS says nothing of ${unsaid.join(", ")}: a limit, or none to leave it out.`;
  const manualMonth = orNone("MANUAL_MONTH");
  if (manualMonth === undefined || (caps.manual === undefined) !== (manualMonth === null)) return "EARLY_WEEKLY_MANUAL_MONTH and a limit for manual go together: a number for both, or none for both.";
  const xBefore = env("X_BEFORE") === "none" ? null : (midnight(env("X_BEFORE")!) ?? undefined);
  if (xBefore === undefined) return "EARLY_WEEKLY_X_BEFORE cannot be read (YYYY-MM-DD, or none).";
  if (caps.new_x !== undefined && xBefore === null) return "EARLY_WEEKLY_X_BEFORE is none, and new_x has a limit.";
  const season = env("SEASON")!;
  if (!/^[a-z0-9_-]{1,20}$/i.test(season)) return "EARLY_WEEKLY_SEASON cannot be read.";
  const [reviewDays, claimDays, reviewReserve] = [orNone("REVIEW_DAYS"), orNone("CLAIM_DAYS"), orNone("REVIEW_RESERVE")];
  if (reviewDays === undefined || reviewDays === 0) return "EARLY_WEEKLY_REVIEW_DAYS cannot be read (days, or none).";
  if (claimDays === undefined || (claimDays === null) !== (reviewDays === null) || (claimDays ?? 1) <= (reviewDays ?? 0)) return "EARLY_WEEKLY_CLAIM_DAYS has to be more than EARLY_WEEKLY_REVIEW_DAYS, or none for both.";
  if (reviewReserve === undefined) return "EARLY_WEEKLY_REVIEW_RESERVE cannot be read (WP, or none).";
  const approval = env("APPROVAL") || "on";
  if (approval !== "on" && approval !== "off") return "EARLY_WEEKLY_APPROVAL is on or off.";
  return { pool, poolBy: poolBy === "none" ? null : poolBy, caps, manualMonth, xBefore, season, reviewDays, claimDays, reviewReserve, approval: approval === "on" };
}

/** The settings in force, all of them, in one line for the team: what a week was worked out with is kept beside its results. */
export function inForce(rules: WeeklyRules, pay: Payout): string {
  const limit = (s: Source) => `${s} ${pay.caps[s] ?? (s === "x_list" || s === "path_b" ? "in full" : "takes no part")}`;
  return [
    rules.mode,
    `weeks from ${rules.from}`,
    ...(rules.mode === "shadow" ? [`compared from ${weekAt(rules.comparedAt)}`] : []),
    `pool ${pay.pool} ${pay.poolBy === "joined" ? "by joining week" : "by what is asked"}`,
    ...SOURCES.map(limit),
    pay.manualMonth === null ? "nobody let in by hand" : `let in by hand ${pay.manualMonth} a month at most`,
    pay.xBefore === null ? "no X date" : `X accounts from before ${dayOf(pay.xBefore)}`,
    pay.reviewDays === null ? "a review waits for a person" : `review ${pay.reviewDays} days, late after ${pay.claimDays}`,
    pay.reviewReserve === null ? "no reserve" : `reserve ${pay.reviewReserve}`,
    `season ${pay.season}`,
    pay.approval ? "approved by a person" : "paid without approval",
  ].join("; ");
}

/** The detail on a joining step recorded under the weekly path, where it brings nothing. */
export const JOINED_WEEKLY = "weekly path";
