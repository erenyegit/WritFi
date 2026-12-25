"use client";

import Link from "next/link";
import { useState } from "react";

import { CheckIcon, ChevronDownIcon, XIcon } from "@/components/Icons";
import { completeQuest, submitContestEntry, type SignIn } from "@/lib/early/client";
import { safeHref } from "@/lib/early/entryLink";
import { ARTICLE_QUESTION, postText, X_STEPS, type AnnouncementId, type OpenSteps, type Quest } from "@/lib/early/quests";
import {
  BEFORE_TIERS,
  describeTradeTiers,
  MAX_EXTRA_WP_PER_DAY,
  maxWpPerDay,
  TRADE_TIERS_FROM,
  tiersStartLabel,
} from "@/lib/early/tradePoints";
import type { Account } from "@/lib/early/types";
import { BETA_POST_URL, X_HANDLE, X_POST_URL } from "@/lib/site";

import { SignInButton } from "./AccountPanel";

/**
 * `current` is the first step still to do; it is the one the page points at.
 * `pending` is done, with its WP still to be added (Account.pending).
 */
export type QuestState = "done" | "pending" | "current" | "open" | "closed";

/** The outcome of Sign in with X as the page tells it: a problem, or just information. */
export interface XNotice {
  text: string;
  tone: "error" | "info";
}

