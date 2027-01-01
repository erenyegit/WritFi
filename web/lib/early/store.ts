import { randomInt } from "node:crypto";

import { getAddress, parseEventLogs } from "viem";

import { coreAbi } from "@/lib/abi";
import { deployment } from "@/lib/deployments";
import { publicClient } from "@/lib/desk/client";
import { ARTICLE_POST_ID, BETA_POST_ID, X_HANDLE, X_POST_ID } from "@/lib/site";

import {
  CONTEST_ID,
  CONTEST_QUEST,
  contestEntries,
  ContestRefused,
  contestSettings,
  enterContest,
  entryOf,
  setContest,
} from "./contest";
import { getDb, type Db, type Query } from "./db";
import { EarlyError } from "./errors";
import { postIdFromSetting } from "./postLink";
import { heldFilter } from "./wpHold";
import {
  audienceTier,
  CODE_ALPHABET,
  isCode,
  MIN_X_ACCOUNT_DAYS,
  questById,
  REFERRAL_BASE_LIMIT,
  REFERRAL_BASE_WP,
  VERIFIED_BONUS_WP,
  X_STEPS,
  type AnnouncementId,
  type QuestId,
} from "./quests";
import { judgeReply, recordReply, REPLY_QUEST, replyClaimedElsewhere } from "./replyQuest";
import { countTrades, extraTradePoints, TRADE_TOTALS_SQL, type TradeCount } from "./tradePoints";
import { accountView, stepOutcome } from "./heldView";
import { JOINED_WEEKLY, weeklyLive } from "./weekly";
import { earlierPositions, startPaid, weeklyView, type WeeklyView } from "./weeklyStore";
import { creditOnce, lockWpState, referralBlock, stopsEnforced, wpState } from "./wpStop";
import { teamAmong } from "./wpTeam";
import type { Account, Board, ExportRow, Signal } from "./types";
import { dueFirstOptions, holdFirstOption, markSettled, readChecked, recordChecked, waiting } from "./wpPending";
import { followCheckReady, followsUs } from "./xfollow";
import { likeFromCode, xConnectReady, type LikeRead, type XProfile } from "./xoauth";
import {
  postCheckReady,
  postedAt,
  postFacts,
  postIdFrom,
  repliedBy,
  replyFacts,
  repostedBy,
  type ReplyFound,
} from "./xpost";

/** The testnet step is listed but stays closed until the desk's maker is funded. */
export const testnetQuestOpen = () => process.env.EARLY_TESTNET_QUEST === "on";

/** X accounts are linked by signing in to them (Sign in with X); referrals qualify that way. */
export const xConnectOpen = () => xConnectReady();

/** The X steps are checked on X against the linked account, so they need both sets of X keys. */
export const followQuestOpen = () => xConnectReady() && followCheckReady();
export const postQuestOpen = () => xConnectReady() && postCheckReady();

let finalWaveWarned = false;

/**
 * The final wave's announcement on X, from EARLY_FINAL_WAVE_POST: the link of
 * the new announcement (the post quoting the first wave's) or its id, set once
 * the post is live. Until then its step is not listed and cannot be verified.
 * The setting is read as text only, with no call to X: a link must name
 * @Writ_Fi (or be X's i/status form, which names no account), and the id must
 * not be a post another step already asks for, such as the quoted first-wave
 * post. That catches a wrong link pasted by mistake; it does not check who
 * wrote the post, so a bare id is taken as given.
 */
export function finalWavePostId(): string | null {
  const raw = process.env.EARLY_FINAL_WAVE_POST ?? "";
  if (!raw.trim()) return null;
  const id = postIdFromSetting(raw, X_HANDLE);
  if (id && ![X_POST_ID, ARTICLE_POST_ID, BETA_POST_ID].includes(id)) return id;
  if (!finalWaveWarned) {
    finalWaveWarned = true;
    console.error(
      "[early] EARLY_FINAL_WAVE_POST is not a post id or a link naming @Writ_Fi, or it is a post another step uses; its step stays hidden.",
    );
  }
  return null;
}

let fridayWarned = false;

/**
 * The Friday settlement post on X, from EARLY_FRIDAY_SETTLEMENT_POST: its link
 * or id, set once the post is live. Until then the step is not listed and
 * cannot be verified. Read as text only, like EARLY_FINAL_WAVE_POST: a link
 * must name @Writ_Fi (or be the i/status form), and the id must not be a post
 * another step already asks for.
 */
export function fridayPostId(): string | null {
  const raw = process.env.EARLY_FRIDAY_SETTLEMENT_POST ?? "";
  if (!raw.trim()) return null;
  const id = postIdFromSetting(raw, X_HANDLE);
  if (id && ![X_POST_ID, ARTICLE_POST_ID, BETA_POST_ID, finalWavePostId()].includes(id)) return id;
  if (!fridayWarned) {
    fridayWarned = true;
    console.error(
      "[early] EARLY_FRIDAY_SETTLEMENT_POST is not a post id or a link naming @Writ_Fi, or it is a post another step uses; its step stays hidden.",
    );
  }
  return null;
}

let settledWarned = false;

/**
 * The December settlements post on X, from EARLY_DECEMBER_SETTLEMENTS_POST:
 * its link or id, set once the post is live. Until then the step is not listed
 * and cannot be verified. Read as text only, like EARLY_FRIDAY_SETTLEMENT_POST:
 * a link must name @Writ_Fi (or be the i/status form), and the id must not be a
 * post another step already asks for.
 */
export function settledPostId(): string | null {
  const raw = process.env.EARLY_DECEMBER_SETTLEMENTS_POST ?? "";
  if (!raw.trim()) return null;
  const id = postIdFromSetting(raw, X_HANDLE);
  if (id && ![X_POST_ID, ARTICLE_POST_ID, BETA_POST_ID, finalWavePostId(), fridayPostId()].includes(id)) return id;
  if (!settledWarned) {
    settledWarned = true;
    console.error(
      "[early] EARLY_DECEMBER_SETTLEMENTS_POST is not a post id or a link naming @Writ_Fi, or it is a post another step uses; its step stays hidden.",
    );
  }
  return null;
}

/** Why linking an X account was refused, for the message the page shows. */
export class XLinkError extends Error {
  constructor(readonly reason: "taken" | "locked") {
    super(reason);
  }
}

const pointsFor = (id: QuestId) => questById(id)!.points;

function newCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

const isUniqueViolation = (err: unknown) => (err as { code?: unknown })?.code === "23505";

/** Credits a step once. Returns false when it was already done, or the wallet earns no WP (wpStop.ts). */
const award = async (q: Query, address: string, quest: QuestId, detail: string | null) =>
  (await creditOnce(q, { address, quest, points: pointsFor(quest), detail })) === "credited";

const credited = async (q: Query, address: string, quest: QuestId) =>
  (await q(`select 1 from early_quests where address = $1 and quest = $2`, [address, quest])).length > 0;

/** A step's outcome after its check passed: `done` names the WP, so only when they are on the pass (heldView.ts). */
const outcomeOf = async <T>(q: Query, address: string, quest: QuestId, done: T, plain: T) => {
  const paid = await q(`select 1 from early_quests where address = $1 and quest = $2 and points > 0`, [address, quest]);
  return stepOutcome(paid.length > 0, (await wpState(q, address)).blocked, done, plain);
};

/** The wallet's X account changed while X was being asked about the one before. */
export class XSwitched extends EarlyError {
  constructor() {
    super("Your linked X account changed while we were checking. Check again.", 409);
  }
}

