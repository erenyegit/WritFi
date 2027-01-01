"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { isAddress, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { PositionState } from "@/lib/abi";
import { txUrl } from "@/lib/addresses";
import { useWeekVisit } from "@/lib/early/weekVisit";
import { shortDay } from "@/lib/earnDates";
import { DAY } from "@/lib/expiry";
import { fmtAge, fmtBtc8, fmtUsd, fmtUsdcExact, shortAddr } from "@/lib/format";
import { useMarket, useNow } from "@/lib/hooks";
import { missingText, PORTFOLIO_TEXT, portfolioView } from "@/lib/portfolioView";
import {
  canFilter,
  daysOf,
  EVERYTHING,
  historyOrder,
  inForce,
  narrow,
  openOrder,
  placeHref,
  priceIsOld,
  readPlace,
  sortRows,
  totals,
  type Choice,
  type PortfolioPlace,
} from "@/lib/positionView";
import { usePositionIds, usePositions, type Row } from "@/lib/usePositions";
import { requestWalletConnect, WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

import { EarnDialog, Note } from "../earn/EarnDialog";
import { BtcCoin, Icon } from "../earn/icons";
import { Filters } from "./Filters";
import { History } from "./History";
import { PositionCard } from "./PositionCard";
import { SettledReceipt } from "./SettledReceipt";
import { SettleQueue } from "./SettleQueue";

/** Cards and history rows shown at first, and added by each "Show more": a wallet can have hundreds. */
const CARDS = 10;
const ROWS = 25;

/** BTC's price, when this page first saw it, and whether that is too long ago to call it today's. */
interface Spot {
  usd: number;
  seen: number;
  old: boolean;
}

/** `spot` is null until there is a price; `failed` says the first one could not be read. */
function useSpot(now: number): { spot: Spot | null; failed: boolean } {
  const { market, error } = useMarket(30_000);
  // Timed by this device's own clock, so one that is set wrong does not make a fresh price look old.
  const [last, setLast] = useState<{ usd: number; at: number; seen: number } | null>(null);
  if (market && market.spot.at !== last?.at) {
    setLast({ usd: market.spot.usd, at: market.spot.at, seen: Math.floor(Date.now() / 1000) });
  }
  return {
    spot: last && { usd: last.usd, seen: last.seen, old: priceIsOld(last.seen, now) },
    failed: !last && error !== null,
  };
}

export function Portfolio() {
  const { address } = useAccount();
  const place = readPlace(useSearchParams());
  const now = useNow(1000);
  const { spot, failed } = useSpot(now);
  const [looking, setLooking] = useState(false);

  const asked = place.addr && isAddress(place.addr) ? place.addr : null;
  // By value, not by spelling: a link can carry the address in lower case.
  const other = !!asked && !(address && isAddressEqual(asked, address));
  const shown = other ? asked : (address ?? null);

  /** A receipt is a step the browser's back button undoes; a tab or another wallet is not. */
  const go = (to: Partial<PortfolioPlace>, step = false) => {
    const href = placeHref({ ...place, ...to });
    if (step) window.history.pushState(null, "", href);
    else window.history.replaceState(null, "", href);
    window.dispatchEvent(new Event(WALLET_PAGE_CHANGED));
  };

  const hero = { other: other ? asked : null, onMine: () => go({ addr: null }) };
  // Under Connect wallet while there is no wallet to show, after the positions once there is.
  const lookup = (
    <button type="button" className="pf-link" onClick={() => setLooking(true)}>
      View another wallet <Icon name="arrow" small />
    </button>
  );
  return (
    <>
      {shown ? (
        // Keyed by address: a failed read keeps the last good one on screen,
        // and that must never be another wallet's positions.
        <Book key={shown} addr={shown} now={now} spot={spot} noSpot={failed} own={!other} place={place} go={go} hero={hero} />
      ) : (
        <>
          <Hero {...hero} />
          <div className="earn-wrap pf-empty">
            <h2>Connect a wallet to see your positions</h2>
            <p>Your positions are read directly from the contract.</p>
            <button type="button" className="pf-button pf-solid" onClick={requestWalletConnect}>
              Connect wallet
            </button>
            <div>{lookup}</div>
          </div>
        </>
      )}

      {place.receipt === null && (
        <div className="earn-wrap">
          <SettleQueue now={now} />
          {shown && <p className="pf-lookup">{lookup}</p>}
        </div>
      )}
      {looking && (
        <Lookup
          onClose={() => setLooking(false)}
          onView={(addr) => {
            setLooking(false);
            go({ addr });
          }}
        />
      )}
    </>
  );
}

interface HeroProps {
  /** The wallet looked up, when it is not the visitor's own. */
  other: `0x${string}` | null;
  onMine: () => void;
}

/** The page's head: whose positions these are, what they lock and what they paid. */
function Hero({ other, onMine, sum, chart }: HeroProps & { sum?: ReturnType<typeof totals>; chart?: ReactNode }) {
  return (
    <section className="desk-sky">
      <div className="earn-wrap pf-hero">
        <div className="pf-lead">
          <div className="pf-title">
            <h1>Portfolio</h1>
            {other ? (
              <button type="button" className="pf-mine" onClick={onMine}>
                <Icon name="back" />
                My positions
              </button>
            ) : (
              <Link href="/earn" className="pf-new">
                <Icon name="plus" />
                New position
              </Link>
            )}
          </div>
          {other && <p className="pf-whose">{shortAddr(other)} · Read-only</p>}
          <dl className="pf-sums">
            <div>
              <dt>USDC locked</dt>
              <dd>
                {sum ? fmtUsdcExact(sum.usdc) : "—"} <span>USDC</span>
              </dd>
            </div>
            <div>
              <dt>BTC locked</dt>
              <dd>
                {sum ? fmtBtc8(sum.btc) : "—"} <span>BTC</span>
              </dd>
            </div>
            <div>
              <dt>Premiums on open positions</dt>
              <dd>
                {sum ? `${sum.openPremium > 0n ? "+" : ""}${fmtUsdcExact(sum.openPremium)}` : "—"} <span>USDC</span>
              </dd>
            </div>
          </dl>
        </div>
        {chart}
      </div>
    </section>
  );
}

/** More expiry days than this do not fit as columns; the list's own filter still has them all. */
const MOST_BARS = 6;

/** How many open positions end on each day. Selecting one filters the list, selecting it again undoes that. */
function ByExpiry({ rows, day, onDay }: { rows: Row[]; day: number | null; onDay: (day: number | null) => void }) {
  const days = daysOf(rows);
  if (!canFilter(rows) || days.length < 2 || days.length > MOST_BARS) return null;
  const counts = days.map((d) => narrow(rows, "all", d).length);
  const most = Math.max(...counts);
  return (
    <div className="pf-map" role="group" aria-label="Open positions by expiry">
      <div className="desk-between">
        <span>Open by expiry</span>
        <small>Select to filter</small>
      </div>
      <div className="pf-bars">
        {days.map((d, i) => (
          <button
            key={d}
            type="button"
            aria-pressed={day === d}
            aria-label={`${shortDay(d)}: ${counts[i]} open position${counts[i] === 1 ? "" : "s"}`}
            onClick={() => onDay(day === d ? null : d)}
          >
            <span className="pf-bar">
              <i style={{ height: `${(100 * counts[i]) / most}%` }}>
                <b>{counts[i].toLocaleString("en-US")}</b>
              </i>
            </span>
            <span>{shortDay(d)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Lookup({ onClose, onView }: { onClose: () => void; onView: (addr: string) => void }) {
  const [text, setText] = useState("");
  const addr = text.trim();
  const ok = isAddress(addr);
  return (
    <EarnDialog title="View another wallet" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onView(addr);
        }}
      >
        <label className="pf-field">
          <span>Wallet address</span>
          <input
            type="text"
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {addr.length >= 42 && !ok && (
          <p className="earn-neg" role="alert">
            That is not a wallet address.
          </p>
        )}
        <Note>Positions are public on the chain. You can only look at them here.</Note>
        <button type="submit" className="earn-primary" disabled={!ok}>
          View positions
        </button>
      </form>
    </EarnDialog>
  );
}

function Book({
  addr,
  now,
  spot,
  noSpot,
  own,
  place,
  go,
  hero,
}: {
  addr: `0x${string}`;
  now: number;
  spot: Spot | null;
  noSpot: boolean;
  own: boolean;
  place: PortfolioPlace;
  go: (to: Partial<PortfolioPlace>, step?: boolean) => void;
  hero: HeroProps;
}) {
  const { ids, failed: idsFailed } = usePositionIds(addr);
  const { rows, missing, failed: rowsFailed, reload } = usePositions(ids);
  const [limit, setLimit] = useState({ open: CARDS, history: ROWS });
  const [picks, setPicks] = useState({ open: EVERYTHING, history: EVERYTHING });
  const [settled, setSettled] = useState<{ id: bigint; hash: string } | null>(null);
  const open = useMemo(() => openOrder(rows ?? []), [rows]);
  const history = useMemo(() => historyOrder(rows ?? []), [rows]);
  const sum = useMemo(() => totals(rows ?? []), [rows]);
  useEffect(() => {
    if (place.receipt !== null) window.scrollTo(0, 0);
  }, [place.receipt]);

  const view = portfolioView({ ids, idsFailed, rows, rowsFailed });
  // The weekly path's visit: this wallet's own positions, on screen.
  useWeekVisit(addr, own && view.kind === "list", Math.floor(now / DAY));
  if (view.kind === "reading" || view.kind === "ids_failed" || view.kind === "details_failed") {
    return (
      <>
        <Hero {...hero} />
        <div className="earn-wrap pf-empty" role="status">
          <p>{PORTFOLIO_TEXT[view.kind]}</p>
        </div>
      </>
    );
  }

  if (place.receipt !== null) {
    const row = rows?.find((r) => r.id === place.receipt);
    const back = () => go({ receipt: null, history: row?.pos.state !== PositionState.Open });
    if (row?.pos.state === PositionState.Settled) return <SettledReceipt row={row} own={own} onBack={back} />;
    return (
      <>
        <Hero {...hero} sum={sum} />
        <div className="earn-wrap pf-empty">
          <h2>{row ? "This position has not settled yet" : `Position #${place.receipt} is not here`}</h2>
          <p>
            {row
              ? "Its receipt is ready once it settles."
              : missing > 0
                ? missingText(missing)
                : `It does not belong to ${own ? "the connected wallet" : shortAddr(addr)}.`}
          </p>
          <button type="button" className="pf-button" onClick={back}>
            Back to Portfolio
          </button>
        </div>
      </>
    );
  }

  if (view.kind === "empty" || !rows) {
    return (
      <>
        <Hero {...hero} sum={sum} />
        <div className="earn-wrap pf-empty">
          <h2>No positions yet</h2>
          <p>
            {own
              ? "Choose a price and a date in Earn. The premium reaches your wallet when you sign."
              : "This wallet has not opened a position here."}
          </p>
          {own && (
            <Link href="/earn" className="pf-button pf-solid">
              Open Earn
            </Link>
          )}
        </div>
      </>
    );
  }

  const key = place.history ? "history" : "open";
  const all = place.history ? history : open;
  const pick = inForce(all, picks[key]);
  // The last price still orders the list; only a fresh one says how a position would end.
  const list = sortRows(narrow(all, pick.side, pick.day), pick.by, spot?.usd);
  const today = spot && !spot.old ? spot.usd : undefined;
  const most = place.history ? limit.history : limit.open;
  const paused = open.length > 0 && !place.history ? " Current outcomes are paused." : "";
  const choose = (which: "open" | "history", to: Partial<Choice>) => {
    setPicks((p) => ({ ...p, [which]: { ...inForce(which === "open" ? open : history, p[which]), ...to } }));
    setLimit({ open: CARDS, history: ROWS });
  };
  return (
    <>
      <Hero
        {...hero}
        sum={sum}
        chart={
          <ByExpiry
            rows={open}
            day={place.history ? null : pick.day}
            onDay={(day) => {
              choose("open", { day });
              if (place.history) go({ history: false });
            }}
          />
        }
      />
      <div className="earn-wrap pf">
        <div className="pf-tabs">
          {([false, true] as const).map((past) => (
            <button key={String(past)} type="button" aria-pressed={place.history === past} onClick={() => go({ history: past })}>
              {past ? "History" : "Open"} <span>{(past ? history : open).length.toLocaleString("en-US")}</span>
            </button>
          ))}
          {spot && (
            <p className="desk-spot" data-testid={spot.old ? undefined : "portfolio-spot"}>
              <BtcCoin />
              <span>{spot.old ? "Last BTC" : "BTC/USD"}</span>
              <strong>{fmtUsd(spot.usd)}</strong>
            </p>
          )}
        </div>
        {(missing > 0 || view.stale) && (
          <p className="pf-line" role="status">
            {missing > 0 ? missingText(missing) : PORTFOLIO_TEXT.stale}
          </p>
        )}
        {(spot?.old || noSpot) && (
          <p className="pf-line pf-old" role="status" data-testid="portfolio-spot-old">
            {spot ? `Price delayed · Last updated ${fmtAge(spot.seen, now)}.` : "The BTC price is unavailable right now."}
            {paused}
          </p>
        )}
        {settled && (
          <p className="pf-line pf-good" role="status">
            Position #{String(settled.id)} settled.{" "}
            <button type="button" className="pf-link" onClick={() => go({ receipt: settled.id }, true)}>
              View the receipt
            </button>{" "}
            ·{" "}
            <a className="pf-link" href={txUrl(settled.hash)} target="_blank" rel="noreferrer">
              Transaction ↗
            </a>
          </p>
        )}
        {canFilter(all) ? (
          <Filters key={key} rows={all} pick={pick} past={place.history} onPick={(to) => choose(key, to)} />
        ) : (
          <div className="pf-gap" />
        )}

        {all.length > 0 && list.length === 0 ? (
          <div className="pf-empty">
            <h2>No matches</h2>
            <button type="button" className="pf-link" onClick={() => choose(key, EVERYTHING)}>
              Clear filters <Icon name="arrow" small />
            </button>
          </div>
        ) : list.length === 0 ? (
          <div className="pf-empty">
            <h2>{place.history ? "No settled positions" : "No open positions"}</h2>
            <p>{place.history ? "Receipts appear here after settlement." : "Settled positions are in History."}</p>
            <button type="button" className="pf-link" onClick={() => go({ history: !place.history })}>
              {place.history ? "View open positions" : "View history"} <Icon name="arrow" small />
            </button>
          </div>
        ) : place.history ? (
          <History rows={list.slice(0, most)} onReceipt={(id) => go({ receipt: id }, true)} />
        ) : (
          list.slice(0, most).map((r) => (
            <PositionCard
              key={String(r.id)}
              row={r}
              now={now}
              spot={today}
              own={own}
              onSettled={(id, hash) => {
                setSettled({ id, hash });
                reload();
              }}
            />
          ))
        )}

        {list.length > most && (
          <div className="pf-more">
            <button
              type="button"
              className="pf-button"
              onClick={() => setLimit((l) => (place.history ? { ...l, history: l.history + ROWS } : { ...l, open: l.open + CARDS }))}
            >
              Show more
            </button>
            <span>
              {most} of {list.length.toLocaleString("en-US")}
            </span>
          </div>
        )}
        <p className="pf-after">
          Premiums received on all positions: {fmtUsdcExact(sum.premium)} USDC. Premium is paid at opening. It is not your
          total return.
        </p>
      </div>
    </>
  );
}
