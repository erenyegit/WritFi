/**
 * What the owner of a wallet whose Writ Points are held (wpHold.ts) is shown.
 * The pass shows the real balance and nothing else about points: no breakdown
 * of how they were made, and no step that says it added WP when it did not.
 * Nothing on screen speaks of the hold. The records behind the breakdown stay
 * in the database as they are; a released wallet is shown as before on its
 * next read, since both functions here go by the hold as it stands.
 */
import type { Account } from "./types";

/** The account as its owner sees it. `held`: wpHeld for this wallet, read now. */
export function accountView(account: Account, held: boolean): Account {
  if (!held) return account;
  return {
    ...account,
    breakdown: false,
    referrals: { ...account.referrals, points: 0, recent: [] },
    trades: { ...account.trades, extra: 0 },
    gifts: 0,
    // Nothing that waits is promised either: the first position is a step done, like the others.
    pending: null,
    done: account.pending?.firstOption ? [...account.done, "testnet"] : account.done,
  };
}

/**
 * A step's outcome once its check has passed: `done`, whose notice names the
 * WP added, only when the step's WP are on the pass; otherwise `plain`, which
 * says the step was checked and names no WP.
 */
export const stepOutcome = <T>(credited: boolean, held: boolean, done: T, plain: T): T =>
  credited && !held ? done : plain;
