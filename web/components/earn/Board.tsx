"use client";

import type { Market } from "@/lib/api";
import { daysLeft, localShort, shortDay, weekDay, yearsOf } from "@/lib/earnDates";
import { estimatedPremium } from "@/lib/earnSelection";
import { fmtDistance, fmtPremium, fmtTimeUtc, fmtUsd0 } from "@/lib/format";
import type { Side } from "@/lib/useTicket";

import { Icon } from "./icons";
import type { InfoTopic } from "./InfoDialog";

/**
 * Every listed expiry and target with the estimated premium for the amount on
 * screen: a table on a wide page, dates and targets as buttons on a phone. With
 * a budget the BTC behind each cell changes with its target (`sizeAt`).
 */
export function Board({
  market,
  side,
  now,
  expiry,
  strike,
  sizeAt,
  onSelect,
  onInfo,
}: {
  market: Market;
  side: Side;
  now: number;
  expiry: number;
  /** null: none chosen yet. */
  strike: number | null;
  sizeAt: (strike: number) => string;
  onSelect: (expiry: number, strike: number | null) => void;
  onInfo: (topic: InfoTopic) => void;
}) {
  const { strikes, cells } = market[side];
  const { expiries } = market;
  const verb = side === "put" ? "buy" : "sell";
  const premium = (i: number, j: number) => {
    const cell = cells[i]?.[j];
    const p = cell ? estimatedPremium(cell.premiumPerBtc, sizeAt(strikes[j])) : null;
    return p === null ? "—" : `≈${fmtPremium(p)}`;
  };
  const cellName = (i: number, j: number, p: string) =>
    `${weekDay(expiries[i])}, ${verb} at ${fmtUsd0(strikes[j])}${p === "—" ? "" : `, about ${p.slice(1)} USDC upfront`}`;
  const row = expiries.indexOf(expiry);

  return (
    <section className="earn-sheet earn-grid-sheet" aria-label="Choose your price and expiry">
      <div className="earn-row earn-heading">
        <h2>Choose your price &amp; expiry</h2>
        <button type="button" className="earn-help" onClick={() => onInfo("board")}>
          <span>Est. premiums in USDC</span> <Icon name="info" small />
        </button>
      </div>
      <div className="earn-board">
        <table className="earn-table" aria-label="Estimated premium in USDC by expiry and target price">
          <thead>
            <tr>
              <th scope="col">
                Expiry<small>{yearsOf(expiries)}</small>
              </th>
              {strikes.map((k) => (
                <th key={k} scope="col" className={k === strike ? "earn-hi" : undefined}>
                  {fmtUsd0(k)}
                  <small>{fmtDistance(k, market.spot.usd)}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {expiries.map((e, i) => (
              <tr key={e}>
                <th scope="row" className={e === expiry ? "earn-hi" : undefined}>
                  {weekDay(e)}
                  <small>{daysLeft(e, now)}</small>
                </th>
                {strikes.map((k, j) => {
                  const p = premium(i, j);
                  const chosen = e === expiry && k === strike;
                  return (
                    <td
                      key={k}
                      className={`${e === expiry || k === strike ? "earn-hi" : ""} ${chosen ? "earn-sel" : ""}`.trim() || undefined}
                    >
                      <button
                        type="button"
                        className={p.length > 8 ? "earn-rate earn-wide" : "earn-rate"}
                        aria-pressed={chosen}
                        aria-label={cellName(i, j, p)}
                        onClick={() => onSelect(e, k)}
                      >
                        {p}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="earn-mobile-board">
        <div className="earn-dates" role="group" aria-label="Expiry">
          {expiries.map((e) => (
            <button key={e} type="button" aria-pressed={e === expiry} onClick={() => onSelect(e, strike)}>
              {shortDay(e)}
            </button>
          ))}
        </div>
        <div className="earn-row earn-mobile-caption">
          <b>Target price</b>
          <span>Est. premium · USDC</span>
        </div>
        <div className="earn-targets" role="group" aria-label="Target and upfront premium">
          {strikes.map((k, j) => {
            const p = premium(row, j);
            return (
              <button
                key={k}
                type="button"
                className={p.length > 8 ? "earn-target earn-wide" : "earn-target"}
                aria-pressed={k === strike}
                aria-label={cellName(row, j, p)}
                onClick={() => onSelect(expiry, k)}
              >
                <b>{fmtUsd0(k)}</b>
                <span>{p}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="earn-timebar">
        <Icon name="clock" small />
        <span className="earn-clock-text">
          {weekDay(expiry)} · {fmtTimeUtc(expiry)} / {localShort(expiry)}
        </span>
        <button type="button" className="earn-link earn-clock-mode" onClick={() => onInfo("expiry")}>
          How expiry works
        </button>
      </div>
    </section>
  );
}