/**
 * Credits a step that X confirmed for the account `xId`. X takes a while to
 * answer, and until a step is credited the wallet can switch to another X
 * account: credited then, the account checked would be free to earn the step
 * for a second wallet. So the link is read again before the credit commits, and
 * a wallet that has switched keeps none of it, whatever else the transaction
 * wrote. Last, with the row locked: a switch still to come waits, then finds
 * the step credited. Not `for update`, which another step's credit for the same
 * wallet, holding the row's key by its foreign key, would deadlock with.
 */
async function awardX(q: Query, address: string, xId: string, quest: QuestId, detail: string | null) {
  await award(q, address, quest, detail);
  const [now] = await q<{ x_id: string | null }>(`select x_id from early_users where address = $1 for no key update`, [address]);
  if (now?.x_id !== xId) throw new XSwitched();
}

async function xStepCredited(q: Query, address: string) {
  for (const quest of X_STEPS) if (await credited(q, address, quest)) return true;
  return false;
}

/**
 * First sign-in creates the account, which is the first step, and records
 * whose invite link brought the person. Later sign-ins change nothing, so the
 * inviter can never be changed.
 */
export async function signIn(wallet: string, ref: string | null) {
  const address = wallet.toLowerCase();
  const code = ref?.trim().toUpperCase() ?? "";
  const db = await getDb();
  await db.tx(async (q) => {
    if ((await q(`select 1 from early_users where address = $1`, [address])).length) return;
    const referrer = isCode(code)
      ? ((await q<{ address: string }>(`select address from early_users where code = $1`, [code]))[0]?.address ?? null)
      : null;
    for (let attempt = 0; ; attempt++) {
      const created = await q(
        `insert into early_users (address, code, referred_by) values ($1, $2, $3)
         on conflict do nothing returning address`,
        [address, newCode(), referrer],
      );
      if (created.length) break;
      // Either a parallel sign-in created the account, or the code was taken.
      if ((await q(`select 1 from early_users where address = $1`, [address])).length) return;
      if (attempt >= 4) throw new Error("could not allocate an invite code");
    }
    // Under the weekly path joining is on record and brings nothing.
    if (weeklyLive()) await creditOnce(q, { address, quest: "waitlist", points: 0, detail: JOINED_WEEKLY });
    else await award(q, address, "waitlist", null);
  });
}

type RewardRow = {
  x_username: string | null;
  base_wp: number;
  audience_wp: number;
  verified_wp: number;
  total_wp: number;
  x_followers: number | null;
  created_at: Date | string;
};

const toSignal = (r: RewardRow): Signal => ({
  username: r.x_username ?? "",
  base: r.base_wp,
  audience: r.audience_wp,
  verified: r.verified_wp,
  total: r.total_wp,
  tier: r.audience_wp > 0 ? (audienceTier(r.x_followers ?? 0)?.label ?? null) : null,
  at: new Date(r.created_at).toISOString(),
});

/** Joining under the weekly path: on record, but no step that ever brought this wallet WP. */
const joinedWeekly = (r: { quest: string; detail: string | null }) => r.quest === "waitlist" && r.detail === JOINED_WEEKLY;

/** This desk's contract, as the weekly path's records name it. */
const CONTRACT = { chainId: deployment.chainId, address: deployment.core.toLowerCase() };

/** The week for the page (weeklyStore.ts), signed in or not; null until the weekly path pays. */
export async function weeklyFor(wallet: string | null): Promise<WeeklyView | null> {
  const rules = weeklyLive();
  if (!rules) return null;
  const { query } = await getDb();
  const address = wallet?.toLowerCase() ?? null;
  const blocked = !!address && ((await wpState(query, address)).blocked || (await teamAmong(query, [address])).size > 0);
  return weeklyView(query, CONTRACT, rules, address, blocked);
}

export async function getAccount(wallet: string): Promise<Account | null> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  const [user] = await db.query<{
    code: string;
    points: number;
    referrals: number;
    x_handle: string | null;
    x_id: string | null;
    referred_by: string | null;
    hidden: boolean;
    article_opened_at: Date | string | null;
  }>(
    `select code, points, referrals, x_handle, x_id, referred_by, hidden, article_opened_at
       from early_users where address = $1`,
    [address],
  );
  if (!user) return null;

  const [quests, [standing], [invites], [earned], recent, [trades], [gifts], entry, wp, first, [friends]] = await Promise.all([
    db.query<{ quest: QuestId; points: number; detail: string | null }>(
      `select quest, points, detail from early_quests where address = $1 order by done_at`,
      [address],
    ),
    db.query<{ rank: number; total: number }>(
      `select
         (select count(*)::int from early_users o
           where not o.hidden
             and (o.points > me.points or (o.points = me.points and o.joined_at < me.joined_at))) + 1 as rank,
         (select count(*)::int from early_users where not hidden) as total
       from early_users me where me.address = $1`,
      [address],
    ),
    db.query<{ joined: number }>(`select count(*)::int as joined from early_users where referred_by = $1`, [address]),
    db.query<{ points: number }>(
      `select coalesce(sum(total_wp), 0)::int as points from early_referral_rewards
        where referrer = $1 and status = 'qualified'`,
      [address],
    ),
    db.query<RewardRow>(
      `select x_username, base_wp, audience_wp, verified_wp, total_wp, x_followers, created_at
         from early_referral_rewards where referrer = $1 and status = 'qualified'
        order by created_at desc limit 5`,
      [address],
    ),
    db.query<{ counted: number; legacy_credited: number; wp: number }>(TRADE_TOTALS_SQL,
      [address, deployment.chainId, deployment.core.toLowerCase()],
    ),
    db.query<{ points: number }>(
      `select coalesce(sum(points), 0)::int as points from early_quests where address = $1 and quest like 'gift:%'`,
      [address],
    ),
    entryOf(db.query, address),
    wpState(db.query, address),
    waiting(db.query, address),
    // A friend stopped or held since then will not pay, so it is not shown as waiting.
    db.query<{ n: number; bonus: number }>(
      `select count(*)::int as n, coalesce(sum(r.audience_wp + r.verified_wp), 0)::int as bonus
         from early_referral_rewards r
        where r.referrer = $1 and r.status = 'pending'
          and not ($2 and exists (select 1 from early_wp_stops s where s.address = r.referred and s.released_at is null))`,
      [address, stopsEnforced()],
    ),
  ]);
  const freeBase = Math.min(friends.n, Math.max(0, REFERRAL_BASE_LIMIT - user.referrals));

  const account: Account = {
    address: getAddress(address),
    code: user.code,
    points: user.points,
    rank: user.hidden ? null : standing.rank,
    total: standing.total,
    referrals: { counted: user.referrals, joined: invites.joined, points: earned.points, recent: recent.map(toSignal) },
    x: user.x_id ? user.x_handle : null,
    // A contest entry is not a credited step, but the step is done once it is sent.
    done: [...quests.filter((r) => !joinedWeekly(r)).map((r) => r.quest), ...(entry ? [CONTEST_QUEST as QuestId] : [])],
    invited: user.referred_by !== null,
    articleOpened: user.article_opened_at !== null,
    trades: { counted: trades.counted, extra: extraTradePoints({ legacyCredited: trades.legacy_credited, wp: trades.wp }) },
    gifts: gifts.points,
    pending:
      first || friends.n
        ? { firstOption: first?.points ?? 0, after: first?.due ?? null, friends: friends.n, friendsPoints: freeBase * REFERRAL_BASE_WP + friends.bonus }
        : null,
    contest: entry ? { url: entry.url, submittedAt: entry.submittedAt.toISOString() } : null,
    breakdown: true,
  };
  // A step done while the wallet was stopped is on record at 0 WP: the page would name its usual WP.
  const unpaid = quests.some((r) => r.points === 0 && !joinedWeekly(r) && (questById(r.quest)?.points ?? 0) > 0);
  return accountView(account, wp.blocked || unpaid);
}

