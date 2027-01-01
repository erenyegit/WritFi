"use client";

import { Icon } from "@/components/earn/icons";
import { MARK_PATH, MarkGlyph } from "@/components/Logo";
import { CountUp } from "@/components/motion/CountUp";
import type { Account } from "@/lib/early/types";

import { shortWallet } from "./wallet";

/** The W, cut into slanted lines, behind the figures. */
const CutMark = () => (
  <svg className="pts-art" viewBox="48 120 304 200" aria-hidden="true">
    <defs>
      <pattern id="pass-cut" patternUnits="userSpaceOnUse" width="5" height="5" patternTransform="rotate(27)">
        <path d="M0 0V5" stroke="currentColor" strokeWidth="2" />
      </pattern>
    </defs>
    <path d={MARK_PATH} fill="url(#pass-cut)" />
  </svg>
);

/**
 * The pass: the account's points, wallet and rank. Before sign-in it is empty,
 * so the page says what signing in gets you. `onPoints` opens what the points
 * are made of, for a pass that has it to show.
 */
export function PassCard({
  account,
  onPoints,
  onRank,
}: {
  account: Account | null;
  onPoints?: () => void;
  onRank: () => void;
}) {
  const score = (
    <>
      <CountUp value={account?.points ?? 0} />
      <small>WP</small>
    </>
  );
  return (
    <div className="pts-pass" data-testid="pass">
      <CutMark />
      <div className="pts-brand">
        <MarkGlyph />
        Writ Pass
      </div>
      {onPoints ? (
        <button type="button" className="pts-score" onClick={onPoints} title="What these points are made of">
          {score}
          <Icon name="info" />
        </button>
      ) : (
        <div className="pts-score">{score}</div>
      )}
      <div className="pts-stub">
        <span>{account ? shortWallet(account.address) : "Signed out"}</span>
        <button type="button" onClick={onRank}>
          Rank {account?.rank ? `#${account.rank.toLocaleString("en-US")}` : "—"}
          <Icon name="right" />
        </button>
      </div>
    </div>
  );
}
