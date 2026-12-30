import { isStepOpen, listedQuests, missedContest, type OpenSteps, type Quest } from "./quests";
import type { Account } from "./types";

/**
 * `current` is the first step still to do; it is the one the page points at.
 * `pending` is done, with its WP still to be added (Account.pending).
 */
export type QuestState = "done" | "pending" | "current" | "open" | "closed";

/**
 * Who the first-trade step leaves out while the desk is open to the beta group
 * only: signed out, or a wallet outside the group. Null for everyone else.
 */
export type BetaOnly = "signin" | "outside" | null;

export interface Step {
  quest: Quest;
  state: QuestState;
  /** Closed to this visitor alone, with why. */
  betaOnly: BetaOnly;
  /** False for a contest that closed without an entry: listed, and in no count. */
  counts: boolean;
}

/** Every listed step as this visitor has it, in the order the page shows them. */
export function stepsView(account: Account | null, open: OpenSteps, testnetBetaOnly: BetaOnly): Step[] {
  const done = account?.done ?? [];
  let pointed = false;
  return listedQuests(open, done).map((quest) => {
    const betaOnly = quest.id === "testnet" && open.testnet ? testnetBetaOnly : null;
    const can = isStepOpen(quest.id, open) && !betaOnly;
    let state: QuestState;
    if (done.includes(quest.id)) state = "done";
    else if (quest.id === "testnet" && account?.pending?.firstOption) state = "pending";
    else if (!can) state = "closed";
    else {
      state = pointed ? "open" : "current";
      pointed = true;
    }
    return { quest, state, betaOnly, counts: !missedContest(quest.id, open, done) };
  });
}

export interface Source {
  id: "steps" | "friends" | "positions" | "gifts";
  label: string;
  wp: number;
}

/**
 * Where the WP on a pass came from. Null for a pass shown by its total alone
 * (Account.breakdown). The first position is a step; every one after it is in
 * "More positions".
 */
export function sourcesOf(account: Account, steps: readonly Step[]): Source[] | null {
  if (account.breakdown === false) return null;
  const all: Source[] = [
    { id: "steps", label: "Tasks", wp: steps.reduce((n, s) => n + (s.state === "done" ? s.quest.points : 0), 0) },
    { id: "friends", label: "Friends", wp: account.referrals.points },
    { id: "positions", label: "More positions", wp: account.trades.extra },
    { id: "gifts", label: "Gifts", wp: account.gifts },
  ];
  return all.filter((s) => s.wp > 0 || s.id === "steps" || s.id === "friends");
}

/** WP that are not on the pass yet, so under no total: the first position's until its day has been checked, and friends'. */
export const waitingWp = (account: Account) =>
  account.breakdown === false ? 0 : (account.pending?.firstOption ?? 0) + (account.pending?.friendsPoints ?? 0);