/** What a gift of Writ Points does, or would do in a preview. Wallets are checksummed. */
export interface GiftPlan {
  id: string;
  points: number;
  /** Credited by this call, or that a preview would credit. */
  credit: string[];
  /** Had this gift already: a gift is given once per wallet. */
  already: string[];
  /** No Early access account, so nothing to credit. */
  missing: string[];
  /** WP held after a review (wpHold.ts), so nothing to credit. */
  held: string[];
  /** Stopped by a rule (wpStop.ts): given, the gift is on record at 0 WP and never brings any later. */
  stopped: string[];
}

const GIFT_ID = /^[a-z0-9][a-z0-9_-]{2,40}$/;
export const MAX_GIFT_WP = 1000;
const MAX_GIFT_WALLETS = 1000;

/**
 * A one-time gift of Writ Points from the team, such as the beta's first wave
 * getting 250 WP each. The gift's id makes it once per wallet: it is a row in
 * early_quests (quest "gift:<id>"), so giving it again to the same wallet adds
 * nothing. Without `apply` this only previews: it writes nothing and says who
 * would get it. Only the admin route calls it.
 */
export async function giftPoints(input: { id?: unknown; points?: unknown; wallets?: unknown; apply?: unknown }) {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!GIFT_ID.test(id)) throw new EarlyError("Name the gift with 3 to 41 lowercase letters, digits, - or _.", 400);
  const points = Number(input.points);
  if (!Number.isInteger(points) || points < 1 || points > MAX_GIFT_WP) {
    throw new EarlyError(`Points must be a whole number from 1 to ${MAX_GIFT_WP}.`, 400);
  }
  const wallets = [
    ...new Set(
      (Array.isArray(input.wallets) ? input.wallets : [])
        .filter((w): w is string => typeof w === "string" && /^0x[0-9a-fA-F]{40}$/.test(w))
        .map((w) => w.toLowerCase()),
    ),
  ];
  if (!wallets.length) throw new EarlyError("There is no wallet to give the gift to.", 400);
  if (wallets.length > MAX_GIFT_WALLETS) throw new EarlyError(`At most ${MAX_GIFT_WALLETS} wallets at a time.`, 400);
  const quest = `gift:${id}`;
  const apply = input.apply === true;

  const run = async (q: Query): Promise<GiftPlan> => {
    const plan: GiftPlan = { id, points, credit: [], already: [], missing: [], held: [], stopped: [] };
    // All at once, before the first credit (wpStop.ts, lock order).
    const states = await lockWpState(q, ...wallets);
    for (const [i, w] of wallets.entries()) {
      if (!(await q(`select 1 from early_users where address = $1`, [w])).length) {
        plan.missing.push(getAddress(w));
        continue;
      }
      const { held, stopped } = states[i];
      if (!apply) {
        const had = (await q(`select 1 from early_quests where address = $1 and quest = $2`, [w, quest])).length > 0;
        (held ? plan.held : had ? plan.already : stopped ? plan.stopped : plan.credit).push(getAddress(w));
        continue;
      }
      const done = await creditOnce(q, { address: w, quest, points, detail: "gift" }, states[i]);
      (held ? plan.held : done === "credited" ? plan.credit : done === "already" ? plan.already : plan.stopped).push(getAddress(w));
    }
    return plan;
  };
  const db = await getDb();
  return apply ? db.tx(run) : run(db.query);
}

export async function completeQuest(wallet: string, quest: string, input: { url?: unknown; answer?: unknown }) {
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (!(await db.query(`select 1 from early_users where address = $1`, [address])).length) {
    throw new EarlyError("Sign in first.", 401);
  }
  switch (quest) {
    case "follow_x":
      return confirmFollow(address);
    case "post_x":
      return confirmPost(address, typeof input.url === "string" ? input.url : "");
    case "repost_x":
      return confirmRepost(address);
    case "read_options_rewritten":
      return checkArticleAnswer(address, input.answer);
    case "testnet":
      return confirmTestnet(address);
    default:
      throw new EarlyError("There is no such step.", 404);
  }
}

/**
 * The post is looked up on X: its author must be the linked X account (by X
 * user id) and it must carry this account's invite link. A post counts for
 * one wallet only, and each post is read from X once.
 */
