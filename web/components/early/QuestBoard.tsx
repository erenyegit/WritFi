"use client";

import { useEffect, useState, type MouseEvent } from "react";

import type { SignIn } from "@/lib/early/client";
import type { Step } from "@/lib/early/passView";
import { QUEST_GROUPS, questById, type OpenSteps, type QuestId } from "@/lib/early/quests";
import type { Account } from "@/lib/early/types";

import { QuestRow, type XNotice } from "./QuestRow";

interface Props {
  loading: boolean;
  account: Account | null;
  open: OpenSteps;
  /** Every listed step as this visitor has it (passView.ts). */
  steps: Step[];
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
 * The steps in their groups (on Writ, on X, on-chain), one line each. One step
 * is open at a time: the next one to do, unless another is picked. A step that
 * is not open yet still shows, so the pass shows what is coming.
 */
export function QuestBoard({ loading, account, open, steps, inviteUrl, xNotice, onAccount, auth }: Props) {
  // The step picked ("none" once the open one is closed), else the one open before
  // Sign in with X while it is still to do, else the next step to do.
  const [picked, setPicked] = useState<QuestId | "none" | null>(null);
  const [back, setBack] = useState<QuestId | null>(null);
  useEffect(() => setBack(readOpen()), []);
  const next = steps.find((s) => s.state === "current")?.quest.id ?? null;
  const openId = picked === "none" ? null : (picked ?? (back && !account?.done.includes(back) ? back : null) ?? next);
  const toggle = (id: QuestId) => {
    const to = openId === id ? "none" : id;
    setPicked(to);
    keepOpen(to === "none" ? null : to);
  };
  // A link out of the open step (to X, mostly) keeps it, so it is open again on the way back.
  const keepOnLink = (e: MouseEvent) => {
    if (openId && e.target instanceof Element && e.target.closest("a")) keepOpen(openId);
  };

  const tally = (list: Step[]) => `${list.filter((s) => s.state === "done").length} / ${list.filter((s) => s.counts).length}`;

  return (
    <section id="steps" className="earn-sheet pts-box pts-tasks" aria-labelledby="tasks">
      <div className="pts-head">
        <h2 id="tasks">Tasks</h2>
        <span>{tally(steps)} done</span>
      </div>
      {/* What Sign in with X came back with: here, inside #steps where X sends people back, signed in or not. */}
      {xNotice && (
        <p className={`pts-notice${xNotice.tone === "error" ? " earn-neg" : ""}`} role="status">
          {xNotice.text}
        </p>
      )}
      <div onClickCapture={keepOnLink}>
        {QUEST_GROUPS.map((g) => {
          const group = steps.filter((s) => s.quest.group === g.id);
          if (group.length === 0) return null;
          return (
            <section key={g.id} className="pts-group" aria-labelledby={`steps-${g.id}`}>
              <div className="pts-grouphead">
                <h3 id={`steps-${g.id}`}>
                  {g.title} <span>· {g.where}</span>
                </h3>
                <span>
                  {tally(group)} · {fmt(group.reduce((n, s) => n + s.quest.points, 0))} WP
                </span>
              </div>
              <ol>
                {group.map((s) => (
                  <QuestRow
                    key={s.quest.id}
                    quest={s.quest}
                    step={steps.indexOf(s) + 1}
                    state={s.state}
                    betaOnly={s.betaOnly}
                    expanded={openId === s.quest.id}
                    onToggle={() => toggle(s.quest.id)}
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
    </section>
  );
}
