"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { addressUrl } from "@/lib/addresses";
import {
  contestAdmin,
  exportRows,
  giftPoints,
  setContestAdmin,
  walletStops,
  type ContestAdmin,
  type GiftPlan,
} from "@/lib/early/client";
import { contestCsv, safeHref } from "@/lib/early/entryLink";
import type { ExportRow } from "@/lib/early/types";
import type { WalletStops } from "@/lib/early/wpStop";

const TOKEN_KEY = "writ:early-admin";

const STEP_LABELS: Record<string, string> = {
  waitlist: "Waitlist",
  follow_x: "Follow",
  post_x: "Post",
  like_x: "Like",
  repost_x: "Repost",
  testnet: "Testnet",
};

/**
 * The team's view of the whole list: full wallets, X accounts and who invited
 * whom, in board order, with a CSV download to pick early users from.
 */
export default function EarlyAdminPage() {
  const [token, setToken] = useState("");
  const [rows, setRows] = useState<ExportRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");

  const load = async (t: string) => {
    setBusy(true);
    setError(null);
    try {
      setRows(await exportRows(t));
      try {
        window.sessionStorage.setItem(TOKEN_KEY, t);
      } catch {
        // stays in the field only
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setRows(null);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.sessionStorage.getItem(TOKEN_KEY);
    } catch {
      saved = null;
    }
    if (saved) {
      setToken(saved);
      void load(saved);
    }
  }, []);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase().replace(/^@/, "");
    if (!rows || !f) return rows;
    return rows.filter(
      (r) =>
        r.address.toLowerCase().includes(f) ||
        (r.x ?? "").toLowerCase().includes(f),
    );
  }, [rows, filter]);

  const stats = useMemo(() => {
    if (!rows) return null;
    const live = rows.filter((r) => !r.hidden);
    return {
      people: live.length,
      withX: live.filter((r) => r.x).length,
      friends: live.reduce((n, r) => n + r.referrals, 0),
      testnet: live.filter((r) => r.quests.includes("testnet")).length,
    };
  }, [rows]);

  return (
    <div className="pt-10 sm:pt-14">
      <header className="max-w-2xl">
        <div className="eyebrow">Team only</div>
        <h1 className="display mt-3 text-[34px] leading-[1.1] sm:text-[40px]">
          Early access list
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-ink-500">
          Everyone who signed in, in board order. Download the list to pick the
          first users.
        </p>
      </header>

      <form
        className="mt-8 flex max-w-xl gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim()) void load(token.trim());
        }}
      >
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Admin token"
          aria-label="Admin token"
          autoComplete="off"
          className="h-11 min-w-0 flex-1 rounded border border-paper-rule bg-paper-sheet px-3.5 font-mono text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400"
        />
        <button className="btn-ink h-11" disabled={busy || !token.trim()}>
          {busy ? "Loading…" : rows ? "Reload" : "Load"}
        </button>
      </form>
      {error && <p className="mt-3 text-[13.5px] text-bad">{error}</p>}

      {rows && stats && (
        <>
          <dl className="mt-8 grid grid-cols-2 gap-px overflow-hidden rounded border border-paper-line bg-paper-line md:grid-cols-4">
            <Stat label="In line" value={stats.people} />
            <Stat label="X linked" value={stats.withX} />
            <Stat label="Friends counted" value={stats.friends} />
            <Stat label="Wrote an option" value={stats.testnet} />
          </dl>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter by wallet or X handle"
              aria-label="Filter"
              className="h-9 w-full max-w-xs rounded border border-paper-rule bg-paper-sheet px-3 text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400"
            />
            <button className="btn-quiet btn-sm" onClick={() => download(rows)}>
              Download CSV
            </button>
          </div>

          <div className="sheet mt-4 overflow-x-auto">
            <table className="w-full min-w-[1280px] text-left text-[13.5px]">
              <thead>
                <tr className="table-head">
                  {[
                    "#",
                    "Wallet",
                    "X",
                    "X profile",
                    "Points",
                    "Friends",
                    "Referral WP",
                    "Steps",
                    "Joined",
                    "Invited by",
                  ].map((h) => (
                    <th
                      key={h}
                      className="whitespace-nowrap px-4 py-2.5 font-medium"
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown?.map((r) => (
                  <tr
                    key={r.address}
                    className={`border-t border-paper-line ${r.hidden ? "text-ink-300" : ""}`}
                  >
                    <td className="num px-4 py-3 text-ink-400">
                      {r.rank ?? "held"}
                    </td>
                    <td className="px-4 py-3">
                      <a
                        href={addressUrl(r.address)}
                        target="_blank"
                        rel="noreferrer"
                        className="num text-[12.5px] text-ink underline-offset-4 hover:underline"
                      >
                        {r.address}
                      </a>
                    </td>
                    <td className="px-4 py-3">
                      {r.x ? (
                        <a
                          href={r.xPost ?? `https://x.com/${r.x}`}
                          target="_blank"
                          rel="noreferrer"
                          className="link"
                        >
                          @{r.x}
                        </a>
                      ) : (
                        <span className="text-ink-300">none</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-[12.5px] text-ink-500">
                      {r.xFollowers !== null ? (
                        <>
                          <span className="num text-ink">
                            {r.xFollowers.toLocaleString("en-US")}
                          </span>{" "}
                          followers
                          {r.xVerified ? " · verified" : ""}
                          {r.xCreatedAt
                            ? ` · since ${r.xCreatedAt.slice(0, 7)}`
                            : ""}
                          {r.referralStatus &&
                            r.referralStatus !== "qualified" && (
                              <span className="text-bad">
                                {" "}
                                · {r.referralStatus.replace(/_/g, " ")}
                              </span>
                            )}
                        </>
                      ) : (
                        ""
                      )}
                    </td>
                    <td className="num px-4 py-3 text-ink">
                      {r.points.toLocaleString("en-US")}
                    </td>
                    <td className="num px-4 py-3">
                      {r.referrals}
                      <span className="text-ink-400"> / {r.invited}</span>
                    </td>
                    <td className="num px-4 py-3 text-ink-500">
                      {r.referralWp ? r.referralWp.toLocaleString("en-US") : ""}
                    </td>
                    <td className="px-4 py-3 text-ink-500">
                      {r.quests
                        .split(" ")
                        .filter(Boolean)
                        .map((q) => STEP_LABELS[q] ?? (q.startsWith("gift:") ? `gift (${q.slice(5)})` : q))
                        .join(", ")}
                    </td>
                    <td className="num whitespace-nowrap px-4 py-3 text-ink-500">
                      {r.joinedAt.slice(0, 10)}
                    </td>
                    <td className="num whitespace-nowrap px-4 py-3 text-[12.5px] text-ink-500">
                      {r.invitedBy
                        ? `${r.invitedBy.slice(0, 6)}…${r.invitedBy.slice(-4)}`
                        : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {shown?.length === 0 && (
              <p className="px-4 py-8 text-center text-[14px] text-ink-400">
                Nobody matches.
              </p>
            )}
          </div>
          <p className="mt-3 text-[12.5px] text-ink-400">
            Friends shows qualified / joined. X profile is the snapshot taken
            when the account linked X, which its referral was scored from. Held
            accounts are off the public board and listed last.
          </p>

          <ContestPanel token={token.trim()} />

          <GiftPanel token={token.trim()} onGiven={() => void load(token.trim())} />

          <StopPanel token={token.trim()} />
        </>
      )}
    </div>
  );
}

const field =
  "mt-1 h-10 w-full rounded border border-paper-rule bg-paper-sheet px-3 text-[14px] text-ink outline-none transition placeholder:text-ink-300 focus:border-ink-400";

/**
 * A one-time gift of Writ Points to a list of wallets, such as the beta's first
 * wave. Paste any text with the wallets in it (every 0x address counts), preview
 * who would get it, then give it. A wallet gets each gift once, however often
 * this is pressed, so a second press only reports who had it.
 */
function GiftPanel({ token, onGiven }: { token: string; onGiven: () => void }) {
  const [id, setId] = useState("beta_wave1");
  const [points, setPoints] = useState("250");
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<GiftPlan | null>(null);
  /** Exactly what the preview asked about: Give sends this, never the fields as they are now. */
  const [previewed, setPreviewed] = useState<{ id: string; points: number; wallets: string[] } | null>(null);
  const [given, setGiven] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by every request and every edit: an answer to anything older is dropped. */
  const latest = useRef(0);
  /** Requests still out, so the fields unlock when the last one is back, current or not. */
  const out = useRef(0);
  const wallets = useMemo(
    () => [...new Set((text.match(/0x[0-9a-fA-F]{40}/g) ?? []).map((w) => w.toLowerCase()))],
    [text],
  );
  // Whatever changes after a preview needs a new preview before giving.
  useEffect(() => {
    latest.current += 1;
    setPlan(null);
    setPreviewed(null);
    setGiven(false);
  }, [id, points, text]);

  const send = async (gift: { id: string; points: number; wallets: string[] }, apply: boolean) => {
    const n = ++latest.current;
    out.current += 1;
    setBusy(true);
    setError(null);
    try {
      const p = await giftPoints(token, { ...gift, apply });
      // A gift given is reported whatever happened on screen since; a preview
      // answered after an edit or a newer request is not this screen's and is dropped.
      if (apply) onGiven();
      if (n !== latest.current) return;
      setPlan(p);
      setPreviewed(gift);
      setGiven(apply);
    } catch (e) {
      if (n === latest.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      out.current -= 1;
      if (out.current === 0) setBusy(false);
    }
  };
  const preview = () => send({ id: id.trim(), points: Number(points), wallets }, false);
  const give = () => previewed && send(previewed, true);

  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <details className="mt-2">
        <summary className="cursor-pointer text-[13px] text-ink-500">
          {title} ({items.length})
        </summary>
        <ul className="mt-1.5 space-y-0.5 font-mono text-[12.5px] text-ink-500">
          {items.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      </details>
    );

  return (
    <section className="mt-14 max-w-3xl border-t border-paper-line pt-10">
      <div className="eyebrow">Gift points</div>
      <h2 className="display mt-3 text-[26px] leading-tight">Give Writ Points once</h2>
      <p className="mt-2 text-[14.5px] leading-relaxed text-ink-500">
        Paste the wallets (any text: every 0x address in it is read), preview who gets the gift, then give it. A
        wallet gets each gift once: giving it again adds nothing.
      </p>
      {/* Locked while a request is out, so what comes back is about what is on screen. */}
      <fieldset disabled={busy} className="contents">
        <div className="mt-5 grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
          <label className="text-[13px] text-ink-500">
            Gift name
            <input value={id} onChange={(e) => setId(e.target.value)} className={`${field} font-mono`} />
          </label>
          <label className="text-[13px] text-ink-500">
            WP each
            <input value={points} onChange={(e) => setPoints(e.target.value)} inputMode="numeric" className={`${field} num`} />
          </label>
        </div>
        <label className="mt-3 block text-[13px] text-ink-500">
          Wallets
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={5}
            placeholder="0x… addresses: one a line, comma separated, or a BETA_WRITERS= line"
            className={`${field} h-auto py-2 font-mono text-[12.5px]`}
          />
        </label>
      </fieldset>
      <p className="mt-1.5 text-[12.5px] text-ink-400">
        {wallets.length} wallet{wallets.length === 1 ? "" : "s"} in the text.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button className="btn-quiet btn-sm" disabled={busy || wallets.length === 0} onClick={preview}>
          {busy && !given && !plan ? "Checking…" : "Preview"}
        </button>
        {plan && previewed && !given && plan.credit.length > 0 && (
          <button className="btn-ink btn-sm" disabled={busy} onClick={give}>
            {busy
              ? "Giving…"
              : `Give ${previewed.points} WP to ${plan.credit.length} wallet${plan.credit.length === 1 ? "" : "s"}`}
          </button>
        )}
      </div>
      {error && <p className="mt-3 text-[13.5px] text-bad">{error}</p>}
      {plan && previewed && (
        <div className="sheet mt-5 px-5 py-4 text-[14px]">
          <p className="font-medium text-ink">
            {given
              ? `Given: ${plan.points} WP to ${plan.credit.length} wallet${plan.credit.length === 1 ? "" : "s"}.`
              : `Preview: ${plan.credit.length} wallet${plan.credit.length === 1 ? "" : "s"} would get ${plan.points} WP. Nothing is given yet.`}
          </p>
          <p className="mt-1 text-[13px] text-ink-500">
            Gift &ldquo;{previewed.id}&rdquo;, {previewed.points} WP each, for the {previewed.wallets.length} wallet
            {previewed.wallets.length === 1 ? "" : "s"} previewed. {plan.already.length} already had it;{" "}
            {plan.missing.length} not in Early access.
          </p>
          {list(given ? "Given to" : "Would get it", plan.credit)}
          {list("Already had it", plan.already)}
          {list("Not in Early access", plan.missing)}
          {list("Held: nothing credited", plan.held ?? [])}
          {list("Stopped: on record at 0 WP", plan.stopped ?? [])}
        </div>
      )}
    </section>
  );
}

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * One wallet's WP stops: why it earns no new WP, since when, and the release.
 * Every action needs a name and a reason, and stays on the record below it.
 */
function StopPanel({ token }: { token: string }) {
  const [address, setAddress] = useState("");
  const [by, setBy] = useState("");
  const [note, setNote] = useState("");
  const [wallet, setWallet] = useState<WalletStops | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (action?: "release" | "reopen" | "exempt" | "unexempt") => {
    setBusy(true);
    setError(null);
    try {
      // An action is about the wallet on screen, whatever the field says now.
      setWallet(await walletStops(token, action && wallet ? { address: wallet.address, action, by, note } : { address: address.trim() }));
      if (action) setNote("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (!action) setWallet(null);
    } finally {
      setBusy(false);
    }
  };

  const open = wallet?.stops.some((s) => !s.releasedAt) ?? false;
  const released = wallet?.stops.some((s) => s.releasedAt) ?? false;
  const ready = !busy && by.trim().length > 1 && note.trim().length > 2;

  return (
    <section className="mt-14 max-w-3xl border-t border-paper-line pt-10">
      <div className="eyebrow">WP stops</div>
      <h2 className="display mt-3 text-[26px] leading-tight">Why a wallet earns no new WP</h2>
      <p className="mt-2 text-[14.5px] leading-relaxed text-ink-500">
        A stop leaves the balance as it is and adds nothing to it. A released wallet earns again from then on; what it
        did meanwhile stays at 0 WP. To make up for it, give a gift.
      </p>
      <form
        className="mt-5 flex max-w-xl gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (address.trim()) void send();
        }}
      >
        <input
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="0x… wallet"
          aria-label="Wallet"
          className={`${field} mt-0 font-mono text-[12.5px]`}
        />
        <button className="btn-quiet btn-sm h-10" disabled={busy || !address.trim()}>
          Look up
        </button>
      </form>
      {error && <p className="mt-3 text-[13.5px] text-bad">{error}</p>}
      {wallet && (
        <div className="sheet mt-5 px-5 py-4 text-[14px]">
          <p className="break-all font-mono text-[12.5px] text-ink">{wallet.address}</p>
          <p className="mt-1 font-medium text-ink">
            {wallet.exempt
              ? `Exempt: no rule stops it (${wallet.exempt.reason}, ${wallet.exempt.by}).`
              : open
                ? wallet.enforced
                  ? "Stopped: earns no new WP."
                  : "Stop on record, not in force: stops are off on this deployment."
                : "Not stopped."}
            {wallet.held ? " Its balance is also held after a review." : ""}
          </p>
          {wallet.stops.map((s) => (
            <details key={s.rule} className="mt-3 border-t border-paper-line pt-3">
              <summary className="cursor-pointer text-[13.5px] text-ink">
                Rule {s.rule}, since {utc(s.since)}
                {s.releasedAt ? ` · released ${utc(s.releasedAt)} by ${s.releasedBy}: ${s.note}` : ""}
              </summary>
              <p className="mt-2 text-[12.5px] text-ink-500">
                {s.version} · {s.source} · matched on chain {utc(s.detectedAt)} · read to final block {s.finalBlock}
              </p>
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[12px] text-ink-500">
                {JSON.stringify(s.evidence, null, 1)}
                {"\n"}
                {s.txs.join("\n")}
              </pre>
            </details>
          ))}
          <div className="mt-4 grid gap-3 border-t border-paper-line pt-4 sm:grid-cols-2">
            <label className="text-[13px] text-ink-500">
              Your name
              <input value={by} onChange={(e) => setBy(e.target.value)} className={field} />
            </label>
            <label className="text-[13px] text-ink-500">
              Reason
              <input value={note} onChange={(e) => setNote(e.target.value)} className={field} />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {open && (
              <button className="btn-ink btn-sm" disabled={!ready} onClick={() => void send("release")}>
                Release
              </button>
            )}
            {released && !wallet.exempt && (
              <button className="btn-quiet btn-sm" disabled={!ready} onClick={() => void send("reopen")}>
                Take the release back
              </button>
            )}
            <button
              className="btn-quiet btn-sm"
              disabled={!ready}
              onClick={() => void send(wallet.exempt ? "unexempt" : "exempt")}
            >
              {wallet.exempt ? "End the exemption" : "Exempt for good"}
            </button>
          </div>
          {wallet.log.length > 0 && (
            <ul className="mt-4 space-y-0.5 border-t border-paper-line pt-3 text-[12.5px] text-ink-500">
              {wallet.log.map((l, i) => (
                <li key={i}>
                  {utc(l.at)} · {l.action}
                  {l.rule ? ` ${l.rule}` : ""} · {l.by}
                  {l.note ? `: ${l.note}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The contest's planned close, offered when none is set yet: 29 Nov 2026,
 * 21:00 UTC, which is 30 Nov 2026, 00:00 in Turkey (UTC+3). The field is in
 * UTC, so midnight in Turkey is entered as 21:00 the day before.
 */
const CONTEST_CLOSE_DEFAULT = "2026-11-29T21:00";

/** "2026-11-29T21:00" (UTC) for a datetime field, from an ISO time. */
const toUtcField = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 16) : CONTEST_CLOSE_DEFAULT);
const fmtUtc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * The X contest ("Explain a BTC option to a friend"): its challenge post and
 * closing time, set here with no deploy, and every entry with its X account,
 * wallet, link and time, with a CSV download. Entries stay as sent.
 */
function ContestPanel({ token }: { token: string }) {
  const [contest, setContest] = useState<ContestAdmin | null>(null);
  const [post, setPost] = useState("");
  const [closes, setCloses] = useState(CONTEST_CLOSE_DEFAULT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const show = (c: ContestAdmin) => {
    setContest(c);
    setPost(c.post ?? "");
    setCloses(toUtcField(c.closesAt));
  };
  const refresh = async () => {
    setBusy(true);
    setError(null);
    try {
      show(await contestAdmin(token));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (token) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      show(await setContestAdmin(token, { post: post.trim(), closesAt: closes ? `${closes}:00Z` : "" }));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const entries = contest?.entries ?? [];
  return (
    <section className="mt-14 max-w-4xl border-t border-paper-line pt-10">
      <div className="eyebrow">Contest</div>
      <h2 className="display mt-3 text-[26px] leading-tight">Explain a BTC option to a friend</h2>
      <p className="mt-2 text-[14.5px] leading-relaxed text-ink-500">
        Paste the challenge post and save; no deploy is needed. Early access pages opened or reloaded after that show
        the step within ten seconds. A page already open shows it on its next refresh: every 30 seconds once signed in,
        otherwise when reloaded. It takes entries until the closing time. Leave the post empty to hide it. One entry
        per wallet and per X account, kept exactly as sent; only http(s) links are clickable.
      </p>
      <fieldset disabled={busy} className="contents">
        <div className="mt-5 grid gap-3 sm:grid-cols-[minmax(0,1fr)_220px]">
          <label className="text-[13px] text-ink-500">
            Challenge post on X
            <input
              value={post}
              onChange={(e) => setPost(e.target.value)}
              placeholder="https://x.com/Writ_Fi/status/…"
              inputMode="url"
              className={`${field} font-mono text-[12.5px]`}
            />
          </label>
          <label className="text-[13px] text-ink-500">
            Closes (UTC)
            <input type="datetime-local" value={closes} onChange={(e) => setCloses(e.target.value)} className={`${field} num`} />
          </label>
        </div>
      </fieldset>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button className="btn-ink btn-sm" disabled={busy || !token} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button className="btn-quiet btn-sm" disabled={busy || !token} onClick={refresh}>
          Refresh entries
        </button>
        <button className="btn-quiet btn-sm" disabled={entries.length === 0} onClick={() => downloadEntries(entries)}>
          Download CSV
        </button>
        {saved && <span className="text-[13px] text-good">Saved.</span>}
      </div>
      {error && <p className="mt-3 text-[13.5px] text-bad">{error}</p>}
      {contest && (
        <p className="mt-3 text-[13.5px] text-ink-500">
          {contest.post
            ? contest.open
              ? `Shown on Early access and taking entries${contest.closesAt ? ` until ${fmtUtc(contest.closesAt)}` : ""}.`
              : `Shown on Early access, closed${contest.closesAt ? ` since ${fmtUtc(contest.closesAt)}` : ""}.`
            : "Not shown on Early access: no challenge post yet."}{" "}
          {entries.length} entr{entries.length === 1 ? "y" : "ies"}.
        </p>
      )}
      {entries.length > 0 && (
        <div className="sheet mt-4 overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-[13px]">
            <thead>
              <tr className="border-b border-paper-line text-ink-500">
                <th className="label px-4 py-3">#</th>
                <th className="label px-4 py-3">X</th>
                <th className="label px-4 py-3">Wallet</th>
                <th className="label px-4 py-3">Quote post</th>
                <th className="label px-4 py-3">Sent (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => (
                <tr key={e.address} className="border-b border-paper-line last:border-0">
                  <td className="num px-4 py-2.5 text-ink-400">{i + 1}</td>
                  <td className="px-4 py-2.5">
                    <a href={`https://x.com/${e.x}`} target="_blank" rel="noopener noreferrer" className="link">
                      @{e.x}
                    </a>
                  </td>
                  <td className="num px-4 py-2.5">
                    <a href={addressUrl(e.address)} target="_blank" rel="noopener noreferrer" className="link">
                      {e.address}
                    </a>
                  </td>
                  <td className="max-w-[280px] px-4 py-2.5">
                    {safeHref(e.url) ? (
                      <a href={safeHref(e.url)!} target="_blank" rel="noopener noreferrer" className="link break-all">
                        {e.url}
                      </a>
                    ) : (
                      // Not a safe http(s) URL: shown as sent, not as a link.
                      <span className="whitespace-pre-wrap break-all text-ink-700">{e.url}</span>
                    )}
                  </td>
                  <td className="num whitespace-nowrap px-4 py-2.5 text-ink-500">{fmtUtc(e.submittedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function downloadEntries(entries: ContestAdmin["entries"]) {
  // The text of each entry as sent (entryLink.ts).
  const blob = new Blob([contestCsv(entries)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `writ-contest-entries-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="bg-paper-sheet px-4 py-4">
      <dt className="label">{label}</dt>
      <dd className="num mt-2 text-[24px] leading-none text-ink">
        {value.toLocaleString("en-US")}
      </dd>
    </div>
  );
}

function download(rows: ExportRow[]) {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    "rank",
    "wallet",
    "x_handle",
    "x_post",
    "x_followers",
    "x_verified",
    "x_created_at",
    "referral_status",
    "points",
    "friends_qualified",
    "friends_joined",
    "referral_wp",
    "invited_by",
    "steps",
    "joined_at",
    "held",
  ];
  const lines = rows.map((r) =>
    [
      r.rank,
      r.address,
      r.x,
      r.xPost,
      r.xFollowers,
      r.xVerified === null ? "" : r.xVerified ? "yes" : "no",
      r.xCreatedAt,
      r.referralStatus,
      r.points,
      r.referrals,
      r.invited,
      r.referralWp,
      r.invitedBy,
      r.quests,
      r.joinedAt,
      r.hidden ? "yes" : "",
    ]
      .map(cell)
      .join(","),
  );
  const blob = new Blob([[header.join(","), ...lines].join("\n")], {
    type: "text/csv;charset=utf-8",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `writ-early-access-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