interface Props {
  quest: Quest;
  step: number;
  state: QuestState;
  /** Open to the beta group only, and this visitor is signed out or outside it (QuestBoard). */
  betaOnly?: "signin" | "outside" | null;
  /** The last stop of its group draws no line onward. */
  last: boolean;
  /** Its details and controls are showing; the board keeps one step open at a time. */
  expanded: boolean;
  onToggle: () => void;
  loading: boolean;
  account: Account | null;
  inviteUrl: string | null;
  /** X accounts are linked with Sign in with X. */
  connect: boolean;
  /** The final wave's announcement on X, once its link is set. */
  finalWavePost: string | null;
  /** The Friday settlement post on X, once its link is set. */
  fridayPost: string | null;
  /** The December settlements post on X, once its link is set. */
  settledPost: string | null;
  /** The X contest, once its challenge post is set. */
  contest: OpenSteps["contest"];
  /** The first position's WP wait for the end of its UTC day. */
  firstOptionWaits: boolean;
  /** What came back from Sign in with X, worth saying. */
  onAccount: (a: Account) => void;
  auth: SignIn;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Starts Sign in with X; the server sends the browser on to X and back. */
const CONNECT_URL = "/api/early/x/connect";

/**
 * One stop on the route: a numbered stop on a line that runs down its group,
 * solid below each step done. Closed, the step is one line (its title, tags and
 * points) that opens on a tap; open, it adds why the step counts and how to do
 * it, under the title.
 */
export function QuestRow({ quest, step, state, betaOnly, last, expanded, onToggle, loading, ...rest }: Props) {
  const done = state === "done";
  const closed = state === "closed";
  const panel = `step-${quest.id}`;
  // A pass shown by its total alone (Account.breakdown) names no WP on a step done.
  const hideWp = done && rest.account?.breakdown === false;
  // Until the tiers start the page shows both rules, and the new one on the closed row too.
  const tiersAhead = Date.now() < TRADE_TIERS_FROM;

  return (
    <li className="relative">
      {/* From inside this stop to inside the next one: the stops, drawn over it, hide both ends. */}
      {!last && (
        <span
          aria-hidden="true"
          className={`absolute -bottom-6 left-[37px] top-6 border-l-2 sm:left-[49px] ${
            done ? "border-solid border-brand-600" : "border-dotted border-paper-rule"
          }`}
        />
      )}
      <h4>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={panel}
          className="grid w-full grid-cols-[36px_minmax(0,1fr)_auto_16px] items-center gap-x-4 px-5 py-3 text-left transition-colors hover:bg-paper-sunk focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand sm:gap-x-6 sm:px-8"
        >
          <Stop step={step} state={state} />
          <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className={`text-[15.5px] font-medium leading-snug sm:text-[16.5px] ${done ? "text-ink-500" : "text-ink"}`}>
              {quest.title}
            </span>
            {done && <Tag tone="good">Done</Tag>}
            {state === "pending" && <Tag tone="muted">Pending</Tag>}
            {quest.isNew && !done && <Tag tone="brand">New</Tag>}
            {state === "current" && rest.account && <Tag tone="brand">Next</Tag>}
            {/* Steps read as closed until the account loads; say "Soon" only once that is known. */}
            {closed && !loading && <Tag tone="muted">{betaOnly ? "Beta group" : quest.prize ? "Closed" : "Soon"}</Tag>}
            {quest.prize && (
              <span className="basis-full text-[13px] font-normal leading-snug text-brand">{quest.prize}</span>
            )}
            {quest.id === "testnet" && tiersAhead && (
              <span className="basis-full text-[13px] font-normal leading-snug text-brand">
                From {tiersStartLabel()} (00:00 UTC), extra positions earn {describeTradeTiers()}.
              </span>
            )}
          </span>
          {quest.prize ? (
            <span className={`label whitespace-nowrap ${done || (closed && !loading) ? "text-ink-400" : "text-ink-700"}`}>
              Contest
            </span>
          ) : hideWp ? (
            <span />
          ) : (
            <span
              className={`num whitespace-nowrap text-[16px] leading-none sm:text-[18px] ${done || state === "pending" || (closed && !loading) ? "text-ink-400" : "text-ink"}`}
            >
              +{quest.points}
              <span className="ml-1 text-[11px] text-ink-400">WP</span>
            </span>
          )}
          <ChevronDownIcon
            className={`h-4 w-4 text-ink-400 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      </h4>

      {expanded && (
        <div id={panel} className="grid grid-cols-[36px_minmax(0,1fr)] gap-x-4 px-5 pb-6 sm:gap-x-6 sm:px-8">
          <div className="col-start-2 min-w-0 sm:pr-10">
            <p className={`max-w-lg text-[14.5px] leading-relaxed ${done ? "text-ink-400" : "text-ink-500"}`}>
              {quest.body}
            </p>
            {quest.id === "testnet" && (
              <>
                {tiersAhead ? (
                  <p className="mt-1 max-w-lg text-[13.5px] text-ink-500">
                    First position: {quest.points} WP. Additional positions each day (UTC):{" "}
                    {describeTradeTiers(BEFORE_TIERS)}, up to {maxWpPerDay(BEFORE_TIERS)} WP a day. From{" "}
                    {tiersStartLabel()} (00:00 UTC): {describeTradeTiers()}, up to {MAX_EXTRA_WP_PER_DAY} WP a day.
                  </p>
                ) : (
                  <p className="mt-1 max-w-lg text-[13.5px] text-ink-500">
                    First position: {quest.points} WP. Additional positions each day (UTC): {describeTradeTiers()}, up
                    to {MAX_EXTRA_WP_PER_DAY} WP a day.
                  </p>
                )}
                {rest.firstOptionWaits && !done && state !== "pending" && (
                  <p className="mt-1 max-w-lg text-[13px] leading-snug text-ink-400">
                    The {quest.points} WP for your first position are pending until its day ends at 00:00 UTC, and are
                    confirmed after that, usually within a few hours.
                  </p>
                )}
                <p className="mt-1 max-w-lg text-[13px] leading-snug text-ink-400">
                  A position counts on the day it is checked, not the day it was opened: right after you open it on the
                  desk while signed in here, or when you press Check my wallet. Positions checked together all count on
                  that day.
                </p>
              </>
            )}
            <div className="mt-4 empty:hidden">
              <Controls quest={quest} state={state} betaOnly={betaOnly} loading={loading} {...rest} />
            </div>
          </div>
        </div>
      )}
    </li>
  );
}

type ControlsProps = Omit<Props, "step" | "last" | "expanded" | "onToggle">;

/** How to do the step, or what it is waiting for. */
function Controls({
  quest,
  state,
  betaOnly,
  loading,
  account,
  inviteUrl,
  connect,
  finalWavePost,
  fridayPost,
  settledPost,
  contest,
  onAccount,
  auth,
}: ControlsProps) {
  if (loading) return null;
  if (quest.id === "explain_option" && account?.contest) return <ContestEntry entry={account.contest} />;
  if (quest.id === "explain_option" && state === "closed" && contest && !contest.open) {
    return (
      <p className="text-[13.5px] text-ink-400">
        Entries closed{contest.closesAt ? ` on ${fmtContestClose(contest.closesAt)}` : ""}. The team is picking the
        winners.
      </p>
    );
  }
  if (state === "done") {
    // A pass shown by its total alone (Account.breakdown) says the step is done, not what it added.
    const totalOnly = account?.breakdown === false;
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13.5px] text-ink-500">
        <CheckIcon className="h-4 w-4 text-good" />
        {quest.id === "post_x" && account?.x
          ? `Post verified from @${account.x}`
          : quest.id === "testnet" && account && account.trades.counted > 0
            ? `${account.trades.counted} position${account.trades.counted === 1 ? "" : "s"} counted${totalOnly ? "" : ` · ${quest.points + account.trades.extra} WP from positions`}`
            : totalOnly
              ? "Completed"
              : "Added to your pass"}
        {quest.id === "testnet" && (
          <Link href="/earn#test-positions" className="link text-ink-500">
            Open the desk
          </Link>
        )}
      </p>
    );
  }
  if (state === "pending" && account?.pending) {
    return (
      <p className="max-w-lg text-[13.5px] leading-snug text-ink-500">
        {account.trades.counted} position{account.trades.counted === 1 ? "" : "s"} counted. The {account.pending.firstOption}{" "}
        WP for your first one are pending: they are not in your total or rank yet.{" "}
        {account.pending.after && Date.parse(account.pending.after) <= Date.now()
          ? "Its day has ended, and they are being confirmed."
          : "They are confirmed after this day ends at 00:00 UTC, usually within a few hours."}
      </p>
    );
  }
  if (state === "closed") {
    return (
      <p className="text-[13.5px] text-ink-400">
        {betaOnly === "outside"
          ? "Open now to the beta group. This wallet is not in the group yet."
          : betaOnly === "signin"
            ? "Open now to the beta group. In the group? Sign in with that wallet to do this step."
            : quest.id === "testnet"
              ? "Opens with the next testnet round."
              : "This step opens soon."}
      </p>
    );
  }
  if (!account) {
    return state === "current" ? (
      <div>
        <SignInButton
          auth={auth}
          className="btn-primary btn-sm"
          connectLabel="Sign in to start"
          // The board clips what passes its edge, and on a phone this button starts about 100px in.
          panelClassName="w-72 max-w-[calc(100vw-128px)]"
        />
        {auth.error && <p className="mt-2 text-[13px] leading-snug text-bad">{auth.error}</p>}
      </div>
    ) : null;
  }
  switch (quest.id) {
    case "follow_x":
      return <FollowStep account={account} connect={connect} onAccount={onAccount} />;
    case "post_x":
      return <PostStep account={account} inviteUrl={inviteUrl} onAccount={onAccount} />;
    case "like_x":
      return <LikeStep account={account} />;
    case "repost_x":
      return <RepostStep account={account} onAccount={onAccount} />;
    case "read_options_rewritten":
      return <ArticleStep account={account} onAccount={onAccount} />;
    case "beta_announcement":
      return <AnnouncementStep account={account} step="beta_announcement" postUrl={BETA_POST_URL} />;
    case "final_wave":
      return finalWavePost ? <AnnouncementStep account={account} step="final_wave" postUrl={finalWavePost} /> : null;
    case "friday_settlement":
      return fridayPost ? <FridayStep account={account} postUrl={fridayPost} /> : null;
    case "december_settlements":
      return settledPost ? <SettledStep account={account} postUrl={settledPost} /> : null;
    case "explain_option":
      return contest ? (
        <ContestStep account={account} contest={contest} inviteUrl={inviteUrl} onAccount={onAccount} />
      ) : null;
    case "testnet":
      return <TestnetStep onAccount={onAccount} />;
    default:
      return null;
  }
}

/** "Sun 29 Nov, 21:00 UTC". */
const fmtContestClose = (iso: string) =>
  `${new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

/** The entry as sent: it stays as it is, and the page says so. A link only when it is a safe http(s) URL. */
function ContestEntry({ entry }: { entry: { url: string; submittedAt: string } }) {
  const href = safeHref(entry.url);
  return (
    <div className="max-w-md">
      <p className="flex items-center gap-2 text-[14px] font-medium text-ink">
        <CheckIcon className="h-4 w-4 text-good" />
        Entry submitted
      </p>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="link mt-1.5 block break-all text-[13.5px]">
          {entry.url}
        </a>
      ) : (
        <p className="mt-1.5 whitespace-pre-wrap break-all text-[13.5px] text-ink-700">{entry.url}</p>
      )}
      <p className="mt-2 text-[13px] text-ink-400">
        Sent {fmtContestClose(entry.submittedAt)}. Entries cannot be changed. The team checks them when it picks the
        winners.
      </p>
    </div>
  );
}

/**
 * The X contest: the challenge post, the writer's invite link to put in the
 * quote, and one link to send back. One entry, kept as sent (contest.ts).
 */
function ContestStep({
  account,
  contest,
  inviteUrl,
  onAccount,
}: {
  account: Account;
  contest: NonNullable<OpenSteps["contest"]>;
  inviteUrl: string | null;
  onAccount: (a: Account) => void;
}) {
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const step = useStep(onAccount);
  if (!account.x) return <ConnectFirst action="enter" />;
  const copy = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl.replace("://www.", "://"));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // the link is on screen to copy by hand
    }
  };
  return (
    <div className="max-w-md">
      <div className="flex flex-wrap items-center gap-2">
        <a href={contest.post} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
          <XIcon className="h-3.5 w-3.5" />
          View challenge on X ↗
        </a>
        <button type="button" className="btn-quiet btn-sm" onClick={copy} disabled={!inviteUrl}>
          {copied ? "Copied" : "Copy my invite link"}
        </button>
      </div>
      {inviteUrl && <p className="num mt-2 break-all text-[12.5px] text-ink-400">{inviteUrl.replace("://www.", "://")}</p>}
      <ul className="mt-3 space-y-1 text-[13px] leading-snug text-ink-500">
        <li>Follow @{X_HANDLE}, then quote the challenge post with your explanation and your invite link.</li>
        {contest.closesAt && <li>Entries close {fmtContestClose(contest.closesAt)}.</li>}
      </ul>
      <form
        className="mt-4"
        onSubmit={(e) => {
          e.preventDefault();
          // Sent as typed: the entry is kept exactly as sent.
          step.run(() => submitContestEntry(url));
        }}
      >
        <label htmlFor="contest-url" className="label">
          Your quote post URL
        </label>
        <input
          id="contest-url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={`https://x.com/${account.x}/status/…`}
          inputMode="url"
          className="mt-1.5 h-9 w-full min-w-0 rounded-md border border-paper-rule bg-paper-sunk px-3 text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400"
        />
        <p className="mt-3 text-[13px] leading-snug text-ink-700">
          You can only submit once. Double-check your link before submitting.
        </p>
        <button type="submit" className="btn-ink btn-sm mt-2" disabled={step.busy || !url.trim()}>
          {step.busy ? "Submitting…" : "Submit entry"}
        </button>
      </form>
      {step.error && <p className="mt-2 text-[13px] leading-snug text-bad">{step.error}</p>}
    </div>
  );
}

