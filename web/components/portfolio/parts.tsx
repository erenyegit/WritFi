"use client";

import type { ReactNode } from "react";

import { fmtBtc8, fmtUsdcExact } from "@/lib/format";
import type { Payment, PositionTerms } from "@/lib/positionView";

import { PlotMark } from "../earn/icons";

/** "475.00 USDC" or "0.01 BTC", every unit of it. */
export const money = (p: Payment) => (p.token === "USDC" ? `${fmtUsdcExact(p.amount)} USDC` : `${fmtBtc8(p.amount)} BTC`);

/** "+6.59 USDC", "−18.41 USDC", every unit of it. */
export const signed = (v: bigint) => `${v < 0n ? "−" : v > 0n ? "+" : ""}${fmtUsdcExact(v < 0n ? -v : v)} USDC`;

export const toneOf = (v: bigint) => (v < 0n ? "desk-down" : v > 0n ? "desk-up" : undefined);

/** The same position for a chart, which only places lines. */
export const drawnOf = (p: PositionTerms) => ({
  isPut: p.isPut,
  strike: Number(p.strike) / 1e8,
  btc: Number(p.qty) / 1e8,
  premium: Number(p.premium) / 1e6,
});

export const sideName = (isPut: boolean) => (isPut ? "Put" : "Call");

/** What kind of position a row is, and its number. */
export const Kind = ({ isPut, id }: { isPut: boolean; id: bigint }) => (
  <span className="pf-kind">
    <PlotMark isPut={isPut} />
    {sideName(isPut)} <span>#{String(id)}</span>
  </span>
);

export function Fact({ label, className, children }: { label: ReactNode; className?: string; children: ReactNode }) {
  return (
    <span className={className ? `pf-fact ${className}` : "pf-fact"}>
      <span>{label}</span>
      <strong>{children}</strong>
    </span>
  );
}

export function Line({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
