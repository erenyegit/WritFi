"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";

import { getTestMode, type Market, type TestMode } from "@/lib/api";
import { SETTLE_AFTER_SEC } from "@/lib/expiry";
import { fmtTimeKst, fmtTimeUtc, fmtUsd0 } from "@/lib/format";

import type { Side } from "./RateBoard";
import { Ticket } from "./Ticket";

/** Where a test strike sits: just out of the money, or 1% in it. */
type Place = "out" | "in";

/**
 * Just out of the money the collateral should come back; 1% in, the position
 * should be assigned. A test fixing is minutes away, so one further out pays
 * nothing and one nearer could end either way.
 */
function testStrike(side: Side, place: Place, spot: number) {
  if (place === "out") return side === "put" ? Math.floor(spot / 100) * 100 - 100 : Math.ceil(spot / 100) * 100 + 100;
  return side === "put" ? Math.ceil((spot * 1.01) / 100) * 100 : Math.floor((spot * 0.99) / 100) * 100;
}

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

  const ask = useCallback(
    async (signal?: { alive: boolean }) => {
      setMode(null);
      setSpotAtOffer(null);
      if (!address) return;
      setAsking(true);
      try {
        const m = await getTestMode(address);
        if (signal?.alive !== false) setMode(m);
      } catch {
        if (signal?.alive !== false) setMode(null);
      } finally {
        if (signal?.alive !== false) setAsking(false);
      }
    },
    [address],
  );

  // One offer per wallet: every test position from it shares one fixing.
  useEffect(() => {
    const signal = { alive: true };
    ask(signal);
    return () => {
      signal.alive = false;
    };
  }, [ask]);

  useEffect(() => {
    if (mode?.enabled) setSpotAtOffer((s) => s ?? spot);
  }, [mode, spot]);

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
  const outcome = !inTheMoney
    ? side === "put"
      ? "If BTC is above the strike at the fixing, your USDC comes back. Below it, you buy BTC at the strike."
      : "If BTC is below the strike at the fixing, your BTC comes back. Above it, you sell your BTC at the strike."
    : side === "put"
      ? "Set 1% in the money: BTC should stay below it, and you buy BTC at the strike."
      : "Set 1% in the money: BTC should stay above it, and you sell your BTC at the strike.";

  return (
    <section
      id="test-positions"
      className="mt-14 grid scroll-mt-24 gap-8 border-t border-paper-line pt-10 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-10"
    >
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
            <button key={s} className="chip" data-active={side === s} onClick={() => setSide(s)}>
              {s === "put" ? "Put · lock USDC" : "Call · lock BTC"}
            </button>
          ))}
        </div>
        {mode.inTheMoney && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(["out", "in"] as const).map((p) => (
              <button key={p} className="chip" data-active={place === p} onClick={() => setPlace(p)}>
                {p === "out" ? "Just out of the money" : "1% in the money"}
              </button>
            ))}
          </div>
        )}
        <p className="mt-3 text-[13.5px] leading-relaxed text-ink-500">
          Strike {fmtUsd0(strike)}, spot was {fmtUsd0(spotAtOffer)} when this offer opened. {outcome}
        </p>
        {stale && (
          <div className="mt-5 rounded-lg border border-paper-line bg-paper-sunk px-4 py-3 text-[13.5px] text-ink-700">
            <p>This fixing is too close now to open a new position on it.</p>
            <button className="btn-quiet btn-sm mt-3" onClick={() => ask()} disabled={asking}>
              {asking ? "Asking…" : "Get a new fixing time"}
            </button>
          </div>
        )}
      </div>
      <Ticket
        key={`${mode.expiry}-${side}-${inTheMoney ? "in" : "out"}`}
        market={market}
        side={side}
        expiry={mode.expiry}
        strike={strike}
        now={now}
        initialSize={String(mode.maxQtyBtc)}
        maxSize={mode.maxQtyBtc}
      />
    </section>
  );
}
