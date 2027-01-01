"use client";

import { useState } from "react";

import { localStamp, utcStamp } from "@/lib/earnDates";
import { scenarioRange } from "@/lib/earnScenario";
import { fmtBtc8, fmtPrice8, fmtUsd, fmtUsdcExact } from "@/lib/format";
import { effectiveTarget, locked, paid, versusHeld } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";

import { Detail, EarnDialog } from "../earn/EarnDialog";
import { Icon } from "../earn/icons";
import { Payoff } from "../earn/Payoff";
import { drawnOf, money, sideName, signed, toneOf } from "./parts";

const cents = (usd: number) => Math.round(usd * 100) / 100;

/** An open position's terms, and what it would come to at any price at expiry. */
export function PositionDetails({ row: { id, pos }, spot, own, onClose }: { row: Row; spot?: number; own: boolean; onClose: () => void }) {
  const strike = Number(pos.strike) / 1e8;
  // The price this opened with stays the one to go back to: the market moving must not move the chart.
  const [from] = useState(spot === undefined ? null : cents(spot));
  const [price, setPrice] = useState(from ?? strike);
  const [range] = useState(() => scenarioRange(pos.isPut, from ?? strike, [strike]));
  const end = versusHeld(pos, BigInt(Math.round(price * 1e8)));
  const base = pos.isPut ? "USDC" : "BTC";
  const qty = `${fmtBtc8(pos.qty)} BTC`;
  const verb = pos.isPut ? "Buy" : "Sell";
  const target = fmtPrice8(pos.strike);
  const cash = money(pos.isPut ? locked(pos) : paid(pos, true));

  return (
    <EarnDialog title={`${sideName(pos.isPut)} · #${id}`} onClose={onClose}>
      <div className="desk-card desk-card-chart pf-figure">
        <div>Expiring {utcStamp(Number(pos.expiry))}</div>
        <h3>
          {verb} {qty} at {target}
        </h3>
        <div className="desk-between pf-compare">
          <span>
            Simulated BTC<strong>{fmtUsd(price)}</strong>
          </span>
          <span>
            vs holding {base} · incl. premium<strong className={toneOf(end.difference)}>{signed(end.difference)}</strong>
          </span>
        </div>
        <div className="pf-plot">
          <Payoff terms={drawnOf(pos)} price={price} range={range} width={408} height={160} named />
          <input
            type="range"
            min={range.low}
            max={range.high}
            step={0.01}
            value={price}
            aria-label="Simulated BTC price at expiry"
            aria-valuetext={`${fmtUsd(price)} at expiry, ${signed(end.difference)} compared with holding ${base}`}
            onChange={(e) => setPrice(Number(e.target.value))}
          />
        </div>
        <div className="desk-between desk-chartfoot">
          <span>Drag to simulate</span>
          <button type="button" onClick={() => setPrice(from ?? strike)}>
            <Icon name="reset" small />
            <span>{from === null ? "Target" : "Today’s price"}</span>
          </button>
        </div>
      </div>
      <Detail label="Local expiry">{localStamp(Number(pos.expiry))}</Detail>
      <Detail label="Collateral">{money(locked(pos))}</Detail>
      <Detail label="Premium received">+{fmtUsdcExact(pos.premium)} USDC</Detail>
      <Detail label={`Effective ${pos.isPut ? "buy" : "sell"} price if traded`}>{fmtPrice8(effectiveTarget(pos) ?? pos.strike, 2)}</Detail>
      <div className="pf-result" role="status">
        If BTC expires at {fmtUsd(price)}
        <strong>{end.trades ? `${qty} ${pos.isPut ? "bought" : "sold"} for ${cash}` : `${money(locked(pos))} returned`}</strong>
      </div>
      <p className="earn-note">
        If BTC finishes {pos.isPut ? "below" : "above"} {target}, {own ? "you must" : "the writer must"} {verb.toLowerCase()} {qty} for{" "}
        {cash}. Otherwise, the collateral returns. The comparison includes the upfront premium.
      </p>
      <p className="earn-note">
        The result uses the first verifiable Pyth BTC/USD price at or after expiry. A position cannot be closed before its
        expiry.
      </p>
      <button type="button" className="earn-primary" onClick={onClose}>
        Back to portfolio
      </button>
    </EarnDialog>
  );
}