async function confirmPost(address: string, url: string) {
  if (!postQuestOpen()) throw new EarlyError("This step opens soon.", 409);
  const id = postIdFrom(url.slice(0, 300));
  if (!id) throw new EarlyError("Paste the link to your post. It looks like x.com/you/status/1234…");

  const db = await getDb();
  if (await credited(db.query, address, "post_x")) return;
  const [me] = await db.query<{ code: string; x_id: string | null; joined_at: Date | string }>(
    `select code, x_id, joined_at from early_users where address = $1`,
    [address],
  );
  if (!me.x_id) throw new EarlyError("Connect your X account first, then post from it.", 409);
  const xId = me.x_id;
  if ((await db.query(`select 1 from early_users where x_post_id = $1 and address <> $2`, [id, address])).length) {
    throw new EarlyError("That post is already linked to another wallet.", 409);
  }
  // The invite link is made at sign-in, so a post written before it cannot
  // carry it; no need to ask X. Ten minutes allow for clocks that disagree.
  if (postedAt(id) < new Date(me.joined_at).getTime() - 10 * 60_000) {
    throw new EarlyError(
      "That post is older than your sign-in here. Post the text from the button above, then paste the new link.",
      422,
    );
  }

  let facts;
  let spent = false;
  try {
    facts = await postFacts(id, async () => {
      await spendXCheck(db.query, address);
      spent = true;
    });
  } catch (err) {
    if (err instanceof EarlyError) throw err;
    console.error("[early] post lookup failed:", err instanceof Error ? err.message : err);
    if (spent) await refundXCheck(db.query, address);
    throw new EarlyError("X did not answer. Try again in a minute.", 503);
  }
  if (!facts) throw new EarlyError("We could not open that post. Check the link, and that your account is public.", 422);
  if (facts.authorId !== me.x_id) throw new EarlyError("We couldn't verify this post from your connected X account.", 422);
  if (!facts.codes.includes(me.code)) {
    throw new EarlyError(
      "We found your post, but not your invite link in it. Post the text from the button above, then paste the new link.",
      422,
    );
  }

  try {
    await db.tx(async (q) => {
      await lockWpState(q, address);
      await q(`update early_users set x_post_id = $2 where address = $1`, [address, id]);
      await awardX(q, address, xId, "post_x", `https://x.com/i/status/${id}`);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new EarlyError("That post is already linked to another wallet.", 409);
    throw err;
  }
}

/**
 * Credits the follow step to everyone whose linked X account now shows up in
 * the follower copy. Someone who checked while X could not be read (busy, or
 * reads paused for the day) is settled as soon as a later read, anyone's,
 * finds the follow, without having to press check again. Held wallets are left
 * out before the limit: they are never credited, so they would be due every
 * time, and enough of them would leave no room for anyone else.
 */
async function creditFoundFollowers() {
  if (!followQuestOpen()) return;
  try {
    const db = await getDb();
    const due = await db.query<{ address: string; x_id: string; x_handle: string | null }>(
      `with due as materialized (
         select u.address, u.x_id, u.x_handle from early_users u
           join early_x_followers f on f.x_id = u.x_id
          where not exists (select 1 from early_quests q where q.address = u.address and q.quest = 'follow_x'))
       select address, x_id, x_handle from due where ${await heldFilter(db.query, "address")} limit 200`,
    );
    for (const u of due) {
      await db
        .tx((q) => awardX(q, u.address, u.x_id, "follow_x", `@${u.x_handle ?? ""}`))
        .catch((err) => {
          // One wallet that switched accounts meanwhile is not the others' problem.
          if (!(err instanceof XSwitched)) throw err;
        });
    }
  } catch (err) {
    console.error("[early] crediting found followers failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * The repost is looked for on X, among the linked account's posts of the last
 * seven days, so a repost cannot be claimed for an account that is not yours.
 */
async function confirmRepost(address: string) {
  if (!postQuestOpen()) throw new EarlyError("This step opens soon.", 409);
  const db = await getDb();
  if (await credited(db.query, address, "repost_x")) return;
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me.x_id || !me.x_handle) {
    throw new EarlyError("Connect your X account first, so we know which account to check.", 409);
  }
  const xId = me.x_id;

  await spendXCheck(db.query, address);
  let found;
  try {
    found = await repostedBy(me.x_handle, me.x_id, X_POST_ID);
  } catch (err) {
    console.error("[early] repost check failed:", err instanceof Error ? err.message : err);
    await refundXCheck(db.query, address);
    throw new EarlyError("X did not answer. Try again in a minute.", 503);
  }
  if (!found) {
    throw new EarlyError(
      `We do not see a repost from @${me.x_handle} in the last 7 days. Repost, then check again in a minute.`,
      422,
    );
  }
  await db.tx((q) => awardX(q, address, xId, "repost_x", `@${me.x_handle}`));
}

/** How a like check came out; the page shows it from ?x=. */
export type LikeOutcome = "liked" | "likeseen" | "notliked" | "likeother" | "likenox" | "likelimit" | "likefailed";

/** A like read from X, or why there is none: the day's checks are spent, or X did not answer. */
type LikeCheck = LikeRead | "limit" | "failed";

const LIKE_OUTCOMES: Record<Exclude<LikeCheck, "yes">, LikeOutcome> = {
  no: "notliked",
  other: "likeother",
  limit: "likelimit",
  failed: "likefailed",
};

/** One like read on X, as one of the day's checks; a try X did not answer is given back. */
async function checkLike(
  query: Query,
  address: string,
  xId: string,
  postId: string,
  code: string,
  verifier: string,
  redirect: string,
): Promise<LikeCheck> {
  try {
    await spendXCheck(query, address);
  } catch (err) {
    if (err instanceof EarlyError) return "limit";
    throw err;
  }
  try {
    return await likeFromCode(code, verifier, redirect, xId, postId);
  } catch (err) {
    console.error("[early] like check failed:", err instanceof Error ? err.message : err);
    await refundXCheck(query, address);
    return "failed";
  }
}

/**
 * X keeps likes private and its list of who liked a post stops at 100 people,
 * so the like is read from the person's own side: one more Sign in with X, on
 * the account linked to the wallet, allowed to read that account's likes.
 */
export async function confirmLike(
  wallet: string,
  code: string,
  verifier: string,
  redirect: string,
): Promise<LikeOutcome> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (await credited(db.query, address, "like_x")) return outcomeOf(db.query, address, "like_x", "liked", "likeseen");
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me?.x_id) return "likenox";
  const xId = me.x_id;

  const read = await checkLike(db.query, address, xId, X_POST_ID, code, verifier, redirect);
  if (read !== "yes") return LIKE_OUTCOMES[read];
  await db.tx((q) => awardX(q, address, xId, "like_x", `@${me.x_handle ?? ""}`));
  return outcomeOf(db.query, address, "like_x", "liked", "likeseen");
}

/** The article step's answer. Kept here, on the server, so the page never carries it. */
const ARTICLE_ANSWER = "b";

export const articleAnswerRight = (answer: unknown) => answer === ARTICLE_ANSWER;

/** Notes that the account opened the article from the page; the first time is kept. */
export async function openArticle(wallet: string) {
  const db = await getDb();
  await db.query(`update early_users set article_opened_at = coalesce(article_opened_at, now()) where address = $1`, [
    wallet.toLowerCase(),
  ]);
}

/**
 * Checks the article step's answer before anything is read from X, so a
 * wrong one is told on the page and costs no X check. A right one goes on to
 * Sign in with X, where confirmArticle reads the like.
 */
async function checkArticleAnswer(address: string, answer: unknown) {
  if (!xConnectOpen()) throw new EarlyError("This step opens soon.", 409);
  const db = await getDb();
  if (await credited(db.query, address, "read_options_rewritten")) return;
  const [me] = await db.query<{ x_id: string | null; article_opened_at: Date | string | null }>(
    `select x_id, article_opened_at from early_users where address = $1`,
    [address],
  );
  if (!me.x_id) throw new EarlyError("Connect your X account to complete this mission.", 409);
  if (!me.article_opened_at) throw new EarlyError("Open the article first, then answer.", 409);
  if (!articleAnswerRight(answer)) {
    throw new EarlyError("That is not the answer. Have another look at the article and try again.", 422);
  }
}

/** How the article step came out; the page shows it from ?x=. */
export type ArticleOutcome =
  | "articledone"
  | "articleseen"
  | "articlenolike"
  | "articlenox"
  | "articleopen"
  | "articlewrong"
  | "likeother"
  | "likelimit"
  | "likefailed";

const ARTICLE_OUTCOMES: Record<Exclude<LikeCheck, "yes">, ArticleOutcome> = {
  no: "articlenolike",
  other: "likeother",
  limit: "likelimit",
  failed: "likefailed",
};

/**
 * The article step, back from Sign in with X: the article was opened from the
 * page, the answer is right, and the linked X account has liked the post
 * carrying the article, read from its own newest likes like the like step.
 * Everything that costs nothing is checked before X is read.
 */
export async function confirmArticle(
  wallet: string,
  answer: unknown,
  code: string,
  verifier: string,
  redirect: string,
): Promise<ArticleOutcome> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (await credited(db.query, address, "read_options_rewritten")) {
    return outcomeOf(db.query, address, "read_options_rewritten", "articledone", "articleseen");
  }
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null; article_opened_at: Date | string | null }>(
    `select x_handle, x_id, article_opened_at from early_users where address = $1`,
    [address],
  );
  if (!me?.x_id) return "articlenox";
  if (!me.article_opened_at) return "articleopen";
  if (!articleAnswerRight(answer)) return "articlewrong";
  const xId = me.x_id;

  const read = await checkLike(db.query, address, xId, ARTICLE_POST_ID, code, verifier, redirect);
  if (read !== "yes") return ARTICLE_OUTCOMES[read];
  await db.tx((q) => awardX(q, address, xId, "read_options_rewritten", `@${me.x_handle ?? ""}`));
  return outcomeOf(db.query, address, "read_options_rewritten", "articledone", "articleseen");
}

export type AnnouncementOutcome =
  | "announcedone"
  | "announceseen"
  | "finalwavedone"
  | "finalwaveseen"
  | "announcenolike"
  | "announcenorepost"
  | "announcenoreply"
  | "announcenoboth"
  | "announcereplyunknown"
  | "announcenorepostreplyunknown"
  | "announcefailed"
  | "off"
  | "likenox"
  | "likeother"
  | "likelimit"
  | "likefailed";

const ANNOUNCE_LIKE_OUTCOMES: Record<Exclude<LikeCheck, "yes">, AnnouncementOutcome> = {
  no: "announcenolike",
  other: "likeother",
  limit: "likelimit",
  failed: "likefailed",
};

/**
 * Each announcement step's post on X (null while it is not set), the outcome
 * that says the step is done and its WP added, and the one that says it was
 * checked, naming no WP (heldView.ts stepOutcome).
 */
const ANNOUNCEMENTS: Record<
  AnnouncementId,
  { post: () => string | null; done: AnnouncementOutcome; plain: AnnouncementOutcome }
> = {
  beta_announcement: { post: () => BETA_POST_ID, done: "announcedone", plain: "announceseen" },
  final_wave: { post: finalWavePostId, done: "finalwavedone", plain: "finalwaveseen" },
};

