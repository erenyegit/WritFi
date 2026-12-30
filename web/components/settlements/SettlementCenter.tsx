"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { addressUrl, CORE_ADDRESS, txUrl } from "@/lib/addresses";
import { localShort, longDay, weekDay } from "@/lib/earnDates";
import { fmtPrice8, fmtTimeUtc } from "@/lib/format";
import {
  pastExpiries,
  recordOf,
  settledShare,
  settlementPath,
  settlementStage,
  took,
  type ExpiryRecord,
  type SettlementBook,
  type SettlementStage,
} from "@/lib/settlements";

import { Icon } from "../earn/icons";
import { Stack } from "../portfolio/parts";

const REFRESH_MS = 30_000;

const STAGE: Record<SettlementStage, string> = {
  waiting: "Awaiting price",
  settling: "Settling",
  completed: "Completed",
  incomplete: "Data incomplete",
  unread: "Not read yet",
  none: "No positions",
};

const count = (n: number | null) => (n === null ? "—" : n.toLocaleString("en-US"));
const settledOf = (r: ExpiryRecord) => (r.total || r.settled ? `${count(r.settled)} / ${count(r.total)}` : count(r.total));
const priceOf = (r: ExpiryRecord) => (r.price === null ? null : fmtPrice8(BigInt(r.price), 2));
/** "08:22:55 UTC", with the day in front when it is not the expiry's own. */
function clock(ts: number, expiry: number) {
  const time = `${new Date(ts * 1000).toISOString().slice(11, 19)} UTC`;
  return longDay(ts) === longDay(expiry) ? time : `${weekDay(ts)}, ${time}`;
}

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
  return (
    <div className="earn-wrap pf st">
      {expiry === undefined ? (
        <div className="pf-title">
          <div>
            <h1>Settlement Center</h1>
            <p>Every weekly Earn expiry, from its BTC price to the last position settled on the chain.</p>
          </div>
        </div>
      ) : (
        <p className="pf-back">
          <Link href="/settlements" className="pf-link">
            ← All settlements
          </Link>
        </p>
      )}
      {book?.sample && <p className="pf-line pf-old">Sample data. The figures are made up to show the design, and every link opens the contract.</p>}
      {failed && (
        <p className="pf-line pf-old" role="status">
          {book
            ? `The records could not be refreshed. Shown as of ${longDay(book.asOf)}, ${fmtTimeUtc(book.asOf)}.`
            : "The settlement records cannot be read right now. Positions are not affected."}
        </p>
      )}
      {book ? (
        <Expiries book={book} list={pastExpiries(book, Math.floor(Date.now() / 1000))} only={expiry} />
      ) : (
        !failed && <p className="earn-sheet pf-empty">Loading settlements…</p>
      )}
    </div>
  );
}

function Expiries({ book, list, only }: { book: SettlementBook; list: ExpiryRecord[]; only?: number }) {
  if (only !== undefined && only * 1000 > Date.now()) {
    return (
      <div className="earn-sheet pf-empty">
        <h2>{longDay(only)} has not expired yet</h2>
        <p>Its settlement will show here once BTC&apos;s price is fixed at 08:00 UTC that day.</p>
      </div>
    );
  }
  const past = only === undefined ? list.slice(1) : [];
  return (
    <>
      <Expiry record={only === undefined ? list[0] : recordOf(book, only)} book={book} alone={only !== undefined} />
      {past.length > 0 && (
        <section aria-labelledby="past">
          <h2 id="past" className="st-past">
            Past expiries
          </h2>
          <History list={past} asOf={book.asOf} />
        </section>
      )}
    </>
  );
}

/** When the last position settled, and how long after the expiry that was. */
const Done = ({ r }: { r: ExpiryRecord }) => (
  <>
    {clock(r.lastSettledAt!, r.expiry)} <small className="st-took">{took(r.lastSettledAt! - r.expiry)} after expiry</small>
  </>
);

const Status = ({ stage }: { stage: SettlementStage }) => <span className={`pf-badge st-${stage}`}>{STAGE[stage]}</span>;