function Stop({ step, state }: { step: number; state: QuestState }) {
  const base = "num relative flex h-9 w-9 items-center justify-center rounded-full text-[12px]";
  if (state === "done") {
    return (
      <span className={`${base} bg-brand-600 text-brand-on`}>
        <CheckIcon className="h-[18px] w-[18px]" />
      </span>
    );
  }
  if (state === "current") {
    return (
      <span className={`${base} border-2 border-brand bg-paper-sheet text-ink shadow-[0_0_0_4px_rgb(var(--brand)/0.14)]`}>
        {pad(step)}
      </span>
    );
  }
  if (state === "closed") {
    return <span className={`${base} border border-dashed border-paper-rule bg-paper-sheet text-ink-400`}>{pad(step)}</span>;
  }
  return <span className={`${base} border border-paper-rule bg-paper-sheet text-ink-700`}>{pad(step)}</span>;
}

function Tag({ tone, children }: { tone: "good" | "brand" | "muted"; children: React.ReactNode }) {
  const look =
    tone === "good"
      ? "bg-good/15 text-good"
      : tone === "brand"
        ? "bg-brand/15 text-brand"
        : "border border-paper-rule text-ink-400";
  return (
    <span className={`inline-flex h-5 items-center rounded px-1.5 font-mono text-[10px] uppercase tracking-[0.08em] ${look}`}>
      {children}
    </span>
  );
}

