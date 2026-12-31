"use client";

import type { Market } from "@/lib/api";
import { daysLeft, daysLeftShort, localShort, shortDay, weekDay } from "@/lib/earnDates";
import { estimatedPremium } from "@/lib/earnSelection";
import { fmtDistance, fmtPremium, fmtTimeUtc, fmtUsd, fmtUsd0 } from "@/lib/format";
import type { Side } from "@/lib/useTicket";

import { BtcCoin, Icon } from "./icons";
import type { InfoTopic } from "./InfoDialog";

/**
 * Every listed expiry and target with the estimated premium for the amount on
 * screen: a table on a wide page, dates and targets as buttons (`tiles`) on a
 * phone. With a budget the BTC behind each cell changes with its target (`sizeAt`).
 */
export function Board({
  market,
  side,
  now,
  expiry,
  strike,
  sizeAt,
  tiles = false,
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
  tiles?: boolean;
  onSelect: (expiry: number, strike: number | null) => void;
  onInfo: (topic: InfoTopic) => void;
}) {
  const { strikes, cells } = market[side];
  const { expiries, spot } = market;
  const premium = (i: number, j: number) => {
    const cell = cells[i]?.[j];
    const p = cell ? estimatedPremium(cell.premiumPerBtc, sizeAt(strikes[j])) : null;
    return p === null ? null : fmtPremium(p);
  };
  const distance = (k: number) => (spot.usd > 0 ? fmtDistance(k, spot.usd) : null);
  const cellName = (i: number, j: number, p: string | null) => {
    const far = distance(strikes[j]);
    return `${weekDay(expiries[i])}, ${side === "put" ? "buy" : "sell"} at ${fmtUsd0(strikes[j])}${far ? `, ${far} from the BTC price` : ""}${p === null ? "" : `, about ${p} USDC upfront`}`;
  };
  const row = expiries.indexOf(expiry);

  return (
    <section className={`desk-ladder ${tiles ? "desk-ladder-tiles" : "desk-ladder-table"}`} aria-label="Target price and expiry">
      <div className="desk-between desk-ladder-head">
        <h2>Target price &amp; expiry</h2>
        <button type="button" className="desk-spot" title="Where this price comes from" onClick={() => onInfo("spot")}>
          <BtcCoin />
          <span>BTC/USD</span>
          <strong>{fmtUsd(spot.usd)}</strong>
        </button>
      </div>
      {tiles ? (
        <>
          <div className="desk-dates" role="group" aria-label="Expiry">
            {expiries.map((e) => (
              <button key={e} type="button" aria-pressed={e === expiry} onClick={() => onSelect(e, strike)}>
                {shortDay(e)}
              </button>
            ))}
          </div>
          <div className="desk-tiles" role="group" aria-label="Target and estimated upfront premium">
            {strikes.map((k, j) => {
              const p = premium(row, j);
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={k === strike}
                  aria-label={cellName(row, j, p)}
                  onClick={() => onSelect(expiry, k)}
                >
                  <b>{fmtUsd0(k)}</b>
                  <small>{distance(k)}</small>
                  <span>{p === null ? "—" : `≈ ${p}`}</span>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <table aria-label="Estimated upfront premium in USDC by expiry and target price">
          <thead>
            <tr>
              <th scope="col">
                Expiry<small>{fmtTimeUtc(expiry)}</small>
              </th>
              {strikes.map((k) => (
                <th key={k} scope="col" className={k === strike ? "desk-hi" : undefined}>
                  {fmtUsd0(k)}
                  <small>{distance(k)}</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {expiries.map((e, i) => (
              <tr key={e} className={e === expiry ? "desk-hi" : undefined}>
                <th scope="row">
                  {weekDay(e)}
                  <span title={`${daysLeft(e, now)} left`}>{daysLeftShort(e, now)}</span>
                </th>
                {strikes.map((k, j) => {
                  const p = premium(i, j);
                  return (
                    <td key={k} className={k === strike ? "desk-hi" : undefined}>
                      <button
                        type="button"
                        aria-pressed={e === expiry && k === strike}
                        aria-label={cellName(i, j, p)}
                        onClick={() => onSelect(e, k)}
                      >
                        {p ?? "—"}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="desk-between desk-ladder-foot">
        <button type="button" onClick={() => onInfo("board")}>
          Est. premiums in USDC <Icon name="info" small />
        </button>
        <button type="button" title="How expiry works" onClick={() => onInfo("expiry")}>
          {!tiles && `${weekDay(expiry)} · `}
          {fmtTimeUtc(expiry)} / {localShort(expiry)}
        </button>
      </div>
    </section>
  );
}
