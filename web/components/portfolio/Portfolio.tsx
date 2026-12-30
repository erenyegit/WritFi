"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { isAddress, isAddressEqual } from "viem";
import { useAccount } from "wagmi";

import { PositionState } from "@/lib/abi";
import { txUrl } from "@/lib/addresses";
import { fmtAge, fmtUsd, fmtUsdcExact, shortAddr } from "@/lib/format";
import { useMarket, useNow } from "@/lib/hooks";
import { missingText, PORTFOLIO_TEXT, portfolioView } from "@/lib/portfolioView";
import {
  canFilter,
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
  type PortfolioPlace,
} from "@/lib/positionView";
import { usePositionIds, usePositions } from "@/lib/usePositions";
import { requestWalletConnect, WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

import { EarnDialog, Note } from "../earn/EarnDialog";
import { Filters } from "./Filters";
import { History } from "./History";
import { LineArt, money, Stack } from "./parts";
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

  return (
    <div className="earn-wrap pf">
      {place.receipt === null && (
        <div className="pf-title">
          <div>
            <h1>Portfolio</h1>
            <p>{other ? `Earn positions of ${shortAddr(asked)}, read-only.` : "Your Earn positions and what came of them."}</p>
          </div>
          <div className="pf-tools">
            <button type="button" className="pf-link" onClick={() => setLooking(true)}>
              View another wallet
            </button>
            <Link href="/earn" className="pf-button pf-solid">
              New position
            </Link>
          </div>
        </div>
      )}
      {other && place.receipt === null && (
        <p className="pf-line">
          <button type="button" className="pf-link" onClick={() => go({ addr: null })}>
            ← Back to your own positions
          </button>
        </p>
      )}

      {shown ? (
        // Keyed by address: a failed read keeps the last good one on screen,
        // and that must never be another wallet's positions.
        <Book key={shown} addr={shown} now={now} spot={spot} noSpot={failed} own={!other} place={place} go={go} />
      ) : (
        <div className="earn-sheet pf-empty">
          <h2>Connect a wallet to see your positions</h2>
          <p>They are read straight from the contract. Nothing is stored anywhere else.</p>
          <button type="button" className="pf-button pf-solid" onClick={requestWalletConnect}>
            Connect wallet
          </button>
        </div>
      )}

      {place.receipt === null && <SettleQueue now={now} />}
      {looking && (
        <Lookup
          onClose={() => setLooking(false)}
          onView={(addr) => {
            setLooking(false);
            go({ addr });
          }}
        />
      )}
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
}: {
  addr: `0x${string}`;
  now: number;
  spot: Spot | null;
  noSpot: boolean;
  own: boolean;
  place: PortfolioPlace;
  go: (to: Partial<PortfolioPlace>, step?: boolean) => void;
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
  if (view.kind === "reading" || view.kind === "ids_failed" || view.kind === "details_failed") {
    return (
      <div className="earn-sheet pf-empty" role="status">
        <p>{PORTFOLIO_TEXT[view.kind]}</p>
      </div>
    );
  }

  if (place.receipt !== null) {
    const row = rows?.find((r) => r.id === place.receipt);
    const back = () => go({ receipt: null, history: row?.pos.state !== PositionState.Open });
    if (row?.pos.state === PositionState.Settled) return <SettledReceipt row={row} own={own} onBack={back} />;
    return (
      <div className="earn-sheet pf-empty">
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
    );
  }

  if (view.kind === "empty" || !rows) {
    return (
      <div className="earn-sheet pf-empty">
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
    );
  }

  const all = place.history ? history : open;
  const pick = inForce(all, picks[place.history ? "history" : "open"]);
  // The last price still orders the list; only a fresh one says how a position would end.
  const list = sortRows(narrow(all, pick.side, pick.day), pick.by, spot?.usd);
  const today = spot && !spot.old ? spot.usd : undefined;
  const most = place.history ? limit.history : limit.open;
  return (
    <>
      {(missing > 0 || view.stale) && (
        <p className="pf-line" role="status">
          {missing > 0 ? missingText(missing) : PORTFOLIO_TEXT.stale}
        </p>
      )}
      <div className="earn-sheet pf-summary">
        <Stack label="USDC locked">{money({ token: "USDC", amount: sum.usdc })}</Stack>
        <Stack label="BTC locked">{money({ token: "BTC", amount: sum.btc })}</Stack>
        <div className="pf-up">
          <LineArt />
          <Stack label="Premium on open positions">{fmtUsdcExact(sum.openPremium)} USDC</Stack>
        </div>
      </div>

      <div className="pf-tabs">
        {([false, true] as const).map((past) => (
          <button key={String(past)} type="button" aria-pressed={place.history === past} onClick={() => go({ history: past })}>
            {past ? `History (${history.length.toLocaleString("en-US")})` : `Open (${open.length.toLocaleString("en-US")})`}
          </button>
        ))}
        {place.history && <span className="pf-hint">Select a row to view the receipt</span>}
        {today !== undefined && (
          <span className={place.history ? "pf-spot pf-past" : "pf-spot"} data-testid="portfolio-spot">
            BTC<i> / USD</i> <b>{fmtUsd(today)}</b>
          </span>
        )}
      </div>
      {(spot?.old || noSpot) && (
        <p className="pf-line pf-old" role="status" data-testid="portfolio-spot-old">
          {spot ? (
            <>
              <b>BTC price is not updating.</b> Last price: {fmtUsd(spot.usd)}, {fmtAge(spot.seen, now)}.
            </>
          ) : (
            <b>BTC price is unavailable right now.</b>
          )}{" "}
          {!place.history && open.length > 0 && "Results at today's price will show again once it updates."}
        </p>
      )}
      {canFilter(all) && (
        <Filters
          key={String(place.history)}
          rows={all}
          pick={pick}
          past={place.history}
          onPick={(to) => {
            setPicks((p) => ({ ...p, [place.history ? "history" : "open"]: { ...pick, ...to } }));
            setLimit({ open: CARDS, history: ROWS });
          }}
        />
      )}

      {settled && (
        <p className="pf-line" role="status">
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

      {all.length > 0 && list.length === 0 ? (
        <div className="earn-sheet pf-empty">
          <h2>No positions match</h2>
          <button
            type="button"
            className="pf-button"
            onClick={() => setPicks((p) => ({ ...p, [place.history ? "history" : "open"]: EVERYTHING }))}
          >
            Show all
          </button>
        </div>
      ) : list.length === 0 ? (
        <div className="earn-sheet pf-empty">
          <h2>{place.history ? "Nothing has settled yet" : "No open positions"}</h2>
          <p>{place.history ? "Positions move here once their expiry has settled." : "Settled positions are in History."}</p>
          <button type="button" className="pf-button" onClick={() => go({ history: !place.history })}>
            {place.history ? "View open positions" : "View history"}
          </button>
        </div>
      ) : place.history ? (
        <History rows={list.slice(0, most)} onReceipt={(id) => go({ receipt: id }, true)} />
      ) : (
        <div className="pf-cards">
          {list.slice(0, most).map((r) => (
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
          ))}
        </div>
      )}

      <div className="pf-after">
        {list.length > most ? (
          <div className="pf-tools">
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
        ) : (
          <span>Premiums received on all positions: {fmtUsdcExact(sum.premium)} USDC</span>
        )}
        <span>Premium is paid at opening. It is not your total return.</span>
      </div>
    </>
  );
}
