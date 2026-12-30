"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { AccountPanel } from "@/components/early/AccountPanel";
import { betaLive, BetaNotes, betaOnlyFor, FirstPosition, useBetaStatus } from "@/components/early/BetaPanel";
import { InvitePanel } from "@/components/early/InvitePanel";
import { Leaderboard } from "@/components/early/Leaderboard";
import { PassCard } from "@/components/early/PassCard";
import { PointsCard } from "@/components/early/PointsCard";
import { QuestBoard } from "@/components/early/QuestBoard";
import type { XNotice } from "@/components/early/QuestRow";
import { syncTrades, useEarly, useInviteRef, useSignIn } from "@/lib/early/client";
import { stepsView } from "@/lib/early/passView";
import { questById } from "@/lib/early/quests";
import type { Account } from "@/lib/early/types";

/** What Sign in with X can come back with (?x=), as the page says it. */
const X_NOTICES: Record<string, XNotice> = {
  young: {
    text: "This X account is too new to qualify for referral rewards. You can still use Writ Early Access.",
    tone: "info",
  },
  denied: { text: "X sign-in was cancelled.", tone: "error" },
  taken: { text: "That X account is already linked to another wallet.", tone: "error" },
  locked: {
    text: "This wallet's X account can't be changed: an X step was credited with it, or your invite was already scored with it.",
    tone: "error",
  },
  signin: { text: "Sign in with your wallet first, then connect X.", tone: "error" },
  failed: { text: "We could not connect X. Try again in a minute.", tone: "error" },
  expired: { text: "Signing in to X took more than 10 minutes. Press the button again.", tone: "error" },
  elsewhere: {
    text: "X opened in a different browser than the one you signed in with. Go back to your wallet app's browser, log in to x.com there, then try again.",
    tone: "error",
  },
  busy: { text: "We could not connect X. Try again in a minute.", tone: "error" },
  off: { text: "Connecting X is not open yet.", tone: "error" },
  liked: { text: "We found your like. It's on your pass.", tone: "info" },
  // The *seen outcomes: the step's check passed but no WP were added, so they name none (heldView.ts).
  likeseen: { text: "We found your like.", tone: "info" },
  notliked: {
    text: "We do not see the like among your 5 latest likes. Like the post, or unlike it and like it again if you liked it a while ago, then check right away.",
    tone: "error",
  },
  likeother: { text: "That is a different X account. Sign in to X with the account linked here.", tone: "error" },
  likenox: { text: "Connect your X account first, then check the like.", tone: "error" },
  likelimit: { text: "That is the daily limit of checks on X. Try again tomorrow.", tone: "error" },
  likefailed: { text: "We could not check X just now. Try again in a minute.", tone: "error" },
  articledone: {
    text: `Article mission completed. +${questById("read_options_rewritten")?.points ?? 0} WP added to your pass.`,
    tone: "info",
  },
  articleseen: { text: "Article mission completed.", tone: "info" },
  articlenolike: {
    text: "We couldn't verify your like yet. Like the article on X, then verify right away. If you liked it a while ago, unlike it and like it again.",
    tone: "error",
  },
  articlenox: { text: "Connect your X account to complete this mission.", tone: "error" },
  articleopen: { text: "Open the article first, then answer.", tone: "error" },
  articlewrong: { text: "That is not the answer. Have another look at the article and try again.", tone: "error" },
  announcedone: {
    text: `Beta announcement mission completed. +${questById("beta_announcement")?.points ?? 0} WP added to your pass.`,
    tone: "info",
  },
  finalwavedone: {
    text: `Final wave mission completed. +${questById("final_wave")?.points ?? 0} WP added to your pass.`,
    tone: "info",
  },
  announceseen: { text: "Beta announcement mission completed.", tone: "info" },
  finalwaveseen: { text: "Final wave mission completed.", tone: "info" },
  announcenolike: {
    text: "We do not see your like among your 5 latest likes. Like the announcement, then verify right away.",
    tone: "error",
  },
  announcenorepost: {
    text: "We found your like, but no repost of the announcement from the last 7 days. Repost it, then verify again in a minute.",
    tone: "error",
  },
  announcenoreply: {
    text: "We found your like, but no reply to the announcement itself from the last 7 days. A reply to a comment does not count: reply to the post, then verify again in a minute.",
    tone: "error",
  },
  announcenoboth: {
    text: "We found your like, but not your repost or your reply to the post. Do both, then verify again in a minute.",
    tone: "error",
  },
  announcereplyunknown: {
    text: "We found your like and your repost, but could not finish checking your reply: you have more replies under the announcement than one check reads, and the newest ones reply to comments, not to the post. Reply to the post itself once more (the newest replies are read first), then verify.",
    tone: "error",
  },
  announcenorepostreplyunknown: {
    text: "We found your like, but no repost of the announcement from the last 7 days, and we could not finish checking your reply: you have more replies under it than one check reads. Repost it and reply to the post itself, then verify again.",
    tone: "error",
  },
  announcefailed: { text: "We could not check X just now. Try again in a minute.", tone: "error" },
  fridaydone: {
    text: `Friday settlement mission completed. +${questById("friday_settlement")?.points ?? 0} WP added to your pass.`,
    tone: "info",
  },
  fridayseen: { text: "Friday settlement mission completed.", tone: "info" },
  settledseen: { text: "December settlements mission completed.", tone: "info" },
  settleddone: {
    text: `December settlements mission completed. +${questById("december_settlements")?.points ?? 0} WP added to your pass.`,
    tone: "info",
  },
  settlednolike: {
    text: "We do not see your like among your 5 latest likes. Like the post, or unlike it and like it again if you liked it a while ago, then check right away.",
    tone: "error",
  },
  replybad: { text: "That is not a link to a post on X. Copy your reply's link from X and paste it again.", tone: "error" },
  replytaken: { text: "That reply has already been used by another wallet.", tone: "error" },
  replygone: { text: "We could not find that reply on X. Check the link, and that the post is public.", tone: "error" },
  replyother: {
    text: "That reply is from a different X account. Paste a reply from the X account linked here.",
    tone: "error",
  },
  replynotdirect: {
    text: "That post is not a reply to our post itself. A reply to a comment does not count: reply to the post, then paste that link.",
    tone: "error",
  },
  replynolike: {
    text: "We do not see your like among your 5 latest likes. Like the post, then claim right away.",
    tone: "error",
  },
  replyfailed: { text: "We could not check X just now. Try again in a minute.", tone: "error" },
};

