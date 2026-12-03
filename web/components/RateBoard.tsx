"use client";

import type { Market } from "@/lib/api";
import { estimatedPremium } from "@/lib/earnSelection";
import { fmtDay, fmtDistance, fmtPct, fmtPremium, fmtRelative, fmtUsd0 } from "@/lib/format";

export type Side = "put" | "call";
export function RateBoard({ market, side, now, selected, onSelect, rows, size, onExpiryChange }: {
  market: Market; side: Side; now: number;
  selected?: { expiry: number; strike: number } | null;
  onSelect?: (expiry: number, strike: number) => void;
  rows?: number; size?: string; onExpiryChange?: (expiry: number) => void;
}) {
  const board = market[side];
  const expiries = market.expiries.slice(0, rows ?? market.expiries.length);
  const ei = Math.max(0, expiries.indexOf(selected?.expiry ?? expiries[0]));
  const label = (i: number, j: number) => {
    const cell = board.cells[i]?.[j];
    if (!cell) return "—";
    if (size === undefined) return fmtPct(cell.aprPct);
    const p = estimatedPremium(cell.premiumPerBtc, size);
    return p === null ? "—" : fmtPremium(p);
  };
  if (!expiries.length || !board.strikes.length) return <div className="sheet p-6 text-ink-500">No prices are listed for this side right now.</div>;
  return <div className="earn-board">
    <div className="earn-desktop-board sheet"><div className="earn-board-scroll"><table>
      <thead><tr><th scope="col">Expiry <span>08:00 UTC</span></th>{board.strikes.map(k => <th scope="col" key={k}><strong className="num">{fmtUsd0(k)}</strong><span>{fmtDistance(k, market.spot.usd)} from spot</span></th>)}</tr></thead>
      <tbody>{expiries.map((e, i) => <tr key={e}><th scope="row"><strong>{fmtDay(e)}</strong><span>{fmtRelative(e, now)}</span></th>{board.strikes.map((k,j) => <td key={k}><button type="button" disabled={!onSelect} aria-pressed={selected?.expiry === e && selected?.strike === k} onClick={() => onSelect?.(e,k)} aria-label={`${fmtDay(e)}, ${side === "put" ? "buy" : "sell"} at ${fmtUsd0(k)}, ${size === undefined ? label(i,j)+" annual rate" : "estimated premium "+label(i,j)+" test USDC for "+size+" BTC"}`}><strong className="num">{size !== undefined && label(i,j) !== "—" ? "≈ " : ""}{label(i,j)}</strong>{size !== undefined && <span>USDC</span>}</button></td>)}</tr>)}</tbody>
    </table></div></div>
    <div className="earn-mobile-board">
      <label className="label" htmlFor="earn-expiry">Choose expiry · 08:00 UTC</label>
      <select id="earn-expiry" className="field" value={expiries[ei]} onChange={e => onExpiryChange?.(Number(e.target.value))}>{expiries.map(e => <option key={e} value={e}>{fmtDay(e)} · {fmtRelative(e,now)}</option>)}</select>
      <div className="earn-mobile-labels"><span>{side === "put" ? "Buy BTC at" : "Sell BTC at"}</span><span>Est. premium · test USDC</span></div>
      <div className="earn-strike-list">{board.strikes.map((k,j) => <button type="button" key={k} aria-pressed={selected?.strike === k} disabled={!onSelect} onClick={() => onSelect?.(expiries[ei],k)}><span><strong className="num">{fmtUsd0(k)}</strong><small>{fmtDistance(k,market.spot.usd)} from spot</small></span><span><strong className="num">{label(ei,j) !== "—" ? "≈ " : ""}{label(ei,j)}</strong><small>{selected?.strike === k ? "Selected" : "View outcomes →"}</small></span></button>)}</div>
    </div>
  </div>;
}
