"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { addressUrl, CORE_ADDRESS, txUrl } from "@/lib/addresses";
import { localDay, localTime, longDay, weekDay } from "@/lib/earnDates";
import { fmtPrice8, fmtTimeUtc } from "@/lib/format";
import {
  pastExpiries,
  recordOf,
  settledShare,
  settlementPath,
  settlementStage,
  stepsOf,
  took,
  type ExpiryRecord,
  type SettlementBook,
  type SettlementStage,
} from "@/lib/settlements";

import { Icon } from "../earn/icons";
import { MyReceipts } from "./MyReceipts";
import { StepChart } from "./StepChart";

const REFRESH_MS = 30_000;

const STAGE: Record<SettlementStage, string> = {
  waiting: "Awaiting price",
  settling: "Settling",
  completed: "Completed",
  incomplete: "Data incomplete",
  unread: "Not read yet",
  none: "No positions",
};

/** What there is to say while no settlement is under way. */
const SAY: Partial<Record<SettlementStage, string>> = {
  waiting: "The expiry price is pending. Settlement will start when the BTC price is fixed.",
  incomplete: "Some records are missing or inconsistent. Completion can’t be confirmed.",
  unread: "This expiry hasn’t been read from the chain yet. The position count is unknown.",
  none: "The scan covers this expiry. No positions were opened, so there was nothing to settle.",
};

const count = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US"));
const priceOf = (r: ExpiryRecord) => (r.price === null ? null : fmtPrice8(BigInt(r.price), 2));
const clockUtc = (ts: number) => `${new Date(ts * 1000).toISOString().slice(11, 19)} UTC`;
/** "08:22:55 UTC", with the day in front when it is not the expiry's own. */
const clock = (ts: number, expiry: number) => (longDay(ts) === longDay(expiry) ? clockUtc(ts) : `${weekDay(ts)}, ${clockUtc(ts)}`);