function useStep(onAccount: (a: Account) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<Account>) => {
    setBusy(true);
    setError(null);
    try {
      onAccount(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/**
 * An X step's account stays switchable until one of them has been credited,
 * or, for an invited account, once linking it has scored the invite (always,
 * on the first link), as the server holds it.
 */
const xLocked = (account: Account) =>
  X_STEPS.some((id) => account.done.includes(id)) || (account.invited && !!account.x);

/** An X step that has to come from the linked account: link it first. */
function ConnectFirst({ action }: { action: string }) {
  return (
    <div className="space-y-2">
      <a href={CONNECT_URL} className="btn-ink btn-sm">
        <XIcon className="h-3.5 w-3.5" />
        Connect X
      </a>
      <p className="text-[13px] text-ink-400">Connect your X account first, then {action} from it.</p>
    </div>
  );
}

function OpenPost() {
  return (
    <a href={X_POST_URL} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
      <XIcon className="h-3.5 w-3.5" />
      Open the post
    </a>
  );
}

/**
 * Following is checked on X, against the X account linked to the wallet with
 * Sign in with X: a follow cannot be claimed for an account that is not yours.
 */
function FollowStep({
  account,
  connect,
  onAccount,
}: {
  account: Account;
  connect: boolean;
  onAccount: (a: Account) => void;
}) {
  const step = useStep(onAccount);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={`https://x.com/intent/follow?screen_name=${X_HANDLE}`}
          target="_blank"
          rel="noopener noreferrer"
          className="btn-primary btn-sm"
        >
          <XIcon className="h-3.5 w-3.5" />
          Follow @{X_HANDLE}
        </a>
        {account.x ? (
          <button className="btn-ink btn-sm" disabled={step.busy} onClick={() => step.run(() => completeQuest("follow_x"))}>
            {step.busy ? "Checking on X…" : "Check my follow"}
          </button>
        ) : (
          connect && (
            <a href={CONNECT_URL} className="btn-ink btn-sm">
              Connect X
            </a>
          )
        )}
      </div>
      <p className="mt-2 text-[13px] text-ink-400">
        {account.x ? (
          <>
            We check that @{account.x} follows @{X_HANDLE}.
            {connect && !xLocked(account) && (
              <>
                {" "}
                <a href={CONNECT_URL} className="link text-ink-500">
                  Use another account
                </a>
              </>
            )}
          </>
        ) : (
          "Connect your X account so we can check the follow on it."
        )}
      </p>
      {step.error && <p className="mt-2 text-[13px] leading-snug text-bad">{step.error}</p>}
    </div>
  );
}

function PostStep({
  account,
  inviteUrl,
  onAccount,
}: {
  account: Account;
  inviteUrl: string | null;
  onAccount: (a: Account) => void;
}) {
  const [url, setUrl] = useState("");
  const step = useStep(onAccount);
  const intent = inviteUrl ? `https://x.com/intent/tweet?text=${encodeURIComponent(postText(inviteUrl))}` : undefined;
  if (!account.x) return <ConnectFirst action="post" />;
  return (
    <div className="max-w-md space-y-3">
      <a href={intent} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
        <XIcon className="h-3.5 w-3.5" />
        Write the post
      </a>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          step.run(() => completeQuest("post_x", { url: url.trim() }));
        }}
      >
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Link to your post"
          inputMode="url"
          aria-label="Link to your post on X"
          className="h-9 min-w-0 flex-1 rounded-md border border-paper-rule bg-paper-sunk px-3 text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400"
        />
        <button type="submit" className="btn-ink btn-sm" disabled={step.busy || !url.trim()}>
          {step.busy ? "Checking…" : "Confirm"}
        </button>
      </form>
      {account.x && <p className="text-[13px] text-ink-400">Post from @{account.x}.</p>}
      {step.error && <p className="text-[13px] leading-snug text-bad">{step.error}</p>}
    </div>
  );
}

