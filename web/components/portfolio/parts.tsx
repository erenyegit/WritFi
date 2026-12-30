"use client";

import type { ReactNode } from "react";

import { fmtBtc8, fmtUsdcExact } from "@/lib/format";
import type { Payment } from "@/lib/positionView";

/** "475.00 USDC" or "0.01 BTC", every unit of it. */
export const money = (p: Payment) => (p.token === "USDC" ? `${fmtUsdcExact(p.amount)} USDC` : `${fmtBtc8(p.amount)} BTC`);

export function Stack({ label, children, good = false }: { label: ReactNode; children: ReactNode; good?: boolean }) {
  return (
    <div className="pf-stack">
      <span>{label}</span>
      <b className={good ? "earn-pos" : undefined}>{children}</b>
    </div>
  );
}

export function Rule({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="pf-rule">
      <span>{label}</span>
      <b>{children}</b>
    </div>
  );
}

export const SideTag = ({ isPut }: { isPut: boolean }) => (
  <span className={`pf-tag${isPut ? "" : " pf-call"}`}>{isPut ? "Put" : "Call"}</span>
);

export const Badge = ({ waiting = false, children }: { waiting?: boolean; children: ReactNode }) => (
  <span className={`pf-badge${waiting ? " pf-waiting" : ""}`}>{children}</span>
);

const LINES = Array.from(
  { length: 20 },
  (_, i) => `M-10 ${122 + i * 3}C80 ${125 - i * 3} 120 ${3 + i * 6} 168 ${22 + i * 4}S210 ${100 - i * 4} 270 ${22 + i * 3}`,
).join("");

/** The engraved lines behind a premium and at the head of a receipt. */
export const LineArt = () => (
  <svg className="pf-art" viewBox="0 0 250 120" fill="none" aria-hidden="true">
    <path d={LINES} />
  </svg>
);