function Expiry({ record: r, book, alone }: { record: ExpiryRecord; book: SettlementBook; alone: boolean }) {
  const stage = settlementStage(r, book.asOf);
  const share = stage === "waiting" || stage === "settling" || stage === "completed" ? settledShare(r.settled!, r.total!) : null;
  const Title = alone ? "h1" : "h2";
  const left = (r.total ?? 0) - (r.settled ?? 0);
  // Made-up transactions are nowhere on the explorer; the contract is.
  const proof = (hash: string) => (book.sample ? addressUrl(CORE_ADDRESS) : txUrl(hash));
  return (
    <article className="earn-sheet st-card" data-testid="expiry" data-stage={stage}>
      <header className="st-head">
        <div>
          <Title>{`${new Date(r.expiry * 1000).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })}, ${longDay(r.expiry)}`}</Title>
          <small>
            Earn · {fmtTimeUtc(r.expiry)} · {localShort(r.expiry)}
          </small>
        </div>
        <Status stage={stage} />
      </header>
      {stage !== "unread" && stage !== "none" && (
        <div className="st-stats">
          <Stack label="BTC settlement price">{priceOf(r) ?? (stage === "waiting" ? "Pending" : "—")}</Stack>
          <Stack label="Positions settled">{settledOf(r)}</Stack>
          <Stack label="Completed">
            {stage === "completed" ? <Done r={r} /> : stage === "incomplete" ? "Not confirmed" : "Not yet"}
          </Stack>
        </div>
      )}
      {share && (
        <div className="st-progress">
          <div
            className="st-bar"
            role="progressbar"
            aria-label="Positions settled"
            aria-valuenow={r.settled!}
            aria-valuemin={0}
            aria-valuemax={r.total!}
            aria-valuetext={share}
          >
            <span style={{ width: `${(100 * r.settled!) / r.total!}%` }} />
          </div>
          {stage === "settling" && <b aria-hidden="true">{share}</b>}
        </div>
      )}
      <p className="st-say">
        {stage === "waiting" && "Waiting for BTC's price at 08:00 UTC. No position has been settled yet."}
        {stage === "settling" &&
          `The price is fixed. ${count(left)} position${left === 1 ? " is" : "s are"} still to be settled.`}
        {stage === "completed" && "Every position for this expiry has been settled on the chain."}
        {stage === "incomplete" &&
          "Some of this expiry's records are missing or do not match each other. It will not show as completed until they are all in and add up."}
        {stage === "unread" &&
          "This expiry's records have not been read from the chain yet, so it is not known how many positions it had."}
        {stage === "none" && "No position was opened for this expiry, so there was nothing to settle."}
        {stage !== "completed" && stage !== "none" && ` As of ${clock(book.asOf, r.expiry)}.`}
      </p>
      <footer className="st-foot">
        <nav aria-label="Verify on the chain">
          <span>Verify on the chain</span>
          {r.firstTx && <Proof href={proof(r.firstTx)}>First settlement</Proof>}
          {r.lastTx && r.lastTx !== r.firstTx && <Proof href={proof(r.lastTx)}>Latest settlement</Proof>}
          <Proof href={addressUrl(CORE_ADDRESS)}>Contract</Proof>
        </nav>
        <CopyLink path={settlementPath(r.expiry)} />
      </footer>
    </article>
  );
}

const Proof = ({ href, children }: { href: string; children: string }) => (
  <a className="pf-link" href={href} target="_blank" rel="noreferrer">
    {children} ↗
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
      {state === "copied" ? "Link copied" : "Copy link"}
    </button>
  );
}

/** Earlier expiries, each opening its own page. */
function History({ list, asOf }: { list: ExpiryRecord[]; asOf: number }) {
  return (
    <div className="earn-sheet pf-list st-list" data-testid="past-expiries">
      <div className="pf-lhead" aria-hidden="true">
        <span>Expiry</span>
        <span>BTC settlement price</span>
        <span>Positions settled</span>
        <span>Completed</span>
        <span>Status</span>
        <span />
      </div>
      {list.map((r) => {
        const stage = settlementStage(r, asOf);
        return (
          <Link key={r.expiry} href={settlementPath(r.expiry)} className="pf-lrow">
            <span className="st-day">
              <b>{longDay(r.expiry)}</b>
              <small>{fmtTimeUtc(r.expiry)}</small>
            </span>
            <span>
              <i>BTC settlement price</i>
              {priceOf(r) ?? "—"}
            </span>
            <span>
              <i>Positions settled</i>
              {settledOf(r)}
            </span>
            <span>
              <i>Completed</i>
              <span>{stage === "completed" ? <Done r={r} /> : "—"}</span>
            </span>
            <Status stage={stage} />
            <Icon name="chevron" small />
          </Link>
        );
      })}
    </div>
  );
}
