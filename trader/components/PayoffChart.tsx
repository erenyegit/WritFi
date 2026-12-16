"use client";

import { useMemo, useState } from "react";

/**
 * Profit and loss at expiry of one order seen as a new position: the option's
 * payoff (per lot 0.01 x max(S - K, 0) for a call, 0.01 x max(K - S, 0) for a
 * put) minus the premium for a buyer, the premium minus the payoff for a
 * seller, whose loss stops at the collateral locked per lot. Settlement uses
 * one BTC price at expiry; nothing before expiry is drawn.
 */
type Props = {
  type: "call" | "put";
  strike: number;
  /** Limit price, tUSDC per 1 BTC. */
  price: number;
  lots: number;
  long: boolean;
  /** Collateral per lot in tUSDC (caps a seller's loss). */
  collPerLot: number;
  spot: number | null;
  compact?: boolean;
};

const W = 320;
const H = 134;
const L = 6;
const R = 314;
const T = 22;
const B = 104;

const money = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;

export function pnlAt(p: Props, s: number) {
  const intrinsic = Math.max(0, p.type === "call" ? s - p.strike : p.strike - s) / 100;
  const perLot = p.long ? intrinsic - p.price / 100 : p.price / 100 - Math.min(intrinsic, p.collPerLot);
  return perLot * p.lots;
}

export default function PayoffChart(props: Props) {
  const { type, strike, price, spot } = props;
  const H = props.compact ? 68 : 134, T = props.compact ? 6 : 22, B = props.compact ? 44 : 104;
  const breakeven = type === "call" ? strike + price : strike - price;
  const [hover, setHover] = useState<number | null>(null);

  const g = useMemo(() => {
    const marks = [strike, breakeven, ...(spot ? [spot] : [])];
    const min = Math.min(...marks);
    const max = Math.max(...marks);
    const pad = Math.max(strike * 0.04, (max - min) * 0.35);
    const lo = Math.max(0, Math.floor((min - pad) / 500) * 500);
    const hi = Math.ceil((max + pad) / 500) * 500;
    const xs = Array.from({ length: 81 }, (_, i) => lo + ((hi - lo) * i) / 80);
    // The kink at the strike is drawn exactly.
    if (strike > lo && strike < hi) xs.push(strike);
    xs.sort((a, b) => a - b);
    const ys = xs.map((s) => pnlAt(props, s));
    let yMin = Math.min(0, ...ys);
    let yMax = Math.max(0, ...ys);
    const span = yMax - yMin || 1;
    yMin -= span * 0.12;
    yMax += span * 0.12;
    const x = (s: number) => L + ((s - lo) / (hi - lo)) * (R - L);
    const y = (v: number) => T + ((yMax - v) / (yMax - yMin)) * (B - T);
    const line = xs.map((s, i) => `${i ? "L" : "M"}${x(s).toFixed(1)},${y(ys[i]).toFixed(1)}`).join(" ");
    const area = `${line} L${x(hi).toFixed(1)},${y(0).toFixed(1)} L${x(lo).toFixed(1)},${y(0).toFixed(1)} Z`;
    return { lo, hi, x, y, line, area, zero: y(0), first: ys[0], last: ys[ys.length - 1] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, strike, price, props.lots, props.long, props.collPerLot, spot, breakeven, props.compact]);

  const at = hover ?? spot ?? breakeven;
  const atPnl = pnlAt(props, at);
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    const s = g.lo + ((Math.min(R, Math.max(L, px)) - L) / (R - L)) * (g.hi - g.lo);
    setHover(Math.round(s / 10) * 10);
  };
  const beIn = breakeven > g.lo && breakeven < g.hi;

  return (
    <div className={`payoff ${props.compact ? "compact" : ""}`} data-testid="payoff-chart">
      <div className="payoff-head">
        <span>Profit / loss at expiry</span>
        <span className="num" data-testid="payoff-readout">
          {hover == null && spot ? "BTC stays at " : "BTC at "}
          {dollars(at)}: <b className={atPnl >= 0 ? "pos" : "neg"}>{money(atPnl)} tUSDC</b>
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Profit and loss at expiry" onMouseMove={move} onMouseLeave={() => setHover(null)}>
        <defs>
          <clipPath id="pf-up">
            <rect x={0} y={0} width={W} height={g.zero} />
          </clipPath>
          <clipPath id="pf-down">
            <rect x={0} y={g.zero} width={W} height={H - g.zero} />
          </clipPath>
        </defs>
        <path d={g.area} fill="rgba(141, 158, 193, 0.2)" clipPath="url(#pf-up)" />
        <path d={g.area} fill="rgba(170, 183, 209, 0.2)" clipPath="url(#pf-down)" />
        <line x1={L} x2={R} y1={g.zero} y2={g.zero} stroke="var(--line-2)" />
        {spot != null && spot > g.lo && spot < g.hi && (
          <>
            <line x1={g.x(spot)} x2={g.x(spot)} y1={T - 6} y2={B} stroke="var(--muted)" strokeDasharray="3 3" />
            <text x={g.x(spot)} y={T - 9} textAnchor={g.x(spot) > W - 70 ? "end" : g.x(spot) < 70 ? "start" : "middle"} className="pf-label">
              BTC now {dollars(spot)}
            </text>
          </>
        )}
        <path d={g.line} fill="none" stroke="var(--blue)" strokeWidth={2} strokeLinejoin="round" clipPath="url(#pf-up)" />
        <path d={g.line} fill="none" stroke="var(--purple)" strokeWidth={2} strokeLinejoin="round" clipPath="url(#pf-down)" />
        <text x={L + 2} y={Math.max(T + 8, g.y(g.first) - 5)} className="pf-label">
          {money(g.first)}
        </text>
        <text x={R - 2} y={Math.max(T + 8, g.y(g.last) - 5)} textAnchor="end" className="pf-label">
          {money(g.last)}
        </text>
        {beIn && <circle cx={g.x(breakeven)} cy={g.zero} r={3.5} fill="var(--white)" stroke="var(--bg)" strokeWidth={1.5} />}
        {hover != null && (
          <>
            <line x1={g.x(hover)} x2={g.x(hover)} y1={T} y2={B} stroke="var(--blue)" strokeWidth={1} />
            <circle cx={g.x(hover)} cy={g.y(pnlAt(props, hover))} r={3} fill="var(--blue)" />
          </>
        )}
        <text x={L} y={B + 14} className="pf-label">
          {dollars(g.lo)}
        </text>
        {strike > g.lo && strike < g.hi && (
          <text x={g.x(strike)} y={B + 14} textAnchor="middle" className="pf-label">
            strike {dollars(strike)}
          </text>
        )}
        <text x={R} y={B + 14} textAnchor="end" className="pf-label">
          {dollars(g.hi)}
        </text>
        {beIn && (
          <text x={g.x(breakeven)} y={B + 28} textAnchor="middle" className="pf-label strong">
            breakeven {dollars(breakeven)}
          </text>
        )}
      </svg>
    </div>
  );
}
