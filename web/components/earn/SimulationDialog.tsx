"use client";

import { useState } from "react";

import { MARK_PATH } from "@/components/Logo";
import { utcStamp } from "@/lib/earnDates";
import { tradesAt, versusHolding, type Terms } from "@/lib/earnScenario";
import { savePicture } from "@/lib/earnPicture";
import { fmtUsd0, fmtUsdcExact } from "@/lib/format";

import { Detail, EarnDialog } from "./EarnDialog";
import { Icon } from "./icons";
import { Payoff } from "./Payoff";
import { coinsOf, drawn, lockOf, takeOf } from "./words";

export interface Simulation {
  terms: Terms;
  /** BTC at expiry, whole dollars. */
  price: number;
  expiry: number;
  range: { low: number; high: number };
}

/** What the position would come to at one price. Every figure is conditional: nothing here is a settlement. */
export function SimulationDialog({
  terms,
  price,
  expiry,
  range,
  back,
  onClose,
}: Simulation & { /** What closing it goes back to. */ back: string; onClose: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { isPut } = terms;
  const token = isPut ? "USDC" : "BTC";
  const trades = tradesAt(terms, price);
  const coinsWorth = (BigInt(price) * terms.sats) / 100n;
  /** What the position ends with, and what holding would have: both at the simulated price, in USDC. */
  const inBtc = trades === isPut;
  const ends = inBtc ? coinsWorth : terms.notional;
  const held = isPut ? terms.notional : coinsWorth;
  const diff = versusHolding(terms, price);
  const signed = `${diff < 0n ? "−" : diff > 0n ? "+" : ""}${fmtUsdcExact(diff < 0n ? -diff : diff)} USDC`;
  const title = trades ? (isPut ? "Would buy BTC" : "Would sell BTC") : "Collateral would return";

  const save = async () => {
    setSaving(true);
    setNote(null);
    const ok = await savePicture({
      simulated: true,
      terms,
      price,
      expiry,
      locked: lockOf(terms),
      received: trades ? takeOf(terms) : lockOf(terms),
      premium: `${fmtUsdcExact(terms.premium)} USDC`,
      difference: signed,
    }).catch(() => false);
    setSaving(false);
    setNote(ok ? "PNG ready. No wallet address or position number in it." : "Could not save the picture. Please try again.");
  };

  return (
    <EarnDialog title="Simulation · No settlement" onClose={onClose}>
      <div className="desk-card desk-card-chart">
        <div className="desk-between">
          <span>GIWA Sepolia · Testnet</span>
          <svg viewBox="48 120 304 200" className="desk-card-mark" aria-hidden="true">
            <path d={MARK_PATH} fill="currentColor" />
          </svg>
        </div>
        <h3>{title}</h3>
        <p>{utcStamp(expiry)}</p>
        <Payoff terms={drawn(terms)} price={price} range={range} width={408} height={146} dashed still named />
      </div>
      <Detail label="Target">{fmtUsd0(terms.strike)}</Detail>
      <Detail label="Simulated BTC price">{fmtUsd0(price)}</Detail>
      <Detail label="Collateral">{lockOf(terms)}</Detail>
      <Detail label="Would receive">{trades ? takeOf(terms) : lockOf(terms)}</Detail>
      <Detail label="Est. premium at opening">≈ {fmtUsdcExact(terms.premium)} USDC</Detail>
      <div className="desk-calc">
        <h3>Difference vs holding {token}</h3>
        <Detail label={inBtc ? `${coinsOf(terms)} at ${fmtUsd0(price)}` : "USDC value"}>{fmtUsdcExact(ends)} USDC</Detail>
        <Detail label="Est. opening premium">≈ +{fmtUsdcExact(terms.premium)} USDC</Detail>
        <Detail label={isPut ? "Less original USDC" : `Less ${coinsOf(terms)} at ${fmtUsd0(price)}`}>−{fmtUsdcExact(held)} USDC</Detail>
        <Detail label="Estimated difference">
          <span className={diff < 0n ? "desk-down" : diff > 0n ? "desk-up" : undefined}>≈ {signed}</span>
        </Detail>
        <p className="earn-note">
          This comparison uses the simulated BTC price and the estimated premium. Illustration only: no transaction took place.
        </p>
      </div>
      <button type="button" className="desk-save" disabled={saving} onClick={() => void save()}>
        <Icon name="save" />
        {saving ? "Saving…" : "Save simulation as PNG"}
      </button>
      <p className="earn-note" role="status">
        {note}
      </p>
      <button type="button" className="earn-primary" onClick={onClose}>
        {back}
      </button>
    </EarnDialog>
  );
}
