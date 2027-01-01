/**
 * One week of the weekly path, worked out from what is on record. Pure: the same
 * input gives the same answer whatever order it comes in, in whole WP, and no
 * limit is ever passed. Reading and paying are weeklyStore.ts's.
 */
import { createHash } from "node:crypto";

import {
  dayOf,
  expiryOf,
  LEARN_WP,
  MIN_LEAD_SEC,
  opensAt,
  OPTION_WP,
  REFERRAL_PCT,
  REFERRAL_SEASON_WP,
  START_WP,
  VISIT_WP,
  type Payout,
  type Source,
} from "./weekly";

export interface WeekPosition {
  /** Seconds. */
  openedAt: number;
  /** settled: carried to its fixing. closed: given up before it. null: still open. */
  ended: "settled" | "closed" | null;
}

export interface WeekWallet {
  address: string;
  /** Its positions expiring at this week's fixing. */
  positions: readonly WeekPosition[];
  /** UTC days it came back to Portfolio, "YYYY-MM-DD". */
  visits: readonly string[];
  learned: boolean;
  /** One of the team's own (wpTeam.ts): no part in any of it. */
  team: boolean;
  /** Earns no WP as things stand (wpStop.ts). */
  blocked: boolean;
  /** What a list or a person says of it. `review`: its week waits for a person, like one the check names. */
  standing: "proven" | "unproven" | "review";
  /** The list, or `manual`; null while neither says anything. */
  source: Source | null;
  /** An X account made before the date for it is linked, and was when the week was checked. */
  oldX: boolean;
  /** The week it joined Writ in. */
  joined: string;
  /** Weeks completed before this one. */
  before: number;
  /** Was credited the first position's WP under the earlier rules: the start bonus is not for it. */
  hadStart: boolean;
  /** The check's code for this week when it asks for a person's look, else null. */
  hit: string | null;
}

/** A week whose check has not come in yet: what rests on an X account waits for it. */
export const UNCHECKED = "unchecked";
/** What waits because the wallet itself is marked for review: settled by the word on the wallet (weeklyStore.ts, standingOf). */
export const MARKED = "marked";
export const restsOnX = (source: Source | null) => source === "x_list" || source === "new_x";

/** Whose limit pays the wallet: "pool" for the one the unproven share, else its source. "team": nobody's. */
export type Fund = "pool" | "team" | Source;

export interface Place {
  standing: WeekWallet["standing"] | "team";
  source: Source | null;
  fund: Fund;
}

/**
 * Who pays a wallet's week: the one place this is decided, for the wallet itself
 * and for an inviter. The first line that fits holds, so a wallet is always paid
 * from one fund a week, whatever else is true of it:
 *
 *   0. one of the team's own: nothing, and counted nowhere
 *   1. said by a person to be unproven: the pool
 *   2. x_list, path_b: in full (or their limit); manual: its limit
 *   3. path_a: its limit
 *   4. an X account made before the date: new_x's limit, from the second completed week
 *   5. early: its limit
 *   6. everyone else: the pool
 *
 * manual, path_a, new_x and early take part only where they have a limit; without
 * one the wallet goes on to the next line. So a wallet on the early list that has
 * such an X account is paid as early for its first week and as new_x from its second.
 *
 * One marked for review has the line it would have without the mark, and waits:
 * the pool's share meanwhile, and the rest of its own once it is cleared (workOut).
 * Letting in by hand is itself the proof, so `manual` in review is no line yet.
 */
export function placeOf(w: Pick<WeekWallet, "team" | "standing" | "source" | "oldX" | "before">, caps: Payout["caps"]): Place {
  if (w.team) return { standing: "team", source: null, fund: "team" };
  const review = w.standing === "review";
  const source = review && w.source === "manual" ? null : w.source;
  if (source && w.standing === "unproven") return { standing: "unproven", source, fund: "pool" };
  const paid = (fund: Source): Place => ({ standing: review ? "review" : "proven", source: fund, fund });
  if (source === "x_list" || source === "path_b") return paid(source);
  if (source === "manual" && caps.manual !== undefined) return paid(source);
  if (source === "path_a" && caps.path_a !== undefined) return paid(source);
  if (w.oldX && caps.new_x !== undefined && w.before >= 1) return paid("new_x");
  if (source === "early" && caps.early !== undefined) return paid(source);
  const named = source ?? (w.oldX ? "new_x" : null);
  return { standing: review ? "review" : named ? "proven" : "unproven", source: named, fund: "pool" };
}

