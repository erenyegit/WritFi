/**
 * Bookkeeping of the account refreshes (balance, positions, orders, trades):
 * which answer may be shown, and when the shown positions stop being fresh
 * (positionsFresh). Plain state and callbacks, no React, so `node --test`
 * drives it against a real server (account-poll.test.ts).
 */
import { FAILED_POLLS_BEFORE_STALE } from "./positions.ts";

/** One refresh, as started. */
export type PollTicket = { seq: number; gen: number };

export class AccountPolls {
  /** Refreshes started so far. */
  private seq = 0;
  /** The latest refresh whose answer is shown. */
  private applied = 0;
  /** How many had started when a failure was last counted. */
  private failCountedAt = 0;
  /** Rounds in a row without an answer. */
  private misses = 0;
  /** Sessions started on this page; an answer to an earlier one is not used. */
  private gen = 0;

  start(): PollTicket {
    return { seq: ++this.seq, gen: this.gen };
  }

  /**
   * A login that starts a session here (not a re-login of the same one, e.g.
   * after a matcher restart): a refresh sent before it answers nothing that is
   * shown, and its failures do not count.
   */
  newSession() {
    this.gen++;
    this.misses = 0;
  }

  /**
   * Whether this answer may be shown: it belongs to the current session, and
   * no refresh started after it has been shown already (refreshes overlap:
   * the poll, account events, the one after an order).
   */
  answered(t: PollTicket): boolean {
    if (t.gen !== this.gen || t.seq < this.applied) return false;
    this.applied = t.seq;
    this.misses = 0;
    return true;
  }

  /**
   * A refresh failed (an error answer, no answer in time, a lost
   * connection). Refreshes already in flight when a failure was counted fail
   * together with it (one dropped connection), so they do not count again;
   * nor does one older than an answer already shown. True once
   * FAILED_POLLS_BEFORE_STALE rounds in a row went without an answer.
   */
  failed(t: PollTicket): boolean {
    if (t.gen === this.gen && t.seq >= this.applied && t.seq > this.failCountedAt) {
      this.failCountedAt = this.seq;
      this.misses++;
    }
    return this.stale();
  }

  /**
   * A poll was due while the previous one is still unanswered: a missed
   * round. A matcher that holds the connection open fails nothing, so without
   * this the rows would stay "fresh" until the read times out.
   */
  overdue(): boolean {
    this.misses++;
    return this.stale();
  }

  stale(): boolean {
    return this.misses >= FAILED_POLLS_BEFORE_STALE;
  }
}

/**
 * One refresh through `polls`. `apply` gets only an answer that may be shown;
 * `stale` is called once failures make the shown positions a snapshot.
 * `current` false (another account in the wallet): neither. A failure is
 * thrown on, as before.
 */
export async function refreshThrough<T>(
  polls: AccountPolls,
  load: () => Promise<T>,
  apply: (answer: T) => void,
  stale: () => void,
  current: () => boolean = () => true,
): Promise<void> {
  const t = polls.start();
  let answer: T;
  try {
    answer = await load();
  } catch (e) {
    if (current() && polls.failed(t)) stale();
    throw e;
  }
  if (current() && polls.answered(t)) apply(answer);
}

/**
 * Runs `refresh` one at a time. `tick` (the poll timer) starts one, or, while
 * the previous one is unanswered, reports the round as overdue instead of
 * sending another; `nudge` (an account event) starts one, or one more right
 * after the current one. After `stop` nothing new starts.
 */
export function pollGate(refresh: () => Promise<unknown>, onOverdue: () => void) {
  let inFlight = false;
  let again = false;
  let live = true;
  const run = () => {
    inFlight = true;
    void refresh()
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
        if (again && live) {
          again = false;
          run();
        }
      });
  };
  return {
    tick() {
      if (!live) return;
      if (inFlight) onOverdue();
      else run();
    },
    nudge() {
      if (!live) return;
      if (inFlight) again = true;
      else run();
    },
    stop() {
      live = false;
    },
  };
}
