"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";

import { getBetaStatus, type BetaStatus, type Market } from "@/lib/api";
import { useInviteRef } from "@/lib/early/client";
import { openingScenario, scenarioRange } from "@/lib/earnScenario";
import { fmtBtc, fmtUsd } from "@/lib/format";
import { useMarket, useNow } from "@/lib/hooks";
import { marketFull, marketFullText } from "@/lib/marketFull";
import { askedStrike } from "@/lib/positionView";
import { useAmount } from "@/lib/useAmount";
import { useTicket, type Side } from "@/lib/useTicket";
import { WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

import { Board } from "./earn/Board";
import { BtcCoin, Icon, PlotMark } from "./earn/icons";
import { InfoDialog, type InfoTopic } from "./earn/InfoDialog";
import { Receipt } from "./earn/Receipt";
import { Simulator } from "./earn/Simulator";
import { TestPosition } from "./TestPosition";

/** Spot this far from where the simulator's scale was set moves the scale with it. */
const RESCALE = 0.1;

export function EarnExperience() {
  useInviteRef();
  const { market, error } = useMarket();
  if (market) return <EarnDesk market={market} error={error} />;
  return (
    <div className="earn-wrap earn-main">
      <Intro spot={null} />
      <div className="earn-layout">
        <div className="earn-market">
          <Sides side="put" />
          <section className="earn-sheet earn-grid-sheet earn-empty" role="status">
            {error ? `Market unavailable (${error}). Retrying automatically.` : "Loading prices and premiums…"}
          </section>
        </div>
        <aside className="earn-sheet earn-empty" aria-label="Your position">
          Your position will appear here.
        </aside>
      </div>
    </div>
  );
}

/** The question in the address bar, as a shared link carries it. */
function asked() {
  const q = new URLSearchParams(window.location.search);
  const expiry = Number(q.get("expiry"));
  const qty = q.get("qty");
  /** From a receipt's "Reuse amount & target". */
  const reuse = q.get("reuse") === "1";
  return {
    side: (q.get("side") === "call" ? "call" : "put") as Side,
    expiry: Number.isInteger(expiry) && expiry > 0 ? expiry : null,
    strike: askedStrike(q.get("strike"), reuse),
    reuse,
    qty: qty && /^\d*\.?\d*$/.test(qty) && qty.length <= 20 ? qty : "0.01",
  };
}

/** Rendered once there is a market, so only ever in the browser. */
function EarnDesk({ market, error }: { market: Market; error: string | null }) {
  const now = useNow();
  const { address } = useAccount();
  const [link] = useState(asked);

  // ---------------------------------------------------------------- the question
  const [side, setSide] = useState<Side>(link.side);
  const [wantedExpiry, setWantedExpiry] = useState(link.expiry);
  const [wantedStrike, setWantedStrike] = useState<Record<Side, number | null>>({
    put: link.side === "put" ? link.strike : null,
    call: link.side === "call" ? link.strike : null,
  });
  const [gone, setGone] = useState(false);
  const [reused, setReused] = useState(link.reuse);
  const { strikes } = market[side];
  const listedExpiry = wantedExpiry !== null && market.expiries.includes(wantedExpiry);
  const listedStrike = wantedStrike[side] !== null && strikes.includes(wantedStrike[side]);
  const expiry = listedExpiry ? wantedExpiry : (market.expiries[0] ?? null);
  /** A reused target that is not listed any more: no other one is taken for it, the visitor chooses. */
  const missed = reused && side === link.side && !listedStrike ? wantedStrike[side] : null;
  const strike = listedStrike ? wantedStrike[side] : missed !== null ? null : (strikes[Math.min(1, strikes.length - 1)] ?? null);
  const listed = expiry !== null && strike !== null;
  useEffect(() => {
    if (!listed || (listedExpiry && listedStrike)) return;
    if ((!listedExpiry && wantedExpiry !== null) || (!listedStrike && wantedStrike[side] !== null)) setGone(true);
    setWantedExpiry(expiry);
    setWantedStrike((all) => ({ ...all, [side]: strike }));
  }, [listed, listedExpiry, listedStrike, wantedExpiry, wantedStrike, expiry, strike, side]);

  const amount = useAmount(side, listed ? strike : null, link.qty);
  const { size } = amount;

  useEffect(() => {
    if (!listed) return;
    const q = new URLSearchParams(window.location.search);
    q.delete("reuse");
    q.set("side", side);
    q.set("expiry", String(expiry));
    q.set("strike", String(strike));
    if (size) q.set("qty", size);
    else q.delete("qty");
    window.history.replaceState(null, "", `${window.location.pathname}?${q}${window.location.hash}`);
    window.dispatchEvent(new Event(WALLET_PAGE_CHANGED));
  }, [listed, side, expiry, strike, size]);

  const choose = (e: number, k: number | null) => {
    setWantedExpiry(e);
    if (k === null) return;
    setReused(false);
    setWantedStrike((all) => ({ ...all, [side]: k }));
    setGone(false);
  };
  const pickSide = (to: Side) => {
    if (to === side) return;
    amount.carryTo(to);
    setSide(to);
    setGone(false);
  };

  // ---------------------------------------------------------------- what the site says about itself
  const [beta, setBeta] = useState<BetaStatus | null>(null);
  useEffect(() => {
    let alive = true;
    getBetaStatus()
      .then((b) => alive && setBeta(b))
      .catch(() => alive && setBeta(null));
    return () => {
      alive = false;
    };
  }, [address]);
  const betaCap = beta?.state === "eligible" && beta.wallet === address?.toLowerCase() ? beta.limits?.maxQtyBtc : undefined;

  const ticket = useTicket({ market, side, expiry: expiry ?? 0, strike: strike ?? 0, now, size, maxSize: betaCap });
  const other: Side = side === "put" ? "call" : "put";
  const otherHasRoom =
    !!market[other].strikes.length &&
    !!market.maker?.active &&
    (other === "put" ? market.maker.putCapacityBtc > 0.001 : market.maker.callCapacityUsdc > 100) &&
    (!market.limits || market.limits.maxTotalNotionalUsdc - market.limits.openNotionalUsdc > 100);

  // ---------------------------------------------------------------- the simulator
  /** The spot its scale and examples are set from: it stays put while BTC ticks. */
  const [anchor, setAnchor] = useState(market.spot.usd);
  if (Math.abs(market.spot.usd / anchor - 1) > RESCALE) setAnchor(market.spot.usd);
  const range = scenarioRange(anchor, [...market.put.strikes, ...market.call.strikes]);
  const [scenario, setScenario] = useState<Record<Side, number | null>>({ put: null, call: null });
  const price = Math.min(range.high, Math.max(range.low, scenario[side] ?? openingScenario(side === "put", anchor)));
  const priceField = useRef<HTMLInputElement>(null);
  const showExample = (p: number) => {
    setScenario((all) => ({ ...all, [side]: p }));
    // Once the new price is drawn, so the field opens on it.
    requestAnimationFrame(() => {
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      priceField.current?.closest("section")?.scrollIntoView({ block: "center", behavior: still ? "instant" : "smooth" });
      priceField.current?.focus({ preventScroll: true });
    });
  };

  const [topic, setTopic] = useState<InfoTopic | null>(null);

  const alerts = [
    marketFull(market.limits) && (
      <span data-testid="earn-full-notice">
        {marketFullText(now)} <Link href="/positions">See your positions</Link>
      </span>
    ),
    missed !== null &&
      `Your earlier target, ${fmtUsd(missed, Number.isInteger(missed) ? 0 : 2)}, is no longer listed. Choose a new target below; your amount, ${amount.text} BTC, is kept.`,
    gone && "That price or date is no longer listed. We selected an available alternative; your amount is unchanged.",
    beta?.state === "closed" && (
      <>
        New beta positions are closed for now. Open positions still settle in <Link href="/positions">Portfolio</Link>.
      </>
    ),
    beta?.state === "eligible" &&
      beta.limits &&
      `Beta allowance: up to ${fmtBtc(beta.limits.maxQtyBtc)} BTC per position, ${beta.limits.maxOpen} open at a time. Your entered amount is preserved.`,
    beta?.service.pyth === "down" && "Pyth is unavailable; settlement will wait for verifiable prices.",
    beta?.service.settlement === "late" && "Settlement is delayed; check Portfolio for your position.",
  ].filter(Boolean);

  return (
    <>
      {alerts.length > 0 && (
        <div className="earn-wrap earn-alerts" role="status">
          {alerts.map((a, i) => (
            <p key={i}>{a}</p>
          ))}
        </div>
      )}
      <div className="earn-wrap earn-main">
        <Intro spot={market.spot.usd} onSpot={() => setTopic("spot")} />
        <div className="earn-layout">
          <div className="earn-market">
            <Sides side={side} onPick={pickSide} />
            {expiry !== null && strikes.length > 0 ? (
              <Board
                market={market}
                side={side}
                now={now}
                expiry={expiry}
                strike={strike}
                sizeAt={amount.sizeAt}
                onSelect={choose}
                onInfo={setTopic}
              />
            ) : (
              <section className="earn-sheet earn-grid-sheet earn-empty">No prices are listed for this side right now.</section>
            )}
            {listed && (
              <Simulator
                terms={ticket.terms}
                firm={ticket.firm}
                isPut={side === "put"}
                strike={strike}
                spot={market.spot.usd}
                price={price}
                range={range}
                onPrice={(p) => setScenario((all) => ({ ...all, [side]: p }))}
                inputRef={priceField}
              />
            )}
          </div>
          {missed !== null ? (
            <aside className="earn-sheet earn-empty" aria-label="Your position" data-testid="earn-choose">
              Choose a target price to see your premium.
            </aside>
          ) : (
            <Receipt
              ticket={ticket}
              amount={amount}
              spot={anchor}
              marketError={error}
              onInfo={setTopic}
              onExample={showExample}
              onOtherSide={otherHasRoom ? () => pickSide(other) : undefined}
            />
          )}
        </div>
      </div>
      <TestPosition market={market} now={now} />
      {topic && <InfoDialog topic={topic} onTopic={setTopic} market={market} ticket={ticket} spot={anchor} />}
    </>
  );
}

function Intro({ spot, onSpot }: { spot: number | null; onSpot?: () => void }) {
  return (
    <div className="earn-intro">
      <div>
        <h1>Earn on Bitcoin</h1>
        <p>Choose a price you’d buy or sell at. Receive a premium upfront.</p>
      </div>
      <button type="button" className="earn-spot" onClick={onSpot} disabled={!onSpot}>
        <BtcCoin />
        <span>
          <small>BTC / USD</small>
          <b>{spot === null ? "—" : fmtUsd(spot)}</b>
        </span>
        <Icon name="info" small />
      </button>
    </div>
  );
}

function Sides({ side, onPick }: { side: Side; onPick?: (side: Side) => void }) {
  return (
    <div className="earn-sides" role="group" aria-label="Choose your commitment">
      {(["put", "call"] as const).map((s) => (
        <button key={s} type="button" className="earn-side" aria-pressed={s === side} onClick={() => onPick?.(s)}>
          <PlotMark isPut={s === "put"} />
          <span>
            <b>{s === "put" ? "Buy BTC lower" : "Sell BTC higher"}</b>
            <small>{s === "put" ? "Lock USDC" : "Lock BTC"}</small>
          </span>
          <i className="earn-check">
            <Icon name="tick" />
          </i>
        </button>
      ))}
    </div>
  );
}