/**
 * X keeps likes private, so the check signs in to X once more, allowed to read
 * this account's likes. It leaves the page and comes back with the result.
 */
function LikeStep({ account }: { account: Account }) {
  if (!account.x) return <ConnectFirst action="like" />;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <OpenPost />
        <a href={`${CONNECT_URL}?check=like`} className="btn-ink btn-sm">
          Check my like
        </a>
      </div>
      <p className="mt-2 text-[13px] text-ink-400">
        Likes are private on X, so X asks you to allow one read of your 5 latest likes on @{account.x}. Check right
        after you like.
      </p>
    </div>
  );
}

function RepostStep({ account, onAccount }: { account: Account; onAccount: (a: Account) => void }) {
  const step = useStep(onAccount);
  if (!account.x) return <ConnectFirst action="repost" />;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <OpenPost />
        <button className="btn-ink btn-sm" disabled={step.busy} onClick={() => step.run(() => completeQuest("repost_x"))}>
          {step.busy ? "Checking on X…" : "Check my repost"}
        </button>
      </div>
      <p className="mt-2 text-[13px] text-ink-400">We check that @{account.x} reposted it.</p>
      {step.error && <p className="mt-2 text-[13px] leading-snug text-bad">{step.error}</p>}
    </div>
  );
}

/** Goes through the site, which notes the open, and on to the article on X. */
const ARTICLE_LINK = "/api/early/article";

