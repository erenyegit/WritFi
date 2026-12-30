"use client";

import { MarkGlyph } from "@/components/Logo";
import { CountUp } from "@/components/motion/CountUp";
import { LineArt } from "@/components/portfolio/parts";
import type { Account } from "@/lib/early/types";

import { shortWallet } from "./WalletAvatar";

/**
 * The pass: the account's points, rank and wallet on a card in the brand blue.
 * Before sign-in it is empty, so the page says what signing in gets you.
 */
export function PassCard({ account }: { account: Account | null }) {
  return (
    <div className={`pts-card${account ? "" : " pts-blank"}`} data-testid="pass">
      <LineArt />
      <div className="earn-row">
        <span className="pts-mark">
          <MarkGlyph />
          <b>Writ Pass</b>
        </span>
        <span>{account ? shortWallet(account.address) : "Sign in to claim"}</span>
      </div>
      <div className="pts-total">
        <CountUp value={account?.points ?? 0} />
        <span>WP</span>
      </div>
      <div className="earn-row">
        <span>Writ Points</span>
        <span className="pts-rank">
          Rank <b>{account?.rank ? `#${account.rank.toLocaleString("en-US")}` : "—"}</b>
        </span>
      </div>
    </div>
  );
}
