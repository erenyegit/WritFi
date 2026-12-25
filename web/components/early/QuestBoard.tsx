"use client";

import { useEffect, useState, type MouseEvent } from "react";

import type { SignIn } from "@/lib/early/client";
import { isStepOpen, listedQuests, missedContest, QUEST_GROUPS, questById, type OpenSteps, type Quest, type QuestId } from "@/lib/early/quests";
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
 * The step this tab had open, kept for the round trip to Sign in with X so it
 * is open again on the way back. Ten minutes, as long as that sign-in lasts.
 */
const OPEN_KEY = "writ_early_open_step";
const OPEN_FOR_MS = 10 * 60_000;

function readOpen(): QuestId | null {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(OPEN_KEY) ?? "null") as { id?: unknown; at?: unknown } | null;
    if (!kept || typeof kept.id !== "string" || typeof kept.at !== "number") return null;
    return Date.now() - kept.at < OPEN_FOR_MS && questById(kept.id) ? (kept.id as QuestId) : null;
  } catch {
    return null; // no storage (a private window, say): the board opens the next step
  }
}

function keepOpen(id: QuestId | null) {
  try {
    if (id) window.sessionStorage.setItem(OPEN_KEY, JSON.stringify({ id, at: Date.now() }));
    else window.sessionStorage.removeItem(OPEN_KEY);
  } catch {
    // as above
  }
}

/**
 * The steps as one board. On the left, the section's title over a dial of
 * what this pass has earned; on the right, the route in its groups (on Writ,
 * on X, on-chain), one line per step. One step is open at a time: the next one
 * to do, unless another is picked. A step that is not open yet still shows, so
 * the pass shows what is coming.
 */