/** The site is public (COMING_SOON off, fixed at build): the desk is open to every wallet. */
const PUBLIC_SITE = process.env.COMING_SOON !== "true";

const RULES = [
  "Points measure early participation. They are not a token, have no cash value, and do not promise one.",
  PUBLIC_SITE
    ? "We review the accounts at the top of the board."
    : "We pick the first Writ Fi users from this board, and we review the accounts at the top before we do.",
  "One wallet and one X account per person. Duplicate or automated accounts are taken off the board.",
  "A friend counts once they join with your link and connect an X account at least 30 days old. Base referral WP applies to your first 10 qualified referrals; Signal Bonuses have no limit.",
];

export default function EarlyAccessPage() {
  const early = useEarly();
  const ref = useInviteRef();
  const { setAccount, loadBoard } = early;

  const onAccount = useCallback(
    (account: Account | null) => {
      setAccount(account);
      loadBoard();
    },
    [setAccount, loadBoard],
  );
  const auth = useSignIn(onAccount);

  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => setOrigin(window.location.origin), []);

  // Back from Sign in with X: show how it went once, then drop ?x= from the address.
  const [xNotice, setXNotice] = useState<XNotice | null>(null);
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get("x");
    if (!outcome) return;
    setXNotice(X_NOTICES[outcome] ?? null);
    url.searchParams.delete("x");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);
  const inviteUrl = early.account && origin ? `${origin}/r/${early.account.code}` : null;
  // A wallet whose beta access is live sees that first; everyone else, the board's call to earn a place.
  const beta = useBetaStatus(early.account?.address ?? null, !early.loading);

  // Positions opened since the last visit (in another tab, on another device, or
  // before positions earned points) are counted when the page opens: once per
  // signed-in wallet, and only for a wallet that can hold positions.
  const signedIn = early.account?.address ?? null;
  const canTrade = early.open.testnet && !!beta.status && betaOnlyFor(beta) === null;
  useEffect(() => {
    if (!signedIn || !canTrade) return;
    let alive = true;
    syncTrades()
      .then((r) => alive && onAccount(r.account))
      .catch(() => undefined); // the pass keeps what was counted before
    return () => {
      alive = false;
    };
  }, [signedIn, canTrade, onAccount]);

  const steps = stepsView(early.account, early.open, betaOnlyFor(beta));
  const live = betaLive(beta);

  return (
    <div className="earn-wrap pf pts">
      <div className="pf-title">
        <div>
          <h1>Writ Points</h1>
          <p>
            {live
              ? "Your Writ beta access is live. Write your first BTC option on GIWA Sepolia using test tokens. Use MetaMask on desktop for this beta."
              : PUBLIC_SITE
                ? "Write BTC options on GIWA Sepolia with test tokens, and earn Writ Points as you go: tasks, friends and your positions. Use MetaMask on desktop."
                : "Complete tasks, invite friends and earn Writ Points. Early access will be prioritized from this board."}
          </p>
        </div>
        {(live || PUBLIC_SITE) && (
          <div className="pf-tools">
            <Link href="/earn#test-positions" className="pf-button">
              {live ? "Open beta desk" : "Open the desk"}
            </Link>
          </div>
        )}
      </div>

      <div className="earn-alerts pts-alerts">
        {early.error && <p role="alert">{early.error}</p>}
        {!early.loading && <BetaNotes beta={beta} />}
      </div>

      {/* Two columns of cards. On a phone they are one, in the order points.css gives each. */}
      <div className="pts-layout">
        <div className="pts-main">
          <QuestBoard
            loading={early.loading}
            account={early.account}
            open={early.open}
            steps={steps}
            inviteUrl={inviteUrl}
            xNotice={xNotice}
            onAccount={onAccount}
            auth={auth}
          />
          {!early.loading && <FirstPosition beta={beta} had={!!early.account && early.account.trades.counted > 0} />}
          <InvitePanel account={early.account} inviteUrl={inviteUrl} />
        </div>
        <div className="pts-aside">
          <section id="account" className="earn-sheet pts-pass" aria-label="Your pass">
            <PassCard account={early.account} />
            <AccountPanel
              loading={early.loading}
              account={early.account}
              invited={!!ref && !early.account}
              open={early.open}
              auth={auth}
            />
          </section>
          {early.account && <PointsCard account={early.account} steps={steps} />}
          <Leaderboard board={early.board} account={early.account} />
        </div>
      </div>

      <section className="earn-sheet pts-box pts-rules" aria-labelledby="rules">
        <h2 id="rules">How points work</h2>
        <ol>
          {RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ol>
      </section>
    </div>
  );
}