/** The settlement records, kept fresh. A failed read keeps the last good one on screen. */
function useSettlements() {
  const [book, setBook] = useState<SettlementBook | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/settlements", { cache: "no-store" });
        const body = (await res.json()) as SettlementBook;
        if (!res.ok || !Array.isArray(body.records)) throw new Error(`settlements ${res.status}`);
        if (alive) setBook(body);
        if (alive) setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    };
    void load();
    const timer = setInterval(() => document.hidden || void load(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  return { book, failed };
}

/** Every past weekly Earn expiry, the latest on top; or one of them (`expiry`) at its own address. No wallet needed. */
export function SettlementCenter({ expiry }: { expiry?: number }) {
  const { book, failed } = useSettlements();
  const past = book ? pastExpiries(book, Math.floor(Date.now() / 1000)) : [];
  const ahead = expiry !== undefined && expiry * 1000 > Date.now();
  const shown = !book || ahead ? null : expiry === undefined ? past[0] : recordOf(book, expiry);
  const others = past.filter((r) => (expiry === undefined ? r !== past[0] : r.expiry !== expiry));
  const title = (
    <div>
      <h1>Settlement Center</h1>
      {expiry === undefined ? (
        <p>Every weekly Earn expiry on GIWA Sepolia.</p>
      ) : (
        <Link href="/settlements" className="st-all">
          <Icon name="back" small />
          All settlements
        </Link>
      )}
    </div>
  );
  return (
    <>
      <section className="desk-sky">
        {book && shown ? (
          <Expiry record={shown} asOf={book.asOf} title={title} />
        ) : (
          <div className="earn-wrap st-hero">
            <div className="st-lead">{title}</div>
            {ahead ? (
              <Quiet title={`${longDay(expiry)} has not expired yet`}>
                Its settlement will show here once BTC&apos;s price is fixed at 08:00 UTC that day.
              </Quiet>
            ) : failed ? (
              <Quiet title="Records unavailable">The settlement records cannot be read right now. Positions are not affected.</Quiet>
            ) : (
              <Quiet>Loading settlements…</Quiet>
            )}
          </div>
        )}
      </section>
      <div className="earn-wrap st">
        {book && shown && <Tools record={shown} book={book} />}
        {book?.sample && (
          <p className="st-note">
            <Icon name="info" small />
            Sample data. The figures are made up to show the design, and every link opens the contract.
          </p>
        )}
        {book && failed && (
          <p className="st-note st-stale" role="status">
            <Icon name="info" small />
            The records could not be refreshed. Shown as of {longDay(book.asOf)}, {fmtTimeUtc(book.asOf)}.
          </p>
        )}
        {book && others.length > 0 && (
          <section aria-labelledby="past">
            <div className="desk-between st-past">
              <h2 id="past">{expiry === undefined ? "Past expiries" : "Other expiries"}</h2>
              {expiry === undefined ? (
                <span>Fridays · 08:00 UTC</span>
              ) : (
                <Link href="/settlements" className="pf-link">
                  Latest expiry <Icon name="arrow" small />
                </Link>
              )}
            </div>
            <History list={others} asOf={book.asOf} />
          </section>
        )}
      </div>
    </>
  );
}

const Quiet = ({ title, children }: { title?: string; children: ReactNode }) => (
  <div className="st-quiet">
    {title && <h2>{title}</h2>}
    <p>{children}</p>
  </div>
);

const Status = ({ stage }: { stage: SettlementStage }) => (
  <span className={`st-tag st-${stage}`}>
    <Icon name={stage === "completed" ? "done" : stage === "settling" || stage === "waiting" ? "clock" : "info"} small />
    {STAGE[stage]}
  </span>
);

const Figure = ({ label, small, children }: { label: string; small?: string; children: ReactNode }) => (
  <div>
    <dt>{label}</dt>
    <dd>
      {children}
      {small && <small>{small}</small>}
    </dd>
  </div>
);

/** One expiry: its price and times, and how its settlement went. */
function Expiry({ record: r, asOf, title }: { record: ExpiryRecord; asOf: number; title: ReactNode }) {
  const stage = settlementStage(r, asOf);
  const done = stage === "completed";
  const under = done || stage === "settling";
  const at = done ? r.lastSettledAt! : asOf;
  const steps = under ? stepsOf(r) : null;
  const share = under ? settledShare(r.settled!, r.total!) : "";
  // The visitor's own calendar may be on another day than the expiry's.
  const [startsOn, endsOn] = [localDay(r.expiry), localDay(at)];
  return (
    <div className="earn-wrap st-hero" data-testid="expiry" data-stage={stage}>
      <div className="st-lead">
        {title}
        <div className="st-stamp">
          <p className="desk-row">
            <Icon name="calendar" />
            {weekDay(r.expiry)}, {new Date(r.expiry * 1000).getUTCFullYear()}
          </p>
          {under ? (
            <Status stage={stage} />
          ) : (
            <small>
              Expiry {localTime(r.expiry)} local · {fmtTimeUtc(r.expiry)}
            </small>
          )}
        </div>
        {stage !== "unread" && stage !== "none" && (
          <div>
            <dl className="st-figures">
              <Figure label="BTC settlement price">{priceOf(r) ?? (stage === "waiting" ? "Pending" : "—")}</Figure>
              {under ? (
                <>
                  <Figure label="Expiry · local" small={fmtTimeUtc(r.expiry)}>
                    {localTime(r.expiry)}
                  </Figure>
                  <Figure label={`${done ? "Completed" : "Updated"} · local`} small={clock(at, r.expiry)}>
                    {localTime(at, true)}
                  </Figure>
                </>
              ) : (
                <Figure label="Completion">{stage === "waiting" ? "Not yet" : "Unconfirmed"}</Figure>
              )}
            </dl>
            {under && (startsOn !== weekDay(r.expiry) || endsOn !== startsOn) && (
              <p className="st-days">
                Local expiry {startsOn}
                {endsOn !== startsOn && ` · ${done ? "completed" : "updated"} ${endsOn}`}
              </p>
            )}
          </div>
        )}
      </div>
      {under ? (
        <div className="st-trace">
          <dl className="desk-between st-count">
            <div>
              <dt>Positions settled</dt>
              <dd>
                {count(r.settled)} <span>/ {count(r.total)}</span>
              </dd>
            </div>
            <div>
              <dt>{done ? "Time after expiry" : "Remaining"}</dt>
              <dd>{done ? took(at - r.expiry) : count(r.total! - r.settled!)}</dd>
            </div>
          </dl>
          {steps && <StepChart steps={steps} total={r.total!} expiry={r.expiry} until={done ? null : asOf} />}
          {(!done || !steps) && (
            <div className="st-progress">
              <div
                role="progressbar"
                aria-label="Positions settled"
                aria-valuenow={r.settled!}
                aria-valuemin={0}
                aria-valuemax={r.total!}
                aria-valuetext={share}
              >
                <span style={{ width: `${(100 * r.settled!) / r.total!}%` }} />
              </div>
              <b aria-hidden="true">{share}</b>
            </div>
          )}
        </div>
      ) : (
        <div className="st-quiet">
          <h2>{STAGE[stage]}</h2>
          <p>{SAY[stage]}</p>
          {(stage === "incomplete" || stage === "waiting") && (
            <p>
              Positions settled{" "}
              <strong>
                {count(r.settled)} / {count(r.total)}
              </strong>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Where to check it on the chain, the visitor's own part in it, and its address to share. */
function Tools({ record: r, book }: { record: ExpiryRecord; book: SettlementBook }) {
  // Made-up transactions are nowhere on the explorer; the contract is.
  const proof = (hash: string) => (book.sample ? addressUrl(CORE_ADDRESS) : txUrl(hash));
  return (
    <div className="desk-between st-tools">
      <nav aria-label="Verify on the chain">
        {r.firstTx && <Proof href={proof(r.firstTx)}>First settlement</Proof>}
        {r.lastTx && r.lastTx !== r.firstTx && <Proof href={proof(r.lastTx)}>Latest settlement</Proof>}
        <Proof href={addressUrl(CORE_ADDRESS)}>Contract</Proof>
      </nav>
      <div>
        {!book.sample && r.settled ? <MyReceipts key={r.expiry} expiry={r.expiry} /> : null}
        <CopyLink key={r.expiry} path={settlementPath(r.expiry)} />
      </div>
    </div>
  );
}

const Proof = ({ href, children }: { href: string; children: string }) => (
  <a className="pf-link" href={href} target="_blank" rel="noreferrer">
    <Icon name="box" />
    {children}
  </a>
);

function CopyLink({ path }: { path: string }) {
  const [state, setState] = useState<"copied" | "blocked" | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin + path);
      setState("copied");
      setTimeout(() => setState(null), 1600);
    } catch {
      setState("blocked"); // the link is put on screen to copy by hand
    }
  };
  return state === "blocked" ? (
    <span className="st-link">{window.location.origin + path}</span>
  ) : (
    <button type="button" className="pf-button" onClick={copy}>
      <Icon name={state === "copied" ? "tick" : "copy"} />
      {state === "copied" ? "Link copied" : "Copy link"}
    </button>
  );
}

/** The other expiries, each opening its own page. */
function History({ list, asOf }: { list: ExpiryRecord[]; asOf: number }) {
  return (
    <div className="st-list" data-testid="past-expiries">
      <div className="st-labels" aria-hidden="true">
        <span>Expiry</span>
        <span>BTC settlement price</span>
        <span>Positions settled</span>
        <span>Completed</span>
        <span>Status</span>
      </div>
      {list.map((r) => {
        const stage = settlementStage(r, asOf);
        return (
          <Link key={r.expiry} href={settlementPath(r.expiry)} className="st-row">
            <span className="st-day">
              {longDay(r.expiry)}
              <small>{fmtTimeUtc(r.expiry)}</small>
            </span>
            <span className="st-cell">
              <i>BTC price</i>
              {priceOf(r) ?? "—"}
            </span>
            <span className="st-cell">
              <i>Positions settled</i>
              <span>
                {count(r.settled)} {r.total || r.settled ? <em>/ {count(r.total)}</em> : null}
              </span>
            </span>
            <span className="st-cell">
              <i>Completed</i>
              {stage === "completed" ? (
                <span>
                  {clock(r.lastSettledAt!, r.expiry)} <small>{took(r.lastSettledAt! - r.expiry)} after expiry</small>
                </span>
              ) : (
                "—"
              )}
            </span>
            <Status stage={stage} />
            <Icon name="right" small />
          </Link>
        );
      })}
    </div>
  );
}