export function QuestBoard({ loading, account, open, testnetBetaOnly, inviteUrl, xNotice, onAccount, auth }: Props) {
  // Every figure and the route count the listed steps only (the final wave's waits for its post).
  const quests = listedQuests(open, account?.done ?? []);
  const isDone = (q: Quest) => !!account?.done.includes(q.id);
  const counts = (q: Quest) => !missedContest(q.id, open, account?.done ?? []);
  // Open to the beta group only: closed for anyone else, with a note saying so.
  const betaOnly = (q: Quest) => (q.id === "testnet" && open.testnet ? testnetBetaOnly : null);
  const isOpen = (q: Quest) => isStepOpen(q.id, open) && !betaOnly(q);
  // Done, with its WP still to be added (Account.pending).
  const isPending = (q: Quest) => q.id === "testnet" && !isDone(q) && !!account?.pending?.firstOption;
  const next = quests.find((q) => !isDone(q) && !isPending(q) && isOpen(q));
  const states: QuestState[] = quests.map((q) =>
    isDone(q) ? "done" : isPending(q) ? "pending" : !isOpen(q) ? "closed" : q === next ? "current" : "open",
  );

  // The step picked ("none" once the open one is closed), else the one open before
  // Sign in with X while it is still to do, else the next step to do.
  const [picked, setPicked] = useState<QuestId | "none" | null>(null);
  const [back, setBack] = useState<QuestId | null>(null);
  useEffect(() => setBack(readOpen()), []);
  const openId =
    picked === "none" ? null : (picked ?? (back && !account?.done.includes(back) ? back : null) ?? next?.id ?? null);
  const toggle = (id: QuestId) => {
    const to = openId === id ? "none" : id;
    setPicked(to);
    keepOpen(to === "none" ? null : to);
  };
  // A link out of the open step (to X, mostly) keeps it, so it is open again on the way back.
  const keepOnLink = (e: MouseEvent) => {
    if (openId && e.target instanceof Element && e.target.closest("a")) keepOpen(openId);
  };

  // The dial counts the steps alone; invites come on top, so the pass can pass its total.
  const total = quests.reduce((n, q) => n + q.points, 0);
  const earned = quests.reduce((n, q, i) => n + (states[i] === "done" ? q.points : 0), 0);
  const steps = states.filter((s) => s === "done").length;
  const fromFriends = account?.referrals.points ?? 0;
  const fromPositions = account?.trades.extra ?? 0;
  const fromGifts = account?.gifts ?? 0;
  const waiting = (account?.pending?.firstOption ?? 0) + (account?.pending?.friendsPoints ?? 0);
  // A pass shown by its total alone (Account.breakdown): no dial and no WP by source, only the total.
  const breakdown = account?.breakdown !== false;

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

        {breakdown && (
          <div className="mx-auto w-[184px] sm:w-auto lg:mt-10">
            <ProgressDial
              // A contest credits nothing itself, so it has no arc.
              segments={quests.flatMap((q, i) => (q.points > 0 ? [{ id: q.id, points: q.points, state: states[i] }] : []))}
              earned={earned}
              total={total}
              caption="Base quests"
            />
          </div>
        )}

        <div className={`space-y-2.5 text-[14px] lg:mt-10 ${breakdown ? "" : "sm:col-span-2"}`}>
          <div className="dotted-row">
            <span className="text-ink-500">Steps done</span>
            <span className="leader" />
            <span className="num text-ink">
              {steps} / {quests.filter(counts).length}
            </span>
          </div>
          {breakdown && (
            <div className="dotted-row">
              <span className="text-ink-500">From friends</span>
              <span className="leader" />
              <span className="num text-ink">{fmt(fromFriends)} WP</span>
            </div>
          )}
          {/* The first position is a step above; every one after it adds here. */}
          {breakdown && fromPositions > 0 && (
            <div className="dotted-row">
              <span className="text-ink-500">More positions</span>
              <span className="leader" />
              <span className="num text-ink">{fmt(fromPositions)} WP</span>
            </div>
          )}
          {breakdown && fromGifts > 0 && (
            <div className="dotted-row">
              <span className="text-ink-500">Gifts</span>
              <span className="leader" />
              <span className="num text-ink">{fmt(fromGifts)} WP</span>
            </div>
          )}
          {/* Not on the pass yet, so under no total: the first position's until its day has been checked. */}
          {breakdown && waiting > 0 && (
            <div className="dotted-row">
              <span className="text-ink-500">Pending, not in your total</span>
              <span className="leader" />
              <span className="num text-ink-400">{fmt(waiting)} WP</span>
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
        <div className="pb-3" onClickCapture={keepOnLink}>
          {QUEST_GROUPS.map((g, gi) => {
            const group = quests.flatMap((q, i) => (q.group === g.id ? [{ q, i }] : []));
            if (group.length === 0) return null;
            const doneHere = group.filter(({ i }) => states[i] === "done").length;
            const points = group.reduce((n, { q }) => n + q.points, 0);
            return (
              <section key={g.id} aria-labelledby={`steps-${g.id}`} className={gi > 0 ? "border-t border-paper-line" : ""}>
                <div className="flex items-baseline justify-between gap-3 px-5 pb-1.5 pt-5 sm:px-8">
                  <h3 id={`steps-${g.id}`} className="label">
                    <span className="text-ink-700">{g.title}</span>
                    <span className="text-ink-400"> · {g.where}</span>
                  </h3>
                  <span className="num whitespace-nowrap text-[12px] text-ink-400">
                    {doneHere}/{group.filter(({ q }) => counts(q)).length} · {fmt(points)} WP
                  </span>
                </div>
                <ol>
                  {group.map(({ q, i }, k) => (
                    <QuestRow
                      key={q.id}
                      quest={q}
                      step={i + 1}
                      state={states[i]}
                      betaOnly={betaOnly(q)}
                      last={k === group.length - 1}
                      expanded={openId === q.id}
                      onToggle={() => toggle(q.id)}
                      loading={loading}
                      account={account}
                      inviteUrl={inviteUrl}
                      connect={open.connect}
                      finalWavePost={open.finalWavePost}
                      fridayPost={open.fridayPost}
                      settledPost={open.settledPost}
                      contest={open.contest}
                      firstOptionWaits={open.firstOptionWaits}
                      onAccount={onAccount}
                      auth={auth}
                    />
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
