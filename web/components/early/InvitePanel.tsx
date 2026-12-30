"use client";

import { useState } from "react";

import {
  AUDIENCE_TIERS,
  MAX_SIGNAL_WP,
  MIN_X_ACCOUNT_DAYS,
  REFERRAL_BASE_LIMIT,
  REFERRAL_BASE_WP,
} from "@/lib/early/quests";
import type { Account, Signal } from "@/lib/early/types";

import { SignalModal } from "./SignalModal";

const fmt = (n: number) => n.toLocaleString("en-US");

/** How a friend turns into points, in the order it happens. */
const HOW = [
  ["Share your link", "Send it to friends or post it."],
  ["They connect X", `A wallet, then an X account at least ${MIN_X_ACCOUNT_DAYS} days old.`],
  ["You earn", `${REFERRAL_BASE_WP} WP each for your first ${REFERRAL_BASE_LIMIT}, plus Signal Bonuses.`],
] as const;

/** From this audience tier up, a referral is called out as a strong signal. */
const STRONG_FROM = AUDIENCE_TIERS.find((t) => t.label === "25K+")!.wp;

/** The link as people will read it: no scheme, no www. */
export const displayLink = (url: string) => url.replace(/^https?:\/\//, "").replace(/^www\./, "");

/** The referral link to hand out, how it pays, and the latest referrals with what each one paid. */
export function InvitePanel({ account, inviteUrl }: { account: Account | null; inviteUrl: string | null }) {
  const [copied, setCopied] = useState(false);
  const [explained, setExplained] = useState(false);

  const copy = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard blocked; the link is on screen to copy by hand
    }
  };

  return (
    <section className="earn-sheet pts-box pts-invite" aria-labelledby="invite">
      <div className="pts-head">
        <h2 id="invite">Invite friends</h2>
        <button type="button" className="pf-link" onClick={() => setExplained(true)}>
          How Signal Bonuses work
        </button>
      </div>
      <p>
        Invite real people into Writ. Qualified referrals earn {REFERRAL_BASE_WP} WP, with additional bonuses for
        established X accounts: up to +{fmt(MAX_SIGNAL_WP)} WP in Signal Bonuses.
      </p>

      {account && inviteUrl ? (
        <div className="pts-link">
          <span title={inviteUrl}>{displayLink(inviteUrl)}</span>
          <button type="button" className="pf-button pf-solid" onClick={copy}>
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      ) : (
        <div className="pts-link pts-nolink">
          <span>Your link is ready as soon as you sign in.</span>
          <a href="#account" className="pf-button">
            Sign in for your link
          </a>
        </div>
      )}
      {account && (
        <p className="pts-friends">
          <b>{fmt(account.referrals.counted)}</b> qualified · <b>{fmt(account.referrals.joined)}</b> joined
        </p>
      )}

      <ol className="pts-how">
        {HOW.map(([title, body]) => (
          <li key={title}>
            <b>{title}</b>
            {body}
          </li>
        ))}
      </ol>

      {account && account.referrals.recent.length > 0 && <Signals list={account.referrals.recent} />}
      {explained && <SignalModal onClose={() => setExplained(false)} />}
    </section>
  );
}

/** The latest qualified referrals, each with what it paid and why. */
function Signals({ list }: { list: Signal[] }) {
  return (
    <div className="pts-signals">
      <h3>Latest referrals</h3>
      <ul>
        {list.map((s) => (
          <li key={`${s.at}-${s.username}`}>
            <div className="earn-row">
              <span>
                <b>@{s.username}</b> joined through your link
                {s.audience >= STRONG_FROM && <span className="pf-tag">Strong signal</span>}
              </span>
              <b>+{fmt(s.total)} WP</b>
            </div>
            <small>
              {[
                s.base > 0 && `Qualified referral +${fmt(s.base)}`,
                s.audience > 0 && `Audience ${s.tier} +${fmt(s.audience)}`,
                s.verified > 0 && `Verified X +${fmt(s.verified)}`,
                s.total === 0 && `Past your first ${REFERRAL_BASE_LIMIT} referrals, with no Signal Bonus`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </li>
        ))}
      </ul>
    </div>
  );
}
