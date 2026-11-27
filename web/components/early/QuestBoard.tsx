"use client";

import type { SignIn } from "@/lib/early/client";
import { isStepOpen, QUESTS, type OpenSteps } from "@/lib/early/quests";
import type { Account } from "@/lib/early/types";

import { ProgressDial } from "./ProgressDial";
import { QuestRow, type QuestState, type XNotice } from "./QuestRow";

interface Props {
  loading: boolean;
  account: Account | null;
  open: OpenSteps;
  /**
   * The first-trade step is open to the beta group only, and this visitor is
   * not known to be in it: signed out, or a wallet outside the group.
   */
  testnetBetaOnly: "signin" | "outside" | null;
  inviteUrl: string | null;
  /** What came back from Sign in with X, worth saying. */
  xNotice: XNotice | null;
  onAccount: (a: Account) => void;
  auth: SignIn;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * The steps as one board. On the left, the section's title over a dial of
 * what this pass has earned; on the right, the route, one stop per step. A
 * step that is not open yet still shows, so the pass shows what is coming.
 */
export function QuestBoard({ loading, account, open, testnetBetaOnly, inviteUrl, xNotice, onAccount, auth }: Props) {
  const isDone = (q: (typeof QUESTS)[number]) => !!account?.done.includes(q.id);
  // Open to the beta group only: closed for anyone else, with a note saying so.
  const betaOnly = (q: (typeof QUESTS)[number]) => (q.id === "testnet" && open.testnet ? testnetBetaOnly : null);
  const isOpen = (q: (typeof QUESTS)[number]) => isStepOpen(q.id, open) && !betaOnly(q);
  const next = QUESTS.find((q) => !isDone(q) && isOpen(q));
  const states: QuestState[] = QUESTS.map((q) =>
    isDone(q) ? "done" : !isOpen(q) ? "closed" : q === next ? "current" : "open",
  );

  // The dial counts the steps alone; invites come on top, so the pass can pass its total.
  const total = QUESTS.reduce((n, q) => n + q.points, 0);
  const earned = QUESTS.reduce((n, q, i) => n + (states[i] === "done" ? q.points : 0), 0);
  const steps = states.filter((s) => s === "done").length;
  const fromFriends = account?.referrals.points ?? 0;
  const fromPositions = account?.trades.extra ?? 0;
  const fromGifts = account?.gifts ?? 0;

  return (
    <div
      id="steps"
      className="grid scroll-mt-24 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-sheet border border-paper-line bg-paper-sheet lg:grid-cols-[360px_minmax(0,1fr)]"
    >
      {/* On a phone the dial sits above the figures, which get the full width: beside it they wrapped. */}
      <div className="grid grid-cols-[minmax(0,1fr)] items-center gap-x-6 gap-y-7 border-b border-paper-line bg-paper-sunk p-6 sm:grid-cols-[148px_minmax(0,1fr)] sm:p-8 lg:flex lg:flex-col lg:items-stretch lg:gap-0 lg:border-b-0 lg:border-r">
        <div className="sm:col-span-2">
          <div className="eyebrow">Steps</div>
          <h2 className="display mt-3 text-[30px] leading-[1.1] sm:text-[36px]">Earn Writ Points</h2>
          <p className="mt-2.5 text-[15px] leading-relaxed text-ink-500">
            Each step adds to your pass. Most take under a minute.
          </p>
        </div>

        <div className="mx-auto w-[184px] sm:w-auto lg:mt-10">
          <ProgressDial
            segments={QUESTS.map((q, i) => ({ id: q.id, points: q.points, state: states[i] }))}
            earned={earned}
            total={total}
            caption="Base quests"
          />
        </div>

        <div className="space-y-2.5 text-[14px] lg:mt-10">
          <div className="dotted-row">
            <span className="text-ink-500">Steps done</span>
            <span className="leader" />
            <span className="num text-ink">
              {steps} / {QUESTS.length}
            </span>
          </div>
          <div className="dotted-row">
            <span className="text-ink-500">From friends</span>
            <span className="leader" />
            <span className="num text-ink">{fmt(fromFriends)} WP</span>
          </div>
          {/* The first position is a step above; every one after it adds here. */}
          {fromPositions > 0 && (
            <div className="dotted-row">
              <span className="text-ink-500">More positions</span>
              <span className="leader" />
              <span className="num text-ink">{fmt(fromPositions)} WP</span>
            </div>
          )}
          {fromGifts > 0 && (
            <div className="dotted-row">
              <span className="text-ink-500">Gifts</span>
              <span className="leader" />
              <span className="num text-ink">{fmt(fromGifts)} WP</span>
            </div>
          )}
          {/* The pass's real number, steps, friends and positions together: the panel's largest figure, so the dial's step count above does not read as it. */}
          <div className="!mt-4 flex items-end justify-between gap-3 border-t border-paper-rule pt-4">
            <span className="pb-1 text-[14.5px] font-medium text-ink">Total points</span>
            <span className="num whitespace-nowrap leading-none text-brand-600">
              <span className="text-[28px] sm:text-[34px] lg:text-[44px]">{fmt(account?.points ?? 0)}</span>
              <span className="ml-1.5 text-[13px] text-ink-500 lg:text-[14px]">WP</span>
            </span>
          </div>
        </div>
      </div>

      <div>
        {/* What Sign in with X came back with: here, inside #steps where X sends people back, signed in or not. */}
        {xNotice && (
          <p
            className={`mx-5 mt-5 rounded-lg border border-paper-line bg-paper-sunk px-4 py-3 text-[14px] leading-snug sm:mx-8 ${xNotice.tone === "error" ? "text-bad" : "text-ink-700"}`}
          >
            {xNotice.text}
          </p>
        )}
        <ol className="py-2 sm:py-3">
          {QUESTS.map((q, i) => (
            <QuestRow
              key={q.id}
              quest={q}
              step={i + 1}
              state={states[i]}
              betaOnly={betaOnly(q)}
              last={i === QUESTS.length - 1}
              loading={loading}
              account={account}
              inviteUrl={inviteUrl}
              connect={open.connect}
              finalWavePost={open.finalWavePost}
              onAccount={onAccount}
              auth={auth}
            />
          ))}
        </ol>
      </div>
    </div>
  );
}
