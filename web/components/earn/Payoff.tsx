"use client";

import { useId } from "react";

import { payoffAt, payoffPlot, type PayoffTerms } from "@/lib/payoff";

const PAD = 11;
const TOP = 31;
const FOOT = 29;
/** Room the price tag needs beside an end label. */
const NEAR = 65;

const usd = (v: number) =>
  `$${v.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;

/**
 * The result against the BTC price at expiry: lime where it beats holding the
 * collateral, coral and hatched where it does not, so the colour is never the
 * only sign. The page's own chart can be dragged and names its target outside
 * the drawing; the other places say what they need of it.
 */
export function Payoff({
  terms,
  price,
  range,
  width,
  height,
  dashed = false,
  still = false,
  named = false,
}: {
  terms: PayoffTerms;
  price: number;
  range: { low: number; high: number };
  width: number;
  height: number;
  /** Not a settlement: nothing of it has happened. */
  dashed?: boolean;
  /** A dot instead of the handle to drag. */
  still?: boolean;
  /** Writes the target over its line. */
  named?: boolean;
}) {
  const id = useId();
  const right = width - PAD;
  const floor = height - FOOT;
  const p = payoffPlot(terms, range, { left: PAD, right, top: TOP, bottom: floor - 5 });
  const line = `M${p.falling.x} ${p.falling.y} L${p.target} ${TOP} L${p.flat.x} ${p.flat.y}`;
  const area = `${line} V${p.zero} H${p.falling.x} Z`;
  const cx = p.x(price);
  const cy = p.y(payoffAt(terms, price));
  const compact = width < 470;
  const text = compact ? 11.5 : 12;
  const dash = dashed ? "9 7" : undefined;
  const ticks = Array.from({ length: (compact ? 6 : 12) + 1 }, (_, i) => PAD + (i * (right - PAD)) / (compact ? 6 : 12));
  const tag = usd(price);
  const tagWide = tag.length * 7.2 + 16;
  const tagX = Math.max(tagWide / 2, Math.min(width - tagWide / 2, cx));
  const dot = still ? 6 : compact ? 9 : 10;

  return (
    <svg className="desk-payoff" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <defs>
        <clipPath id={`${id}up`}>
          <rect width={width} height={Math.max(0, p.zero)} />
        </clipPath>
        <clipPath id={`${id}down`}>
          <rect y={p.zero} width={width} height={height} />
        </clipPath>
        <pattern
          id={`${id}hatch`}
          patternUnits="userSpaceOnUse"
          width="6"
          height="6"
          patternTransform={`rotate(${terms.isPut ? -30 : 30})`}
        >
          <path d="M0 0V6" stroke="var(--coral)" strokeOpacity=".67" strokeWidth="2.2" />
        </pattern>
      </defs>
      <path d={ticks.map((t) => `M${t} ${TOP - 9}V${floor}`).join("")} stroke="var(--grid)" strokeDasharray="2 4" />
      <path
        d={[1, 2, 3].map((i) => `M${PAD} ${TOP + ((floor - TOP) * i) / 4}H${right}`).join("")}
        stroke="var(--grid)"
        strokeDasharray="2 5"
      />
      <path d={`M${PAD} ${floor}H${right}${ticks.map((t) => `M${t} ${floor}v4`).join("")}`} stroke="var(--wire)" />
      <g clipPath={`url(#${id}down)`}>
        <path d={area} fill="var(--coral)" opacity=".12" />
        <path d={area} fill={`url(#${id}hatch)`} />
        <path d={line} stroke="var(--coral)" strokeWidth="3.5" strokeDasharray={dash} strokeLinejoin="round" />
      </g>
      <g clipPath={`url(#${id}up)`}>
        <path d={area} fill="var(--lime)" opacity=".23" />
        <path d={line} stroke="var(--lime)" strokeWidth="3.5" strokeDasharray={dash} strokeLinejoin="round" />
      </g>
      <path d={`M${PAD} ${p.zero}H${right}`} stroke="#ffffffa6" strokeDasharray="4 4" />
      <path d={`M${p.target} ${TOP + 8}V${floor}`} stroke="var(--lime)" strokeDasharray="3 4" />
      <circle cx={p.target} cy={TOP} r="5.3" fill="var(--lime)" />
      <circle cx={p.target} cy={TOP} r="2.2" fill="var(--sky)" />
      {named && (
        <text x={Math.min(width - 62, Math.max(62, p.target))} y="16" textAnchor="middle" fontSize={text} fill="var(--lime)">
          Target {usd(terms.strike)}
        </text>
      )}
      <text
        x={terms.isPut ? PAD : right}
        y={p.zero - 7}
        textAnchor={terms.isPut ? "start" : "end"}
        fontSize={text}
        fill="#fff"
        stroke="var(--sky)"
        strokeWidth="4"
        paintOrder="stroke"
      >
        0 USDC
      </text>
      <path d={`M${cx} ${cy + 8}V${floor + 5}`} stroke="#ffffffcd" strokeWidth="1.25" />
      <circle cx={cx} cy={cy} r={dot + 5} fill="#fff" fillOpacity=".2" />
      <circle cx={cx} cy={cy} r={dot + 1} fill="var(--sky)" />
      <circle cx={cx} cy={cy} r={dot} fill="#fff" />
      {still ? (
        <circle cx={cx} cy={cy} r="2.6" fill="var(--sky)" />
      ) : (
        <path
          d={`M${cx - 2} ${cy - 3}l-3 3 3 3M${cx + 2} ${cy - 3}l3 3-3 3`}
          stroke="var(--sky)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      <rect x={tagX - tagWide / 2} y={floor + 5} width={tagWide} height="23" rx="4" fill="#fff" />
      <text x={tagX} y={floor + 21} textAnchor="middle" fontSize="12" fill="#12276c">
        {tag}
      </text>
      {tagX > tagWide / 2 + NEAR && (
        <text x={PAD} y={floor + 21} fontSize={text} fill="var(--ghost)">
          {usd(range.low)}
        </text>
      )}
      {width - tagX > tagWide / 2 + NEAR && (
        <text x={right} y={floor + 21} textAnchor="end" fontSize={text} fill="var(--ghost)">
          {usd(range.high)}
        </text>
      )}
    </svg>
  );
}
