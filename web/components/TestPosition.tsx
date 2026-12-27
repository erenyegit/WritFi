"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";

import { getTestMode, type Market, type TestMode } from "@/lib/api";
import { SETTLE_AFTER_SEC } from "@/lib/expiry";
import { fmtTimeKst, fmtTimeUtc, fmtUsd0 } from "@/lib/format";
import { strikePassed, testStrike, type Place } from "@/lib/testOffer";
import { useAmount } from "@/lib/useAmount";
import { useTicket, type Side } from "@/lib/useTicket";

import { InfoDialog, type InfoTopic } from "./earn/InfoDialog";
import { Receipt } from "./earn/Receipt";

/**
 * Short positions for a wallet the server lets open them: everyone once the
 * site is public, and the beta group before that, out of the money and small;
 * and the team, who also get strikes in the money to test assignment on purpose. Everything shown here follows from one offer:
 * the fixing time and the spot the strikes are set from stay put until the
 * writer asks for a new offer, so nothing changes under a ticket half way.
 */
export function TestPosition({ market, now }: { market: Market; now: number }) {
  const { address } = useAccount();
  const [mode, setMode] = useState<TestMode | null>(null);
  const [spotAtOffer, setSpotAtOffer] = useState<number | null>(null);
  const [side, setSide] = useState<Side>("put");
  const [place, setPlace] = useState<Place>("out");
  const [asking, setAsking] = useState(false);
  const spot = market.spot.usd;
  const spotNow = useRef(spot);
  spotNow.current = spot;

  /** The latest request: an answer to an earlier one, another wallet's perhaps, is dropped. */
  const asked = useRef(0);

  const ask = useCallback(async () => {
    if (!address) return;
    const id = ++asked.current;
    setAsking(true);
    try {
      const m = await getTestMode(address);
      if (id !== asked.current) return;
      setMode(m);
      setSpotAtOffer(spotNow.current);
    } catch {
      // Keep the offer on screen, if there is one: its button asks again.
    } finally {
      if (id === asked.current) setAsking(false);
    }
  }, [address]);

  // One offer per wallet: every test position from it shares one fixing. Only
  // another wallet clears it. A new offer replaces it in place: taking the
  // section away meanwhile would take away a ticket whose transaction is still
  // under way, and its result.
  useEffect(() => {
    setMode(null);
    setSpotAtOffer(null);
    setAsking(false);
    ask();
    return () => {
      ++asked.current;
    };
  }, [ask]);

  // Arriving from Early access (/earn#test-positions): the section only exists
  // once the offer is in, after the browser has looked for it, so go there now.
  const shown = !!mode?.enabled && spotAtOffer !== null;
  useEffect(() => {
    if (shown && window.location.hash === "#test-positions") {
      document.getElementById("test-positions")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [shown]);

  if (!mode?.enabled || !mode.expiry || !mode.maxQtyBtc || spotAtOffer === null) return null;
  const inTheMoney = !!mode.inTheMoney && place === "in";
  const strike = testStrike(side, inTheMoney ? "in" : "out", spotAtOffer);
  const minutes = Math.max(0, Math.round((mode.expiry - now) / 60));
  // The quote needs some minutes to the fixing; after that only a new offer helps.
  const stale = !!mode.quoteUntil && now >= mode.quoteUntil;
  // Spot has reached the strike this offer was set at: the desk refuses it now, whatever the time left.
  const passed = !inTheMoney && strikePassed(side, strike, spot);
  const outcome = !inTheMoney
    ? side === "put"
      ? "If BTC is above the strike at the fixing, your USDC comes back. Below it, you buy BTC at the strike."
      : "If BTC is below the strike at the fixing, your BTC comes back. Above it, you sell your BTC at the strike."
    : side === "put"
      ? "Set 1% in the money: BTC should stay below it, and you buy BTC at the strike."
      : "Set 1% in the money: BTC should stay above it, and you sell your BTC at the strike.";

  return (
    <section id="test-positions" className="earn-wrap">
      <div className="earn-test">
        <div className="max-w-xl">
          <div className="eyebrow">{mode.tier === "cohort" ? "Your first position" : "Test positions"}</div>
          <h2 className="mt-3 text-[22px] font-medium leading-snug text-ink">
            A short position fixing at {fmtTimeUtc(mode.expiry)}
          </h2>
          <p className="mt-3 text-[14.5px] leading-relaxed text-ink-500">
            On GIWA Sepolia, with test tokens that have no value: up to {mode.maxQtyBtc} BTC, fixing at{" "}
            {fmtTimeUtc(mode.expiry)} ({fmtTimeKst(mode.expiry)}), {minutes} minute{minutes === 1 ? "" : "s"} from now.
            The premium is paid the moment you sign. From {fmtTimeUtc(mode.expiry + SETTLE_AFTER_SEC)}, a minute after the
            fixing, you can settle it in Portfolio on Pyth&apos;s price; if you don&apos;t, the keeper settles it for you.
          </p>

          <div className="mt-6 flex flex-wrap gap-1.5">
            {(["put", "call"] as const).map((s) => (
              <button key={s} className="chip" data-active={side === s} aria-pressed={side === s} onClick={() => setSide(s)}>
                {s === "put" ? "Put · lock USDC" : "Call · lock BTC"}
              </button>
            ))}
          </div>
          {mode.inTheMoney && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {(["out", "in"] as const).map((p) => (
                <button key={p} className="chip" data-active={place === p} aria-pressed={place === p} onClick={() => setPlace(p)}>
                  {p === "out" ? "Just out of the money" : "1% in the money"}
                </button>
              ))}
            </div>
          )}
          <p className="mt-3 text-[13.5px] leading-relaxed text-ink-500">
            Strike {fmtUsd0(strike)}, spot was {fmtUsd0(spotAtOffer)} when this offer opened. {outcome}
          </p>
          {(stale || passed) && (
            <div className="mt-5 rounded-lg border border-paper-line bg-paper-sunk px-4 py-3 text-[13.5px] text-ink-700">
              <p>
                {stale
                  ? "This fixing is too close now to open a new position on it."
                  : `BTC has reached ${fmtUsd0(strike)}, so the desk no longer quotes this strike.`}
              </p>
              <button className="btn-quiet btn-sm mt-3" onClick={() => ask()} disabled={asking}>
                {asking ? "Asking…" : stale ? "Get a new fixing time" : "Get a new strike"}
              </button>
            </div>
          )}
        </div>
        {/* No key: the ticket starts over by itself on a new side, strike or fixing, and one that
            is waiting for its transaction must live to show what came of it. */}
        <TestTicket market={market} side={side} expiry={mode.expiry} strike={strike} now={now} maxSize={mode.maxQtyBtc} />
      </div>
    </section>
  );
}

function TestTicket({
  market,
  side,
  expiry,
  strike,
  now,
  maxSize,
}: {
  market: Market;
  side: Side;
  expiry: number;
  strike: number;
  now: number;
  maxSize: number;
}) {
  const amount = useAmount(side, strike, String(maxSize));
  const ticket = useTicket({ market, side, expiry, strike, now, size: amount.size, maxSize });
  const [topic, setTopic] = useState<InfoTopic | null>(null);
  const spot = market.spot.usd;
  return (
    <div className="earn-test-ticket">
      <Receipt ticket={ticket} amount={amount} spot={spot} maxSize={maxSize} onInfo={setTopic} />
      {topic && <InfoDialog topic={topic} onTopic={setTopic} market={market} ticket={ticket} spot={spot} />}
    </div>
  );
}