/** Whether the wallet paid by it is proven: an invite counts only between two that are. */
export const isProven = (fund: Fund) => fund !== "pool" && fund !== "early" && fund !== "team";

export interface WeekResult {
  address: string;
  standing: Place["standing"];
  source: Source | null;
  blocked: boolean;
  complete: boolean;
  /** What each step asks for, before any limit. */
  option: number;
  visit: number;
  learn: number;
  start: number;
  fund: Fund;
  /** What is granted within the limits: for the week, and of the start bonus. In review, out of the pool. */
  week: number;
  bonus: number;
  /** Why it waits for a person, or null. */
  review: string | null;
  /** What its own fund would grant: paid when a person clears it. The same as above when it is not in review. */
  ownWeek: number;
  ownBonus: number;
}

/** Whether a position opened then completes the week: 72 hours before the fixing or more. */
export const inTime = (week: string, openedAt: number) => expiryOf(week) - openedAt >= MIN_LEAD_SEC;

function steps(week: string, w: WeekWallet) {
  const none = { complete: false, option: 0, visit: 0, learn: 0, start: 0 };
  if (w.blocked || w.team) return none;
  const carried = w.positions.filter((p) => p.ended === "settled" && inTime(week, p.openedAt));
  if (!carried.length) return none;
  // Another day than the one it was opened on, inside this week: a day counts for one week only.
  const opened = dayOf(Math.min(...carried.map((p) => p.openedAt)));
  const first = dayOf(opensAt(week));
  const visited = w.visits.some((d) => d > opened && d >= first && d <= week);
  return {
    complete: true,
    option: OPTION_WP,
    visit: visited ? VISIT_WP : 0,
    learn: w.learned ? LEARN_WP : 0,
    start: w.before === 1 && !w.hadStart ? START_WP : 0,
  };
}

/** Who gets the last whole WP of a limit when shares come out even: by week, so it is not always the same wallets. */
const draw = (week: string, address: string) => createHash("sha256").update(`${week}:${address}`).digest("hex");

/**
 * Shares `limit` between demands in proportion, in whole WP. In full when all
 * of them fit. Otherwise every share is rounded down and what that leaves goes,
 * one WP each, to the largest remainders, so the sum is the limit and no share
 * passes its demand.
 */
export function share(week: string, demands: readonly { address: string; wp: number }[], limit: number): Map<string, number> {
  const sum = demands.reduce((n, d) => n + d.wp, 0);
  if (sum <= limit) return new Map(demands.map((d) => [d.address, d.wp]));
  const parts = demands.map((d) => ({
    address: d.address,
    wp: Math.floor((d.wp * limit) / sum),
    rest: (d.wp * limit) % sum,
    draw: draw(week, d.address),
  }));
  let left = limit - parts.reduce((n, p) => n + p.wp, 0);
  parts.sort((a, b) => b.rest - a.rest || (a.draw < b.draw ? -1 : 1));
  for (const p of parts) {
    if (left <= 0 || p.rest === 0) break;
    p.wp += 1;
    left -= 1;
  }
  return new Map(parts.map((p) => [p.address, p.wp]));
}

export type Limits = Pick<Payout, "pool" | "caps"> & Partial<Pick<Payout, "reviewReserve" | "poolBy">>;

/**
 * Every wallet's week, by address. A wallet in review takes part twice: in the
 * pool, for what it is granted meanwhile, and in its own fund, for what it gets
 * when cleared. So neither limit can be passed however a review ends.
 *
 * With a reserve for reviews its own fund is shared by the others alone, however
 * many are in review, and it would get what they got for the same steps: the
 * part of that over the pool's share is the reserve's to pay (weeklyStore.ts).
 *
 * With the pool by joining week, the weeks take equal parts, the one that asks for
 * least first, and what it leaves goes to the others.
 */
