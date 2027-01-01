"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Identity, PassStats, SignedOut, SignInButton } from "@/components/early/AccountPanel";
import { betaLive, BetaNotes, betaOnlyFor, FirstPosition, useBetaStatus } from "@/components/early/BetaPanel";
import { InvitePanel } from "@/components/early/InvitePanel";
import { Leaderboard } from "@/components/early/Leaderboard";
import { PassCard } from "@/components/early/PassCard";
import { PointsCard, PointsDialog } from "@/components/early/PointsCard";
import { QuestBoard } from "@/components/early/QuestBoard";
import type { XNotice } from "@/components/early/QuestRow";
import { EarnDialog } from "@/components/earn/EarnDialog";
import { Icon } from "@/components/earn/icons";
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


/** The page's three parts, each with an address of its own. X sends people back to #steps. */
const TABS = [
  ["steps", "Tasks"],
  ["invite", "Invite friends"],
  ["leaderboard", "Leaderboard"],
] as const;
type Tab = (typeof TABS)[number][0];

function useTab() {
  const [tab, setTab] = useState<Tab>("steps");
  useEffect(() => {
    const look = () => {
      const asked = TABS.find(([id]) => `#${id}` === window.location.hash);
      if (asked) setTab(asked[0]);
    };
    look();
    window.addEventListener("hashchange", look);
    return () => window.removeEventListener("hashchange", look);
  }, []);
  const show = (to: Tab) => {
    setTab(to);
    const { pathname, search } = window.location;
    window.history.replaceState(null, "", pathname + search + (to === "steps" ? "" : `#${to}`));
  };
  return [tab, show] as const;
}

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

  const [tab, show] = useTab();
  const [jump, setJump] = useState(0);
  const [shown, setShown] = useState<"points" | "rules" | null>(null);
  const { account, open } = early;

  const steps = stepsView(account, open, betaOnlyFor(beta));
  const live = betaLive(beta);
  const next = steps.findIndex((s) => s.state === "current");
  // The first option is written on Earn, and so is everything after the last step.
  const toEarn = (live || PUBLIC_SITE) && (next < 0 || steps[next].quest.id === "testnet");

  return (
    <>
      <section className="desk-sky">
        <div className="earn-wrap desk-alerts pts-alerts">
          {early.error && <p role="alert">{early.error}</p>}
          {!early.loading && <BetaNotes beta={beta} />}
          {/* PREVIEW ONLY, like middleware.ts: nobody can sign in here, so the account is made up. */}
          {account && (
            <p data-testid="sample-account">
              <b>Sample account.</b> Its points, rank, tasks and friends are made up. The leaderboard is live.
            </p>
          )}
        </div>
        <div className="earn-wrap pts-hero">
          <div className="pts-lead">
            <div className="pf-title">
              <h1>Writ Points</h1>
              {account &&
                (toEarn ? (
                  <Link href="/earn#test-positions" className="pf-new">
                    Open Earn
                    <Icon name="arrow" />
                  </Link>
                ) : (
                  next >= 0 && (
                    <button
                      type="button"
                      className="pf-new"
                      onClick={() => {
                        show("steps");
                        setJump(jump + 1);
                      }}
                    >
                      Next task {String(next + 1).padStart(2, "0")}
                      <Icon name="chevron" />
                    </button>
                  )
                ))}
            </div>
            <p className="pts-about-page">
              {live
                ? "Your Writ beta access is live. Write your first BTC option on GIWA Sepolia using test tokens. Use MetaMask on desktop for this beta."
                : PUBLIC_SITE
                  ? "Write BTC options on GIWA Sepolia, complete tasks and invite friends."
                  : "Complete tasks, invite friends and earn Writ Points. Early access will be prioritized from this board."}
            </p>
            {early.loading ? (
              <p className="pts-loading">Loading your account…</p>
            ) : account ? (
              <PassStats
                account={account}
                steps={steps}
                onTasks={() => show("steps")}
                onFriends={() => show("invite")}
              />
            ) : (
              <SignedOut invited={!!ref} auth={auth} />
            )}
          </div>
          <PassCard
            account={account}
            // A pass shown by its total alone (Account.breakdown) has nothing to open.
            onPoints={account && account.breakdown !== false ? () => setShown("points") : undefined}
            onRank={() => show("leaderboard")}
          />
        </div>
      </section>

      <div className="earn-wrap pts-body">
        <div className="pf-tabs pts-tabs" role="group" aria-label="Writ Points sections">
          {TABS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => show(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="pts-layout">
          {/* All three stay in place, so a link half typed into a step is still there on the way back to it. */}
          <div className="pts-main">
            <div hidden={tab !== "steps"}>
              <QuestBoard
                loading={early.loading}
                account={account}
                open={open}
                steps={steps}
                inviteUrl={inviteUrl}
                xNotice={xNotice}
                onAccount={onAccount}
                jump={jump}
              />
              {!early.loading && <FirstPosition beta={beta} />}
            </div>
            <div hidden={tab !== "invite"}>
              <InvitePanel
                account={account}
                inviteUrl={inviteUrl}
                signIn={!early.loading && !account && <SignInButton auth={auth} className="pf-button pf-solid" />}
              />
            </div>
            <div hidden={tab !== "leaderboard"}>
              <Leaderboard board={early.board} account={account} />
            </div>
          </div>
          <aside className="pts-aside">
            {account ? (
              <>
                <PointsCard account={account} steps={steps} />
                <Identity account={account} connect={open.connect} auth={auth} />
              </>
            ) : (
              <section aria-labelledby="your-points">
                <h2 id="your-points">Your points</h2>
                <p>{early.loading ? "Loading your account…" : "Sign in to see your points and rank."}</p>
              </section>
            )}
            <p className="pts-fineprint">
              <Icon name="info" />
              <span>
                Points measure early participation and have no cash value.{" "}
                <button type="button" className="pf-link" onClick={() => setShown("rules")}>
                  How points work
                </button>
              </span>
            </p>
          </aside>
        </div>
      </div>

      {shown === "points" && account && (
        <PointsDialog account={account} steps={steps} onClose={() => setShown(null)} />
      )}
      {shown === "rules" && (
        <EarnDialog title="How points work" onClose={() => setShown(null)}>
          <ol className="pts-rules">
            {RULES.map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ol>
        </EarnDialog>
      )}
    </>
  );
}