/**
 * Read the article, then answer its question and verify the like in one go.
 * A wrong answer is told here and costs no X check; a right one goes on to X,
 * which asks to allow one read of the latest likes, as in the like step, and
 * comes back with the result.
 */
function ArticleStep({ account, onAccount }: { account: Account; onAccount: (a: Account) => void }) {
  // Shown at once on the click; the server notes the open as the new tab loads.
  const [opened, setOpened] = useState(account.articleOpened);
  const [answer, setAnswer] = useState<string | null>(null);
  const step = useStep(onAccount);

  const verify = (choice: string) =>
    step.run(async () => {
      const next = await completeQuest("read_options_rewritten", { answer: choice });
      window.location.assign(`${CONNECT_URL}?check=article&answer=${encodeURIComponent(choice)}`);
      return next;
    });

  return (
    <div className="max-w-md">
      <a
        href={ARTICLE_LINK}
        target="_blank"
        rel="noopener"
        onClick={() => setOpened(true)}
        className={opened ? "btn-quiet btn-sm" : "btn-primary btn-sm"}
      >
        <XIcon className="h-3.5 w-3.5" />
        {opened ? "Open the article again" : "Read article"}
      </a>

      {!opened ? (
        <p className="mt-2 text-[13px] text-ink-400">It opens on X in a new tab. The question shows here after.</p>
      ) : !account.x ? (
        <div className="mt-4">
          <ConnectFirst action="like the article" />
        </div>
      ) : (
        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (answer) verify(answer);
          }}
        >
          <fieldset>
            <legend className="text-[14.5px] font-medium text-ink">{ARTICLE_QUESTION.text}</legend>
            <div className="mt-2.5 space-y-1.5">
              {ARTICLE_QUESTION.options.map((option) => (
                <label
                  key={option.id}
                  className={`flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-[14px] transition ${
                    answer === option.id
                      ? "border-ink-400 bg-paper-sunk text-ink"
                      : "border-paper-rule text-ink-700 hover:border-ink-300"
                  }`}
                >
                  <input
                    type="radio"
                    name="article-answer"
                    value={option.id}
                    checked={answer === option.id}
                    onChange={() => setAnswer(option.id)}
                    className="accent-brand-600"
                  />
                  {option.text}
                </label>
              ))}
            </div>
          </fieldset>
          <button type="submit" className="btn-ink btn-sm mt-3" disabled={step.busy || !answer}>
            {step.busy ? "Checking…" : "Answer & verify"}
          </button>
          <p className="mt-2 text-[13px] text-ink-400">
            Like the article on X first. X asks you to allow one read of your 5 latest likes on @{account.x}, so verify
            right after you like.
          </p>
        </form>
      )}
      {step.error && <p className="mt-2 text-[13px] leading-snug text-bad">{step.error}</p>}
    </div>
  );
}