export function workOut(week: string, wallets: readonly WeekWallet[], limits: Limits, checked: boolean): WeekResult[] {
  const rows = [...wallets]
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .map((w): WeekResult => ({
      address: w.address,
      ...placeOf(w, limits.caps),
      blocked: w.blocked && !w.team,
      ...steps(week, w),
      week: 0,
      bonus: 0,
      review: w.hit,
      ownWeek: 0,
      ownBonus: 0,
    }))
    .map((r) => (r.complete ? { ...r, review: r.review ?? (r.standing === "review" ? MARKED : !checked && r.fund !== "pool" && restsOnX(r.source) ? UNCHECKED : null) } : { ...r, review: null }));
  if (new Set(rows.map((r) => r.address)).size !== rows.length) throw new Error("a wallet is listed twice");

  const asks = (r: WeekResult) => r.option + r.visit + r.learn + r.start;
  const grant = (of: WeekResult[], limit: number, own: boolean) => {
    const shares = share(week, of.map((r) => ({ address: r.address, wp: asks(r) })), limit);
    for (const r of of) {
      const wp = shares.get(r.address) ?? 0;
      const bonus = Math.floor((wp * r.start) / asks(r));
      if (own) [r.ownWeek, r.ownBonus] = [wp - bonus, bonus];
      if (!own || !r.review) [r.week, r.bonus] = [wp - bonus, bonus];
    }
  };
  const done = rows.filter((r) => r.complete);
  for (const fund of new Set(done.map((r) => r.fund))) {
    if (fund === "pool" || fund === "team") continue;
    const [all, cap] = [done.filter((r) => r.fund === fund), limits.caps[fund] ?? Infinity];
    if (typeof limits.reviewReserve !== "number") {
      grant(all, cap, true);
      continue;
    }
    const free = all.filter((r) => !r.review);
    grant(free, cap, true);
    const sum = free.reduce((n, r) => n + asks(r), 0);
    for (const r of all) {
      if (!r.review) continue;
      const wp = sum <= cap ? asks(r) : Math.floor((asks(r) * cap) / sum);
      r.ownBonus = Math.floor((wp * r.start) / asks(r));
      r.ownWeek = wp - r.ownBonus;
    }
  }
  const open = done.filter((r) => r.fund === "pool" || r.review);
  if (limits.poolBy !== "joined") grant(open, limits.pool, false);
  else {
    const joined = new Map(wallets.map((w) => [w.address, w.joined]));
    const by = new Map<string, WeekResult[]>();
    for (const r of open) {
      const key = joined.get(r.address)!;
      const of = by.get(key);
      if (of) of.push(r);
      else by.set(key, [r]);
    }
    const groups = [...by]
      .map(([key, of]) => ({ key, of, sum: of.reduce((n, r) => n + asks(r), 0) }))
      .sort((a, b) => a.sum - b.sum || (a.key < b.key ? -1 : 1));
    let left = limits.pool;
    groups.forEach((g, i) => {
      const part = Math.min(g.sum, Math.floor(left / (groups.length - i)));
      left -= part;
      grant(g.of, part, false);
    });
  }
  for (const r of done) if (r.fund === "pool") [r.ownWeek, r.ownBonus] = [r.week, r.bonus];
  return rows;
}

export interface WeekTotals {
  /** With a position for the week, the team's own left out: those are counted in `team` and nowhere else. */
  wallets: number;
  team: number;
  complete: number;
  blocked: number;
  /** Paid from a source that is a proof, and the others. */
  proven: number;
  unproven: number;
  /** Of both, waiting for a person or for the check. */
  review: number;
  /** WP that clearing every review would add to what is granted. */
  onClear: number;
  visits: number;
  learned: number;
  bonuses: number;
  /** WP asked for and granted, by who shares a limit: "pool" or the source. */
  by: Record<string, { wallets: number; asked: number; granted: number }>;
  granted: number;
}

export function totals(rows: readonly WeekResult[]): WeekTotals {
  const t: WeekTotals = { wallets: 0, team: 0, complete: 0, blocked: 0, proven: 0, unproven: 0, review: 0, onClear: 0, visits: 0, learned: 0, bonuses: 0, by: {}, granted: 0 };
  for (const r of rows) {
    if (r.standing === "team") {
      t.team++;
      continue;
    }
    t.wallets++;
    if (r.blocked) t.blocked++;
    if (!r.complete) continue;
    t.complete++;
    t[isProven(r.fund) ? "proven" : "unproven"]++;
    if (r.review) {
      t.review++;
      t.onClear += Math.max(0, r.ownWeek + r.ownBonus - r.week - r.bonus);
    }
    if (r.visit) t.visits++;
    if (r.learn) t.learned++;
    if (r.start) t.bonuses++;
    const g = (t.by[r.review ? "pool" : r.fund] ??= { wallets: 0, asked: 0, granted: 0 });
    g.wallets++;
    g.asked += r.option + r.visit + r.learn + r.start;
    g.granted += r.week + r.bonus;
    t.granted += r.week + r.bonus;
  }
  return t;
}

/** An inviter's part of what a friend's week paid (the start bonus is not part of it), within what is left of the season's limit. */
export const referralShare = (weekPaid: number, usedThisSeason: number) =>
  Math.max(0, Math.min(Math.floor((weekPaid * REFERRAL_PCT) / 100), REFERRAL_SEASON_WP - usedThisSeason));
