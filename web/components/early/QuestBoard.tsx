"use client";

import { useEffect, useState, type MouseEvent } from "react";

import { Icon } from "@/components/earn/icons";
import type { Step } from "@/lib/early/passView";
import { QUEST_GROUPS, questById, type OpenSteps, type QuestGroup, type QuestId } from "@/lib/early/quests";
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
  /** Counts up each time the page's own button asks for the next step. */
  jump?: number;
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
 * The steps in their groups (on Writ, on-chain, on X), one line each. One step
 * is open at a time: the next one to do, unless another is picked. A group with
 * every step done is folded. A step that is not open yet still shows, so the
 * pass shows what is coming.
 */
export function QuestBoard({ loading, account, open, steps, inviteUrl, xNotice, onAccount, jump = 0 }: Props) {
  // The step picked ("none" once the open one is closed), else the one open before
  // Sign in with X while it is still to do, else the next step to do.
  const [picked, setPicked] = useState<QuestId | "none" | null>(null);
  const [back, setBack] = useState<QuestId | null>(null);
  useEffect(() => setBack(readOpen()), []);
  const next = steps.find((s) => s.state === "current")?.quest.id ?? null;
  const openId = picked === "none" ? null : (picked ?? (steps.some((s) => s.quest.id === back && s.state !== "done") ? back : null) ?? next);
  const toggle = (id: QuestId) => {
    const to = openId === id ? "none" : id;
    setPicked(to);
    keepOpen(to === "none" ? null : to);
  };
  // A link out of the open step (to X, mostly) keeps it, so it is open again on the way back.
  const keepOnLink = (e: MouseEvent) => {
    if (openId && e.target instanceof Element && e.target.closest("a")) keepOpen(openId);
  };

  const [folded, setFolded] = useState<Partial<Record<QuestGroup, boolean>>>({});
  useEffect(() => {
    const step = steps.find((s) => s.state === "current")?.quest;
    if (!jump || !step) return;
    setPicked(step.id);
    setFolded((was) => ({ ...was, [step.group]: false }));
    const frame = requestAnimationFrame(() => {
      const head = document.getElementById(`step-head-${step.id}`);
      head?.focus({ preventScroll: true });
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      head?.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
    // Only the button asks for it; the steps changing on their own do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);

  return (
    <section id="steps" className="pts-tasks" aria-labelledby="tasks">
      <h2 id="tasks" className="sr-only">
        Tasks
      </h2>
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
          const done = group.filter((s) => s.state === "done");
          const all = done.length === group.length;
          const shut = folded[g.id] ?? (all && !group.some((s) => s.quest.id === openId));
          const [has, most] = [done, group].map((list) => list.reduce((n, s) => n + s.quest.points, 0));
          return (
            <section key={g.id} className="pts-group" aria-labelledby={`steps-${g.id}`}>
              <h3 id={`steps-${g.id}`}>
                <button
                  type="button"
                  aria-expanded={!shut}
                  aria-controls={`list-${g.id}`}
                  onClick={() => setFolded({ ...folded, [g.id]: !shut })}
                >
                  {all && <Icon name="done" />}
                  <b>{g.title}</b> <i>· {g.where}</i>
                  <span className="pts-count">
                    {done.length}/{group.length}
                    {/* A pass shown by its total alone (Account.breakdown) names no WP on what is done. */}
                    {account?.breakdown !== false && <> · {has === most ? fmt(most) : `${fmt(has)} / ${fmt(most)}`} WP</>}
                  </span>
                  <Icon name="chevron" small />
                </button>
              </h3>
              <ol id={`list-${g.id}`} hidden={shut}>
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