/**
 * An announcement step: like, repost and reply to the step's post on X, then
 * one check of all three. Likes are private, so verifying signs in to X once
 * more to read the latest likes, as the like step does; the repost and the
 * reply are found when X sends the person back.
 */
function AnnouncementStep({ account, step, postUrl }: { account: Account; step: AnnouncementId; postUrl: string }) {
  if (!account.x) return <ConnectFirst action="like, repost and reply" />;
  return (
    <div className="max-w-md">
      <div className="flex flex-wrap items-center gap-2">
        <a href={postUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
          <XIcon className="h-3.5 w-3.5" />
          View announcement on X ↗
        </a>
        <a href={`${CONNECT_URL}?check=announce&step=${step}`} className="btn-ink btn-sm">
          Verify
        </a>
      </div>
      <ul className="mt-3 space-y-1 text-[13px] leading-snug text-ink-400">
        <li>From @{account.x}: like the post, repost it, and reply to the post itself (a reply to a comment does not count).</li>
        <li>
          Likes are private on X, so verifying asks you to allow one read of your 5 latest likes: verify before you like
          anything else.
        </li>
        <li>X&apos;s search reaches back 7 days: verify within 7 days of your repost and reply.</li>
      </ul>
    </div>
  );
}

/**
 * Friday settlement on X: like the post and reply to it, then paste the reply's
 * link. Claim WP signs in to X once to read the like; the reply is read from
 * its link (replyQuest.ts). The form goes to the connect route as a plain GET.
 */
function FridayStep({ account, postUrl }: { account: Account; postUrl: string }) {
  const [reply, setReply] = useState("");
  if (!account.x) return <ConnectFirst action="like and reply" />;
  return (
    <div className="max-w-md">
      <a href={postUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
        <XIcon className="h-3.5 w-3.5" />
        Open post on X ↗
      </a>
      <form action={CONNECT_URL} method="get" className="mt-4">
        <input type="hidden" name="check" value="reply" />
        <label htmlFor="friday-reply" className="label">
          Your reply link
        </label>
        <input
          id="friday-reply"
          name="reply"
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          placeholder={`https://x.com/${account.x}/status/…`}
          inputMode="url"
          autoComplete="off"
          className="mt-1.5 h-9 w-full min-w-0 rounded-md border border-paper-rule bg-paper-sunk px-3 text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400"
        />
        <button type="submit" className="btn-ink btn-sm mt-3" disabled={!reply.trim()}>
          Claim WP
        </button>
      </form>
      <p className="mt-3 text-[13px] leading-snug text-ink-400">
        From @{account.x}, reply to the post itself. Claiming reads your 5 latest likes on X, so claim before you like
        anything else.
      </p>
    </div>
  );
}

/**
 * December settlements on X: like the post, nothing else. Likes are private, so
 * the check signs in to X once more to read the latest likes, as the like step
 * does, and comes back with the result.
 */
function SettledStep({ account, postUrl }: { account: Account; postUrl: string }) {
  if (!account.x) return <ConnectFirst action="like" />;
  return (
    <div className="max-w-md">
      <div className="flex flex-wrap items-center gap-2">
        <a href={postUrl} target="_blank" rel="noopener noreferrer" className="btn-primary btn-sm">
          <XIcon className="h-3.5 w-3.5" />
          Open post on X ↗
        </a>
        <a href={`${CONNECT_URL}?check=settled`} className="btn-ink btn-sm">
          Check my like
        </a>
      </div>
      <p className="mt-3 text-[13px] leading-snug text-ink-400">
        Likes are private on X, so X asks you to allow one read of your 5 latest likes on @{account.x}. Check right
        after you like.
      </p>
    </div>
  );
}

function TestnetStep({ onAccount }: { onAccount: (a: Account) => void }) {
  const step = useStep(onAccount);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <Link href="/earn" className="btn-primary btn-sm">
          Open the desk
        </Link>
        <button className="btn-quiet btn-sm" disabled={step.busy} onClick={() => step.run(() => completeQuest("testnet"))}>
          {step.busy ? "Checking…" : "Check my wallet"}
        </button>
      </div>
      {step.error && <p className="mt-2 text-[13px] text-bad">{step.error}</p>}
    </div>
  );
}
