"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";

import { amountNote } from "@/lib/amountNote";
import { getBetaStatus, type BetaStatus, type Market } from "@/lib/api";
import { countOnce } from "@/lib/countOnce";
import { useInviteRef } from "@/lib/early/client";
import { shortDay } from "@/lib/earnDates";
import { openingScenario, scenarioRange, type Terms } from "@/lib/earnScenario";
import { fmtBtc, fmtBtc8, fmtPremium, fmtUsd, fmtUsd0, fmtUsdcExact } from "@/lib/format";
import { useMarket, useNow } from "@/lib/hooks";
import { marketFull, marketFullText } from "@/lib/marketFull";
import { askedStrike } from "@/lib/positionView";
import { useAmount } from "@/lib/useAmount";
import { useTicket, type EarnTicket, type Side } from "@/lib/useTicket";
import { WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

import { Board } from "./earn/Board";
import { Icon, PlotMark } from "./earn/icons";
import { InfoDialog, type InfoTopic } from "./earn/InfoDialog";
import { Receipt } from "./earn/Receipt";
import { SimulationDialog, type Simulation } from "./earn/SimulationDialog";
import { Simulator } from "./earn/Simulator";
import { coinsOf } from "./earn/words";
import { TestPosition } from "./TestPosition";

/** Spot this far from where the simulator's scale was set moves the scale with it. */
const RESCALE = 0.1;

export function EarnExperience() {
  useInviteRef();
  const { market, error } = useMarket();
  if (market) return <EarnDesk market={market} error={error} />;
  return (
    <>
      <div className="desk-sky">
        <div className="earn-wrap desk-hero desk-hero-plain">
          <section className="desk-offer">
            <Sides side="put" />
            <h1>Earn on Bitcoin</h1>
            <p>Choose a price you’d buy or sell at. Receive a premium upfront.</p>
          </section>
        </div>
      </div>
      <p className="earn-wrap desk-loading" role="status">
        {error ? `Market unavailable (${error}). Retrying automatically.` : "Loading prices and premiums…"}
      </p>
    </>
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
  const range = scenarioRange(side === "put", anchor, strikes);
  const [scenario, setScenario] = useState<Record<Side, number | null>>({ put: null, call: null });
  const price = Math.min(range.high, Math.max(range.low, scenario[side] ?? openingScenario(side === "put", anchor)));
  /** The simulation on screen: the terms and price it was opened with, whatever the quote does meanwhile. */
  const [simulation, setSimulation] = useState<Simulation | null>(null);
  const simulate = () => {
    if (ticket.terms && expiry !== null) setSimulation({ terms: ticket.terms, price, expiry, range });
  };

  const [topic, setTopic] = useState<InfoTopic | null>(null);

  const full = marketFull(market.limits);
  useEffect(() => {
    if (!full) return;
    countOnce("full_seen");
    if (address) countOnce("full_wallet");
  }, [full, address]);

  const alerts = [
    full && (
      <span data-testid="earn-full-notice">
        {marketFullText(now)} <Link href="/positions">See your positions</Link>
      </span>
    ),
    missed !== null && (
      <>
        <b>{fmtUsd(missed, Number.isInteger(missed) ? 0 : 2)} is no longer offered.</b> We kept your size. Select a new target
        for this expiry.
      </>
    ),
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

  const board = expiry !== null && strikes.length > 0 && {
    market,
    side,
    now,
    expiry,
    strike,
    sizeAt: amount.sizeAt,
    onSelect: choose,
    onInfo: setTopic,
  };

  return (
    <>
      <div className="desk-sky">
        {alerts.length > 0 && (
          <div className="earn-wrap desk-alerts" role="status">
            {alerts.map((a, i) => (
              <p key={i}>{a}</p>
            ))}
          </div>
        )}
        <div className={`earn-wrap desk-hero${listed ? "" : " desk-hero-plain"}`}>
          <section className="desk-offer" aria-label="Your offer">
            <Sides side={side} onPick={pickSide} />
            {listed ? (
              <h1>
                {side === "put" ? "Buy at" : "Sell at"} <span>{fmtUsd0(strike)}</span>
              </h1>
            ) : (
              <h1>{missed !== null ? "Choose a new target" : "Earn on Bitcoin"}</h1>
            )}
            {!listed && (
              <p>
                {missed !== null && expiry !== null
                  ? `${side === "put" ? "Buy" : "Sell"} ${amount.text} BTC · ${shortDay(expiry)}`
                  : "No prices are listed for this side right now."}
              </p>
            )}
            {board && <Board {...board} tiles />}
            {listed && <Offer ticket={ticket} terms={ticket.terms} />}
          </section>
          {listed && (
            <Simulator
              terms={ticket.terms}
              firm={ticket.firm}
              isPut={side === "put"}
              strike={strike}
              expiry={expiry}
              spot={market.spot.usd}
              price={price}
              range={range}
              missing={amountNote(amount, strike, ticket.minQty)?.text ?? null}
              onPrice={(p) => setScenario((all) => ({ ...all, [side]: p }))}
              onPreview={simulate}
            />
          )}
        </div>
      </div>
      {board && (
        <div className={`earn-wrap desk-tray${listed ? "" : " desk-tray-plain"}`}>
          <Board {...board} />
          {listed && (
            <Receipt
              ticket={ticket}
              amount={amount}
              spot={anchor}
              scenario={price}
              marketError={error}
              onInfo={setTopic}
              onSimulate={simulate}
              onOtherSide={otherHasRoom ? () => pickSide(other) : undefined}
            />
          )}
        </div>
      )}
      <TestPosition market={market} now={now} />
      {topic && <InfoDialog topic={topic} onTopic={setTopic} market={market} ticket={ticket} spot={anchor} />}
      {simulation && (
        <SimulationDialog
          {...simulation}
          back={ticket.stage === "review" ? "Back to review" : "Back to Earn"}
          onClose={() => setSimulation(null)}
        />
      )}
    </>
  );
}

/** The commitment in one sentence, and its two figures. */
function Offer({ ticket, terms }: { ticket: EarnTicket; terms: Terms | null }) {
  const { isPut, strike, expiry, firm } = ticket;
  return (
    <>
      <p>
        If BTC ends {isPut ? "below" : "above"} your target on <b>{shortDay(expiry)}</b>, you must {isPut ? "buy" : "sell"}{" "}
        <b>{terms ? coinsOf(terms) : "BTC"}</b> at <b>{fmtUsd0(strike)}</b>. Otherwise, you get your {isPut ? "USDC" : "BTC"} back.
      </p>
      <dl className="desk-figures">
        <div>
          <dt>You lock</dt>
          <dd>
            {terms ? (isPut ? fmtUsdcExact(terms.notional) : fmtBtc8(terms.sats)) : "—"} <span>{isPut ? "USDC" : "BTC"}</span>
          </dd>
        </div>
        <div>
          <dt>{firm ? "Signed maker premium" : "Est. upfront premium"}</dt>
          <dd>
            {terms ? `${firm ? "" : "≈ "}${fmtPremium(terms.premium)}` : "—"} <span>USDC</span>
          </dd>
        </div>
      </dl>
    </>
  );
}

function Sides({ side, onPick }: { side: Side; onPick?: (side: Side) => void }) {
  return (
    <div className="desk-sides">
      <div role="group" aria-label="Direction">
        {(["put", "call"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={s === side} onClick={() => onPick?.(s)}>
            <PlotMark isPut={s === "put"} />
            {s === "put" ? "Buy BTC" : "Sell BTC"}
          </button>
        ))}
      </div>
      <a href="#how" title="How Earn works">
        {side === "put" ? "Write a put" : "Write a call"}
        <Icon name="info" small />
      </a>
    </div>
  );
}
