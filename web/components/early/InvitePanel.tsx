"use client";

import { useState, type ReactNode } from "react";

import { Icon } from "@/components/earn/icons";
import {
  MAX_SIGNAL_WP,
  MIN_X_ACCOUNT_DAYS,
  REFERRAL_BASE_LIMIT,
  REFERRAL_BASE_WP,
} from "@/lib/early/quests";
import type { Account, Signal } from "@/lib/early/types";

import { friendsLine } from "./AccountPanel";
import { SignalModal } from "./SignalModal";

const fmt = (n: number) => n.toLocaleString("en-US");

/** How a friend turns into points, in the order it happens. */
const HOW = [
  ["Share your link", "Invite a friend to Writ."],
  ["They join", "Your friend signs in with their own wallet."],
  ["They qualify", `They link their own X account, at least ${MIN_X_ACCOUNT_DAYS} days old.`],
] as const;

/** The link as people will read it: no scheme, no www. */
export const displayLink = (url: string) => url.replace(/^https?:\/\//, "").replace(/^www\./, "");

/**
 * The referral link to hand out, how it pays, and the latest referrals with what
 * each one paid. `signIn` is the way in, for a visitor with no link yet.
 */
export function InvitePanel({
  account,
  inviteUrl,
  signIn,
}: {
  account: Account | null;
  inviteUrl: string | null;
  signIn?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const [explained, setExplained] = useState(false);
  const waiting = account ? account.referrals.joined - account.referrals.counted : 0;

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
    <section className="pts-invite" aria-labelledby="invite">
      <div className="pts-head">
        <h2 id="invite">Invite friends</h2>
        <button type="button" className="pf-link" onClick={() => setExplained(true)}>
          How Signal Bonuses work
          <Icon name="info" />
        </button>
      </div>
      <p>
        {`Your first ${REFERRAL_BASE_LIMIT} qualified referrals earn ${REFERRAL_BASE_WP} WP each. Signal Bonuses add up to ${fmt(MAX_SIGNAL_WP)} WP per qualified friend, based on their X audience and verification.`}
      </p>

      {account && inviteUrl ? (
        <div className="pts-link">
          <span title={inviteUrl}>{displayLink(inviteUrl)}</span>
          <button type="button" className="pf-button pf-solid" onClick={copy}>
            <Icon name={copied ? "tick" : "copy"} />
            {copied ? "Copied" : "Copy link"}
          </button>
        </div>
      ) : (
        <div className="pts-link pts-nolink">
          <span>Your link is ready as soon as you sign in.</span>
          {signIn}
        </div>
      )}
      {account && <p className="pts-joined">{friendsLine(account)}</p>}
      {/* Why each one has not is not known here, so only what qualifying takes is said. */}
      {waiting > 0 && (
        <p className="pts-waiting">
          <Icon name="clock" />
          <span>
            <b>{fmt(waiting)} not qualified yet</b> · A friend qualifies by linking an X account at least{" "}
            {MIN_X_ACCOUNT_DAYS} days old.
          </span>
        </p>
      )}

      <ol className="pts-how">
        {HOW.map(([title, body], i) => (
          <li key={title}>
            <i>{String(i + 1).padStart(2, "0")}</i>
            <b>{title}</b>
            <span>{body}</span>
          </li>
        ))}
      </ol>

      {account && <Signals list={account.referrals.recent} />}
      {explained && <SignalModal onClose={() => setExplained(false)} />}
    </section>
  );
}

/** The latest qualified referrals, each with what it paid and why. */
function Signals({ list }: { list: Signal[] }) {
  return (
    <div className="pts-signals">
      <h3>Latest referrals</h3>
      {list.length === 0 && <p>Your qualified referrals will appear here.</p>}
      <ul>
        {list.map((s) => (
          <li key={`${s.at}-${s.username}`}>
            <div className="desk-between">
              <b>@{s.username}</b>
              <strong>{fmt(s.total)} WP</strong>
            </div>
            <span>
              {[
                s.base > 0 && `Qualified ${fmt(s.base)}`,
                s.audience > 0 && `Audience ${s.tier} ${fmt(s.audience)}`,
                s.verified > 0 && `Verified X ${fmt(s.verified)}`,
                s.total === 0 && `Past your first ${REFERRAL_BASE_LIMIT} referrals, with no Signal Bonus`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
