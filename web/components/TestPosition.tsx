"use client";

import { useEffect, useState } from "react";
import { useAccount } from "wagmi";

import { getTestMode, type Market, type TestMode } from "@/lib/api";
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
 * Short positions for a wallet the server lets open them, to see each way a
 * position ends on testnet in one sitting: the premium on signing, Pyth at
 * the expiry, the settlement in Portfolio. Shown to those wallets only; the
 * quote holds the limits.
 */
export function TestPosition({ market, now }: { market: Market; now: number }) {
  const { address } = useAccount();
  const [mode, setMode] = useState<TestMode | null>(null);
  // Spot when the offer arrived: the strikes follow from it and stay put, so
  // spot moving does not reset a ticket half way.
  const [spotAtOffer, setSpotAtOffer] = useState<number | null>(null);
  const [side, setSide] = useState<Side>("put");
  const [place, setPlace] = useState<Place>("out");
  const spot = market.spot.usd;

  // Asked once per wallet, so every test position shares one expiry and one
  // settlement. A page left open too long gets "too close to quote"; a reload
  // offers a new one.
  useEffect(() => {
    setMode(null);
    setSpotAtOffer(null);
    if (!address) return;
    let alive = true;
    getTestMode(address)
      .then((m) => alive && setMode(m))
      .catch(() => alive && setMode(null));
    return () => {
      alive = false;
    };
  }, [address]);

  useEffect(() => {
    if (mode?.enabled) setSpotAtOffer((s) => s ?? spot);
  }, [mode, spot]);

  if (!mode?.enabled || !mode.expiry || !mode.maxQtyBtc || spotAtOffer === null) return null;
  const strike = testStrike(side, place, spotAtOffer);
  const minutes = Math.max(1, Math.round((mode.expiry - now) / 60));
  const outcome =
    place === "out"
      ? side === "put"
        ? "BTC should stay above it, and your USDC come back."
        : "BTC should stay below it, and your BTC come back."
      : side === "put"
        ? "BTC should stay below it, and you buy BTC at the strike."
        : "BTC should stay above it, and you sell your BTC at the strike.";

  return (
    <section className="mt-14 grid gap-8 border-t border-paper-line pt-10 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-10">
      <div className="max-w-xl">
        <div className="eyebrow">Test positions</div>
        <h2 className="mt-3 text-[22px] font-medium leading-snug text-ink">Positions that settle in {minutes} minutes</h2>
        <p className="mt-3 text-[14.5px] leading-relaxed text-ink-500">
          For this wallet only, on testnet: up to {mode.maxQtyBtc} BTC each, all fixing at {fmtTimeUtc(mode.expiry)} (
          {fmtTimeKst(mode.expiry)}). The premium comes the moment you sign. After the fixing, settle them together
          from Portfolio on Pyth&apos;s price.
        </p>

        <div className="mt-6 flex flex-wrap gap-1.5">
          {(["put", "call"] as const).map((s) => (
            <button key={s} className="chip" data-active={side === s} onClick={() => setSide(s)}>
              {s === "put" ? "Put · lock USDC" : "Call · lock BTC"}
            </button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(["out", "in"] as const).map((p) => (
            <button key={p} className="chip" data-active={place === p} onClick={() => setPlace(p)}>
              {p === "out" ? "Just out of the money" : "1% in the money"}
            </button>
          ))}
        </div>
        <p className="mt-3 text-[13.5px] leading-relaxed text-ink-500">
          Strike {fmtUsd0(strike)}, spot was {fmtUsd0(spotAtOffer)} when this opened. {outcome}
        </p>
      </div>
      <Ticket
        key={`${side}-${place}`}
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