/**
 * An announcement step, back from Sign in with X: the linked X account has
 * liked the step's post (read from its own newest likes, like the like step),
 * reposted it (like the repost step) and replied to it directly (repliedBy).
 * All three are checked in one go and the step is credited only when all three
 * are there, so nothing is half credited; the outcome says what is missing. The
 * like comes first: when it is not there, the two searches are not made, though
 * the profile and likes read for it are already billed. One of the wallet's
 * daily checks on X covers the whole go; when X does not answer it is given
 * back to the wallet (the X API credit used is not).
 */
export async function confirmAnnouncement(
  wallet: string,
  step: AnnouncementId,
  code: string,
  verifier: string,
  redirect: string,
): Promise<AnnouncementOutcome> {
  const { post, done, plain } = ANNOUNCEMENTS[step];
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (await credited(db.query, address, step)) return outcomeOf(db.query, address, step, done, plain);
  const postId = post();
  if (!postQuestOpen() || !postId) return "off";
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me?.x_id || !me.x_handle) return "likenox";
  const xId = me.x_id;

  const read = await checkLike(db.query, address, xId, postId, code, verifier, redirect);
  if (read !== "yes") return ANNOUNCE_LIKE_OUTCOMES[read];
  let reposted: boolean;
  let replied: ReplyFound;
  try {
    [reposted, replied] = await Promise.all([
      repostedBy(me.x_handle, me.x_id, postId),
      repliedBy(me.x_handle, me.x_id, postId),
    ]);
  } catch (err) {
    console.error("[early] announcement check failed:", err instanceof Error ? err.message : err);
    await refundXCheck(db.query, address);
    return "announcefailed";
  }
  // "unknown": the reply search stopped at its page limit with more left; that is not "no reply".
  if (replied === "unknown") return reposted ? "announcereplyunknown" : "announcenorepostreplyunknown";
  if (!reposted && replied === "no") return "announcenoboth";
  if (!reposted) return "announcenorepost";
  if (replied === "no") return "announcenoreply";
  await db.tx((q) => awardX(q, address, xId, step, `@${me.x_handle}`));
  return outcomeOf(db.query, address, step, done, plain);
}

export type SettledOutcome = "settleddone" | "settledseen" | "settlednolike" | "off" | "likenox" | "likeother" | "likelimit" | "likefailed";

const SETTLED_LIKE_OUTCOMES: Record<Exclude<LikeCheck, "yes">, SettledOutcome> = {
  no: "settlednolike",
  other: "likeother",
  limit: "likelimit",
  failed: "likefailed",
};

/**
 * "December settlements on X", back from Sign in with X: the linked X account
 * has liked the post (read from its own newest likes, like the like step).
 * Nothing else is asked: no repost, no reply, and no search with the site's own
 * X keys. Like the like step, it costs one of the wallet's daily checks on X.
 */
export async function confirmSettledLike(
  wallet: string,
  code: string,
  verifier: string,
  redirect: string,
): Promise<SettledOutcome> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (await credited(db.query, address, "december_settlements")) {
    return outcomeOf(db.query, address, "december_settlements", "settleddone", "settledseen");
  }
  const postId = settledPostId();
  if (!xConnectOpen() || !postId) return "off";
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me?.x_id) return "likenox";
  const xId = me.x_id;

  const read = await checkLike(db.query, address, xId, postId, code, verifier, redirect);
  if (read !== "yes") return SETTLED_LIKE_OUTCOMES[read];
  await db.tx((q) => awardX(q, address, xId, "december_settlements", `@${me.x_handle ?? ""}`));
  return outcomeOf(db.query, address, "december_settlements", "settleddone", "settledseen");
}

export type ReplyOutcome =
  | "fridaydone"
  | "fridayseen"
  | "replytaken"
  | "replygone"
  | "replyother"
  | "replynotdirect"
  | "replynolike"
  | "replyfailed"
  | "off"
  | "likenox"
  | "likeother"
  | "likelimit"
  | "likefailed";

const REPLY_LIKE_OUTCOMES: Record<Exclude<LikeCheck, "yes">, ReplyOutcome> = {
  no: "replynolike",
  other: "likeother",
  limit: "likelimit",
  failed: "likefailed",
};

/**
 * "Friday settlement on X", back from Sign in with X with the reply link the
 * person pasted (replyQuest.ts). The free checks come first: the step is not
 * done yet, its post is set, the wallet has an X account, and no other wallet
 * has claimed this reply. Then the like (read from the account's own newest
 * likes, like the like step) and the reply itself (one post read: written by
 * the linked account, a reply to the post itself). The credit and the claim are
 * one transaction, so a reply claimed twice at once is credited once. What the
 * reply says is not judged. One of the wallet's daily checks on X covers the
 * whole go; when X does not answer it is given back.
 */
export async function confirmFridayReply(
  wallet: string,
  replyId: string,
  code: string,
  verifier: string,
  redirect: string,
): Promise<ReplyOutcome> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (await credited(db.query, address, REPLY_QUEST)) return outcomeOf(db.query, address, REPLY_QUEST, "fridaydone", "fridayseen");
  const postId = fridayPostId();
  if (!postQuestOpen() || !postId) return "off";
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me?.x_id) return "likenox";
  if (await replyClaimedElsewhere(db.query, replyId, address)) return "replytaken";

  const read = await checkLike(db.query, address, me.x_id, postId, code, verifier, redirect);
  if (read !== "yes") return REPLY_LIKE_OUTCOMES[read];
  let verdict;
  try {
    verdict = judgeReply(await replyFacts(replyId), me.x_id, postId);
  } catch (err) {
    console.error("[early] reply check failed:", err instanceof Error ? err.message : err);
    await refundXCheck(db.query, address);
    return "replyfailed";
  }
  if (verdict === "gone") return "replygone";
  if (verdict === "other") return "replyother";
  if (verdict === "notdirect") return "replynotdirect";

  const xId = me.x_id;
  const claimed = await db.tx(async (q) => {
    await lockWpState(q, address);
    if (!(await recordReply(q, { address, xId, replyId }))) return false;
    await awardX(q, address, xId, REPLY_QUEST, `@${me.x_handle ?? ""} ${replyId}`);
    return true;
  });
  if (claimed) return outcomeOf(db.query, address, REPLY_QUEST, "fridaydone", "fridayseen");
  // Lost a race: this wallet was credited meanwhile, or another wallet claimed the same reply.
  return (await credited(db.query, address, REPLY_QUEST))
    ? outcomeOf(db.query, address, REPLY_QUEST, "fridaydone", "fridayseen")
    : "replytaken";
}

/**
 * Every check that reads X costs the app's credit, and anyone signed in could
 * press one again and again. A real step needs one check, or a few when a post
 * has just been made or a link is pasted wrong; this many a day per wallet,
 * across the post, like and repost steps, leaves room for that. Posts already
 * read before are free and not counted.
 */
const X_CHECKS_PER_DAY = 20;

async function spendXCheck(query: Query, address: string) {
  const rows = await query(
    `update early_users
        set post_checks = case when post_checks_day = current_date then post_checks + 1 else 1 end,
            post_checks_day = current_date
      where address = $1 and (post_checks_day is distinct from current_date or post_checks < $2)
      returning post_checks`,
    [address, X_CHECKS_PER_DAY],
  );
  if (rows.length === 0) {
    throw new EarlyError(`That is ${X_CHECKS_PER_DAY} checks on X today, the daily limit. Try again tomorrow.`, 429);
  }
}

/** X answered nothing, so the try does not count against the day's checks. */
const refundXCheck = (query: Query, address: string) =>
  query(
    `update early_users set post_checks = greatest(post_checks - 1, 0)
      where address = $1 and post_checks_day = current_date`,
    [address],
  ).catch(() => {});

/**
 * The follow is checked on X for the linked X account, so nobody can claim a
 * follow for an account that is not theirs. Linking checks it once already;
 * this is the button for checking again.
 */
async function confirmFollow(address: string) {
  if (!followQuestOpen()) throw new EarlyError("This step opens soon.", 409);
  const db = await getDb();
  const [me] = await db.query<{ x_handle: string | null; x_id: string | null }>(
    `select x_handle, x_id from early_users where address = $1`,
    [address],
  );
  if (!me.x_id) throw new EarlyError("Connect your X account first, so we know which account to check.", 409);
  const xId = me.x_id;
  const handle = me.x_handle ?? "";
  const found = await followsUs(handle, xId);
  await creditFoundFollowers();
  if (found === "busy") throw new EarlyError("We could not check X just now. Try again in a few minutes.", 503);
  if (found === "paused") {
    throw new EarlyError(
      "Follow checks are paused until 00:00 UTC, when X's daily limit resets. Your follow is safe: check again after that.",
      503,
    );
  }
  if (found === "soon") {
    throw new EarlyError("We read new followers once a minute. If you just followed, check again in a minute.", 422);
  }
  if (found === "no") {
    throw new EarlyError(
      `We do not see @${handle} among @${X_HANDLE}'s followers yet. Follow, then check again in a minute.`,
      422,
    );
  }
  await db.tx((q) => awardX(q, address, xId, "follow_x", `@${handle}`));
}

/**
 * Links the X account that Sign in with X proved to the signed-in wallet, with
 * the profile snapshot read at sign-in: one X account per wallet and one wallet
 * per X account, by X user id. Until an X step is credited or the account's own
 * referral is decided, the wallet can switch to another X account; after that
 * the link is fixed. Linking decides the referral (Bring the Signal) in the same
 * transaction: linked with the referral undecided, an invited wallet would look
 * settled to the page, which then offers no way to link again, and the inviter
 * would never be paid. The follow is checked right after. Returns how the
 * referral went, for the page.
 */
export async function linkX(wallet: string, x: XProfile): Promise<"qualified" | "too_new" | null> {
  const address = wallet.toLowerCase();
  const db = await getDb();
  let referral: "qualified" | "too_new" | null;
  try {
    referral = await db.tx(async (q) => {
      // Before the row lock below, for both sides at once: qualifyReferral asks for the
      // same ones again, and by then this row is locked (wpStop.ts, lock order).
      const [link] = await q<{ referred_by: string | null }>(`select referred_by from early_users where address = $1`, [address]);
      await lockWpState(q, address, ...(link?.referred_by ? [link.referred_by] : []));
      const [me] = await q<{ x_id: string | null; locked: boolean }>(
        `select x_id, referral_locked_at is not null as locked from early_users where address = $1 for update`,
        [address],
      );
      if (!me) throw new EarlyError("Sign in first.", 401);
      if (me.x_id === x.id) {
        // The same account again: keep its current username, and a fresh snapshot until the referral is decided.
        await q(
          me.locked
            ? `update early_users set x_handle = $2 where address = $1`
            : `update early_users set x_handle = $2, x_followers = $3, x_verified = $4, x_created_at = $5,
                      x_snapshot_at = now() where address = $1`,
          me.locked ? [address, x.username] : [address, x.username, x.followers, x.verified, x.createdAt],
        );
        return qualifyReferral(address, { tx: (fn) => fn(q) });
      }
      if (me.x_id && (me.locked || (await xStepCredited(q, address)))) throw new XLinkError("locked");
      if ((await q(`select 1 from early_users where address <> $1 and x_id = $2`, [address, x.id])).length) {
        throw new XLinkError("taken");
      }
      await q(
        `update early_users set x_id = $2, x_handle = $3, x_followers = $4, x_verified = $5, x_created_at = $6,
                x_snapshot_at = now() where address = $1`,
        [address, x.id, x.username, x.followers, x.verified, x.createdAt],
      );
      return qualifyReferral(address, { tx: (fn) => fn(q) });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new XLinkError("taken");
    throw err;
  }

  if (followQuestOpen()) {
    try {
      if ((await followsUs(x.username, x.id)) === "yes") {
        await db.tx((q) => awardX(q, address, x.id, "follow_x", `@${x.username}`));
      }
      await creditFoundFollowers();
    } catch (err) {
      console.error("[early] follow check after X sign-in:", err instanceof Error ? err.message : err);
    }
  }
  return referral;
}

/**
 * Bring the Signal. A friend who came through an invite link qualifies once
 * they have a wallet and a linked X account at least 30 days old. The inviter
 * then gets 120 WP on each of their first ten qualified referrals, plus the
 * Signal Bonuses on every one: the audience tier reached by the friend's
 * followers and 75 WP for a verified account, all from the snapshot taken when
 * the friend linked X. The outcome is written once (the friend's row is the
 * key), together with what it was scored from, and the friend's inviter and X
 * account are fixed from then on. A young account or a self-referral is
 * written as such and pays nothing. While the friend's first position waits for
 * its check (wpPending.ts), so does this: written as pending, and paid or not
 * with it.
 */
async function qualifyReferral(address: string, db: Pick<Db, "tx">): Promise<"qualified" | "too_new" | null> {
  return db.tx(async (q) => {
    // Before any row lock, for both sides at once (wpStop.ts, lock order). referred_by never changes.
    const [link] = await q<{ referred_by: string | null }>(`select referred_by from early_users where address = $1`, [address]);
    if (!link?.referred_by) return null;
    const [friendWp, inviterWp] = await lockWpState(q, address, link.referred_by);
    const [me] = await q<{
      referred_by: string | null;
      x_id: string | null;
      x_handle: string | null;
      x_followers: number | null;
      x_verified: boolean | null;
      x_created_at: Date | string | null;
      joined_at: Date | string;
    }>(
      `select referred_by, x_id, x_handle, x_followers, x_verified, x_created_at, joined_at
         from early_users where address = $1 for update`,
      [address],
    );
    if (!me?.referred_by || !me.x_id) return null;
    if ((await q(`select 1 from early_referral_rewards where referred = $1`, [address])).length) return null;
    const [inviter] = await q<{ address: string; x_id: string | null; referrals: number }>(
      `select address, x_id, referrals from early_users where address = $1 for update`,
      [me.referred_by],
    );
    if (!inviter) return null;

    const write = (status: string, base: number, audience: number, verified: number, total = base + audience + verified) =>
      q(
        `insert into early_referral_rewards
           (referred, referrer, status, base_wp, audience_wp, verified_wp, total_wp,
            x_id, x_username, x_followers, x_verified, x_created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         on conflict (referred) do nothing returning referred`,
        [
          address,
          inviter.address,
          status,
          base,
          audience,
          verified,
          total,
          me.x_id,
          me.x_handle,
          me.x_followers,
          me.x_verified,
          me.x_created_at,
        ],
      );
    const lock = () => q(`update early_users set referral_locked_at = now() where address = $1`, [address]);

    if (inviter.address === address || (inviter.x_id !== null && inviter.x_id === me.x_id)) {
      if ((await write("self_referral", 0, 0, 0)).length) await lock();
      return null;
    }
    const createdAt = me.x_created_at ? new Date(me.x_created_at).getTime() : NaN;
    if (!Number.isFinite(createdAt) || Date.now() - createdAt < MIN_X_ACCOUNT_DAYS * 86_400_000) {
      if ((await write("account_too_new", 0, 0, 0)).length) await lock();
      return "too_new";
    }

    // A friend who joined under the weekly path: the inviter's part comes from the friend's weeks instead.
    const weekly = weeklyLive();
    if (weekly && new Date(me.joined_at).getTime() / 1000 >= weekly.startsAt) {
      if ((await write("weekly", 0, 0, 0)).length) await lock();
      return null;
    }

    // A held or stopped wallet on either side: the referral is decided now, pays nothing and never will.
    const block = referralBlock(friendWp, inviterWp, stopsEnforced());
    if (block) {
      if ((await write(block, 0, 0, 0)).length) await lock();
      return null;
    }
    const audience = audienceTier(me.x_followers ?? 0)?.wp ?? 0;
    const verified = me.x_verified ? VERIFIED_BONUS_WP : 0;
    // The friend's own first position is still waiting for its check: this is decided with it (settleFirstOption).
    if (await waiting(q, address)) {
      if ((await write("pending", 0, audience, verified, 0)).length) await lock();
      return null;
    }
    const base = inviter.referrals < REFERRAL_BASE_LIMIT ? REFERRAL_BASE_WP : 0;
    if (!(await write("qualified", base, audience, verified)).length) return null;
    await q(`update early_users set points = points + $2, referrals = referrals + 1 where address = $1`, [
      inviter.address,
      base + audience + verified,
    ]);
    await lock();
    return "qualified";
  });
}

/**
 * Settles one wallet's waiting first position, and the referral waiting on it:
 * paid now, or on record at 0 WP when the wallet (or the inviter, for the
 * referral) earns none by now.
 */
async function settleFirstOption(q: Query, address: string) {
  const [link] = await q<{ referred_by: string | null }>(`select referred_by from early_users where address = $1`, [address]);
  // Both sides before any row lock (wpStop.ts, lock order).
  const [mine, theirs] = await lockWpState(q, address, ...(link?.referred_by ? [link.referred_by] : []));
  await q(`select 1 from early_users where address = $1 for update`, [address]);
  const [due] = await q<{ points: number; detail: string | null }>(
    `select points, detail from early_wp_pending where address = $1 and settled_at is null for update`,
    [address],
  );
  if (!due) return null;
  const outcome = await creditOnce(q, { address, quest: "testnet", points: due.points, detail: due.detail }, mine);
  await markSettled(q, address, outcome);

  const [row] = await q<{ referrer: string; audience_wp: number; verified_wp: number }>(
    `select referrer, audience_wp, verified_wp from early_referral_rewards where referred = $1 and status = 'pending' for update`,
    [address],
  );
  if (!row || !theirs) return { outcome, referral: false };
  const block = referralBlock(mine, theirs, stopsEnforced());
  const [inviter] = await q<{ referrals: number }>(`select referrals from early_users where address = $1 for update`, [row.referrer]);
  const base = !block && inviter.referrals < REFERRAL_BASE_LIMIT ? REFERRAL_BASE_WP : 0;
  const total = block ? 0 : base + row.audience_wp + row.verified_wp;
  // created_at: when it was decided, which is when its WP are added.
  await q(
    `update early_referral_rewards set status = $2, base_wp = $3, audience_wp = $4, verified_wp = $5, total_wp = $6, created_at = now()
      where referred = $1`,
    [address, block ?? "qualified", base, block ? 0 : row.audience_wp, block ? 0 : row.verified_wp, total],
  );
  if (!block) await q(`update early_users set points = points + $2, referrals = referrals + 1 where address = $1`, [row.referrer, total]);
  return { outcome, referral: !block };
}

const SETTLE_AT_ONCE = 200;
const SETTLE_MS = 8_000;

export interface SettleReport {
  credited: number;
  /** On record at 0 WP: stopped or held by now. */
  blocked: number;
  referrals: number;
  failed: number;
  /** Still due after this call: the watch asks again. */
  left: number;
}

/**
 * The points watch's word that every position opened before `through` has been
 * judged and every finding sent: the first positions counted on the days it
 * covers are settled, one transaction each, one after the other, and a limited
 * number a call, so the site's own requests keep the database. Saying it again
 * goes on where the last call stopped, and pays nothing twice.
 */
export async function settleFirstOptions(raw: unknown): Promise<SettleReport> {
  const checked = readChecked(raw);
  const db = await getDb();
  await recordChecked(db.query, checked);
  const report: SettleReport = { credited: 0, blocked: 0, referrals: 0, failed: 0, left: 0 };
  const until = Date.now() + SETTLE_MS;
  for (const address of await dueFirstOptions(db.query, SETTLE_AT_ONCE)) {
    if (Date.now() > until) break;
    try {
      const done = await db.tx((q) => settleFirstOption(q, address));
      if (!done) continue;
      if (done.outcome === "credited") report.credited++;
      else report.blocked++;
      if (done.referral) report.referrals++;
    } catch (err) {
      report.failed++;
      console.error("[early] a first position was not settled:", err instanceof Error ? err.message : err);
    }
  }
  report.left = (await dueFirstOptions(db.query, SETTLE_AT_ONCE + 1)).length;
  return report;
}

async function confirmTestnet(address: string) {
  const { counted } = await syncTrades(address);
  if (counted === 0) {
    throw new EarlyError("No position from this wallet yet. Open one on the desk, then check again.", 422);
  }
}

const isTxHash = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

/**
 * The positions an opening's receipt shows this wallet writing: OptionWritten
 * logs from the core contract, in a transaction that succeeded. An approval, a
 * faucet claim, a settlement or a failed transaction carries none. This
 * server's node can be a block behind the wallet's, so a receipt it has not
 * seen yet is asked for again for a few seconds.
 */
async function writtenIn(hash: `0x${string}`, address: string): Promise<bigint[]> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) {
      if (receipt.status !== "success") return [];
      return parseEventLogs({ abi: coreAbi, eventName: "OptionWritten", logs: receipt.logs })
        .filter(
          (log) =>
            log.address.toLowerCase() === deployment.core.toLowerCase() && log.args.writer.toLowerCase() === address,
        )
        .map((log) => log.args.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return [];
}

/**
 * Counts the wallet's positions on this desk for Writ Points (tradePoints.ts)
 * and credits what is new: the first-position step once, then the day's
 * tiers (TRADE_TIERS) for every position after the first, puts and calls alike.
 * The positions are the contract's own list of the wallet's positions, plus
 * the opening's OptionWritten log when the ticket passes its transaction (the
 * list can lag a block on this server's node). Only a successful writeOption
 * makes a position, so nothing else earns points. The count itself
 * (countTrades) locks the wallet's row, so counts for one wallet run one after
 * the other, and counts each position once, by chain, contract and position id:
 * asking again, or from two tabs, adds nothing. The beta's wallet list is not
 * touched.
 */
export async function syncTrades(wallet: string, opts: { tx?: unknown } = {}): Promise<TradeCount & { pending: number }> {
  if (!testnetQuestOpen()) throw new EarlyError("This step opens with the next testnet round.", 409);
  const address = wallet.toLowerCase();
  const db = await getDb();
  if (!(await db.query(`select 1 from early_users where address = $1`, [address])).length) {
    throw new EarlyError("Sign in first.", 401);
  }
  let listed: readonly bigint[];
  try {
    listed = await publicClient.readContract({
      abi: coreAbi,
      address: deployment.core,
      functionName: "getWriterPositionIds",
      args: [getAddress(address)],
    });
  } catch {
    throw new EarlyError("GIWA did not answer. Try again in a minute.", 503);
  }
  const tx = isTxHash(opts.tx) ? { hash: opts.tx, ids: (await writtenIn(opts.tx, address)).map(String) } : null;

  return db.tx(async (q) => {
    const [wp] = await lockWpState(q, address);
    let pending = 0;
    const firstStep = async (q: Query, first: string) => {
      const detail = `position #${first}`;
      // The weekly path's start bonus takes its place: on record, with no WP.
      if (await startPaid(q, address)) {
        await creditOnce(q, { address, quest: "testnet", points: 0, detail: "start bonus paid" }, wp);
        return 0;
      }
      const held = await holdFirstOption(q, { address, quest: "testnet", points: pointsFor("testnet"), detail });
      if (held === null) return (await award(q, address, "testnet", detail)) ? pointsFor("testnet") : 0;
      pending = held;
      return 0;
    };
    const weekly = weeklyLive();
    const count = await countTrades(q, {
      address,
      chainId: deployment.chainId,
      contract: deployment.core.toLowerCase(),
      ids: [...listed.map(String), ...(tx?.ids ?? [])],
      tx,
      held: wp.blocked,
      ...(weekly ? { earlier: await earlierPositions(q, CONTRACT, weekly.startsAt) } : {}),
      firstStep,
    });
    // The first-position step goes on record at 0 WP, so a release does not pay for it later.
    // One counted before the stop and still waiting is settled with its day.
    if (wp.blocked && stopsEnforced() && (count.earlier ?? count.counted) > 0 && !(await waiting(q, address))) {
      await award(q, address, "testnet", "while stopped");
    }
    return { ...count, pending };
  });
}

const short = (address: string) => {
  const a = getAddress(address);
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
};

export async function leaderboard(limit = 10): Promise<Board> {
  const db = await getDb();
  const [rows, [count]] = await Promise.all([
    db.query<{ address: string; points: number; referrals: number }>(
      `select address, points, referrals from early_users
       where not hidden order by points desc, joined_at asc limit $1`,
      [limit],
    ),
    db.query<{ total: number }>(`select count(*)::int as total from early_users where not hidden`),
  ]);
  return {
    total: count.total,
    top: rows.map((r, i) => ({ rank: i + 1, wallet: short(r.address), points: r.points, referrals: r.referrals })),
  };
}

/** Everyone, in board order, for the team's review. Held-back accounts come last. */
export async function exportAll(): Promise<ExportRow[]> {
  const db = await getDb();
  const rows = await db.query<{
    address: string;
    x_handle: string | null;
    x_post_id: string | null;
    x_followers: number | null;
    x_verified: boolean | null;
    x_created_at: Date | string | null;
    points: number;
    referrals: number;
    hidden: boolean;
    joined_at: Date | string;
    invited_by: string | null;
    invited: number;
    quests: string;
    referral_status: string | null;
    referral_wp: number;
  }>(
    `select u.address, u.x_handle, u.x_post_id, u.x_followers, u.x_verified, u.x_created_at,
            u.points, u.referrals, u.hidden, u.joined_at,
            u.referred_by as invited_by,
            (select count(*)::int from early_users r where r.referred_by = u.address) as invited,
            coalesce((select string_agg(q.quest, ' ' order by q.done_at) from early_quests q
                      where q.address = u.address), '') as quests,
            (select status from early_referral_rewards rr where rr.referred = u.address) as referral_status,
            (select coalesce(sum(total_wp), 0)::int from early_referral_rewards rr
              where rr.referrer = u.address and rr.status = 'qualified') as referral_wp
       from early_users u
      order by u.hidden, u.points desc, u.joined_at`,
  );
  let rank = 0;
  return rows.map((r) => ({
    rank: r.hidden ? null : ++rank,
    address: getAddress(r.address),
    x: r.x_handle,
    xPost: r.x_post_id ? `https://x.com/i/status/${r.x_post_id}` : null,
    points: r.points,
    referrals: r.referrals,
    invited: r.invited,
    invitedBy: r.invited_by ? getAddress(r.invited_by) : null,
    quests: r.quests,
    joinedAt: new Date(r.joined_at).toISOString(),
    hidden: r.hidden,
    xFollowers: r.x_followers,
    xVerified: r.x_verified,
    xCreatedAt: r.x_created_at ? new Date(r.x_created_at).toISOString() : null,
    referralStatus: r.referral_status,
    referralWp: r.referral_wp,
  }));
}

// ------------------------------------------------------------------ the X contest (contest.ts)

/** What the page needs to show the contest step: its challenge post, its closing time, whether it takes entries. */
export interface ContestState {
  post: string | null;
  closesAt: string | null;
  open: boolean;
}

const CONTEST_CACHE_MS = 10_000;
let contestCache: { at: number; value: ContestState } | null = null;

/**
 * The contest as /api/early/me gives it to the page. Each server process keeps
 * it for up to CONTEST_CACHE_MS, and a save in /early/admin clears its copy, so
 * a page opened or reloaded after a change shows it within ten seconds, with no
 * deploy. A page already open reads /api/early/me again only on its 30-second
 * refresh while signed in (lib/early/client.ts), otherwise when reloaded.
 */
export async function contestState(): Promise<ContestState> {
  if (contestCache && Date.now() - contestCache.at < CONTEST_CACHE_MS) return contestCache.value;
  const db = await getDb();
  const s = await contestSettings(db.query);
  const value = { post: s.postUrl, closesAt: s.closesAt?.toISOString() ?? null, open: s.open };
  contestCache = { at: Date.now(), value };
  return value;
}

const CONTEST_STATUS: Record<string, number> = {
  not_open: 409,
  closed: 409,
  already: 409,
  x_taken: 409,
  empty: 422,
  too_long: 422,
};

/** A wallet's one entry: its X account must be linked, the link is kept as sent, and nothing replaces it. */
export async function submitContestEntry(wallet: string, url: unknown) {
  const address = wallet.toLowerCase();
  const db = await getDb();
  const [me] = await db.query<{ x_id: string | null; x_handle: string | null }>(
    `select x_id, x_handle from early_users where address = $1`,
    [address],
  );
  if (!me) throw new EarlyError("Sign in first.", 401);
  if (!me.x_id || !me.x_handle) throw new EarlyError("Connect your X account first, then send your entry.", 409);
  try {
    await db.tx((q) => enterContest(q, { address, xId: me.x_id!, xHandle: me.x_handle!, url }));
  } catch (err) {
    if (err instanceof ContestRefused) throw new EarlyError(err.message, CONTEST_STATUS[err.reason] ?? 409);
    // Two sends at once from one wallet: the key keeps one, and the other says so.
    if (isUniqueViolation(err)) throw new EarlyError("You have already sent your entry. It cannot be changed.", 409);
    throw err;
  }
}

/** For /early/admin: the settings and every entry, wallets checksummed. */
export async function contestForAdmin() {
  const db = await getDb();
  const [settings, entries] = await Promise.all([contestSettings(db.query), contestEntries(db.query)]);
  return {
    id: CONTEST_ID,
    post: settings.postUrl,
    closesAt: settings.closesAt?.toISOString() ?? null,
    open: settings.open,
    entries: entries.map((e) => ({
      address: getAddress(e.address),
      x: e.xHandle,
      xId: e.xId,
      url: e.url,
      submittedAt: e.submittedAt.toISOString(),
    })),
  };
}

/**
 * From /early/admin: the challenge post (a link naming @Writ_Fi, or its id;
 * empty hides the step) and the closing time (ISO, UTC).
 */
export async function setContestForAdmin(body: { post?: unknown; closesAt?: unknown }) {
  const raw = typeof body.post === "string" ? body.post.trim() : "";
  let postUrl: string | null = null;
  if (raw) {
    const id = postIdFromSetting(raw, X_HANDLE);
    if (!id) throw new EarlyError("The challenge post must be a link to one of our posts (x.com/Writ_Fi/status/…), or its id.", 400);
    postUrl = `https://x.com/${X_HANDLE}/status/${id}`;
  }
  const closesRaw = typeof body.closesAt === "string" ? body.closesAt.trim() : "";
  const closesAt = closesRaw ? new Date(closesRaw) : null;
  if (closesRaw && Number.isNaN(closesAt!.getTime())) throw new EarlyError("The closing time is not a date.", 400);
  const db = await getDb();
  await setContest(db.query, { postUrl, closesAt });
  contestCache = null;
  return contestForAdmin();
}
