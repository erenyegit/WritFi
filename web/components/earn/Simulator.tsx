"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { chartX, effectivePrice, parseScenario, tradesAt, versusHolding, type Terms } from "@/lib/earnScenario";
import { fmtBtc8, fmtPremium, fmtUsd0, fmtUsdcExact, fmtVersus } from "@/lib/format";

import { Icon } from "./icons";

const HEIGHT = 92;
const TOP = 13;
/** The least room between two labels under the chart, px. */
const GAP = 8;

/**
 * "What if BTC ends at": the position at any price at expiry, next to simply
 * holding what it locks. Every figure comes from the ticket's own terms, the
 * signed quote's once there is one.
 */
export function Simulator({
  terms,
  firm,
  isPut,
  strike,
  spot,
  price,
  range,
  onPrice,
  inputRef,
}: {
  /** Null while there is no amount to compute with. */
  terms: Terms | null;
  firm: boolean;
  isPut: boolean;
  strike: number;
  spot: number;
  price: number;
  range: { low: number; high: number; step: number };
  onPrice: (price: number) => void;
  inputRef: React.RefObject<HTMLInputElement>;
}) {
  const id = useId();
  /** What is being typed; null shows the price. */
  const [typed, setTyped] = useState<string | null>(null);
  const invalid = typed !== null && parseScenario(typed, range) === null;
  const set = (p: number) => {
    setTyped(null);
    onPrice(Math.min(range.high, Math.max(range.low, Math.round(p))));
  };
  // A price set from elsewhere (the example above the button) replaces what was left typed here.
  useEffect(() => {
    if (document.activeElement !== inputRef.current) setTyped(null);
  }, [price, inputRef]);

  const box = useRef<HTMLDivElement>(null);
  const [{ width, height }, setSize] = useState({ width: 400, height: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize({ width: Math.max(210, el.clientWidth), height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /**
   * The target's label sits under its line on the chart, kept inside the axis.
   * An end label it would run into steps aside: the line says where it is, the
   * end only names the scale.
   */
  const axis = useRef<HTMLDivElement>(null);
  const drawn = !!terms && !invalid;
  const [label, setLabel] = useState<{ left: number; low: boolean; high: boolean } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const [low, target, high] = Array.from(axis.current?.children ?? []) as HTMLElement[];
      if (!target) return;
      const half = target.offsetWidth / 2;
      // The drawing is fitted to the height it is given, about its middle.
      const scale = Math.min(1, (box.current?.querySelector("svg")?.getBoundingClientRect().height ?? HEIGHT) / HEIGHT);
      const line = width / 2 + (chartX(strike, range, width) - width / 2) * scale;
      const left = Math.min(width - 2 * half, Math.max(0, line - half));
      setLabel({ left, low: left >= low.offsetWidth + GAP, high: left + 2 * half <= width - high.offsetWidth - GAP });
    };
    place();
    // Its own font can arrive after the first drawing, and is wider than the fallback.
    let live = true;
    document.fonts?.ready.then(() => live && place());
    return () => {
      live = false;
    };
  }, [strike, range.low, range.high, width, height, drawn]); // eslint-disable-line react-hooks/exhaustive-deps

  const token = isPut ? "USDC" : "BTC";
  const shown = drawn ? terms : null;
  const diff = shown ? versusHolding(shown, price) : null;
  const traded = shown ? tradesAt(shown, price) : false;
  const btc = shown ? `${fmtBtc8(shown.sats)} BTC` : "";
  const cash = shown ? `${fmtUsdcExact(shown.notional)} USDC` : "";
  const short = (v: number) => (v % 1000 === 0 ? `$${v / 1000}k` : fmtUsd0(v));

  return (
    <section className="earn-sheet earn-simulator" aria-label="Explore expiry scenarios">
      <div className="earn-row">
        <h2>What if BTC ends at</h2>
        <div className="earn-end-field">
          <label htmlFor={`${id}p`}>$</label>
          <input
            ref={inputRef}
            id={`${id}p`}
            className="earn-at-price"
            inputMode="numeric"
            autoComplete="off"
            maxLength={14}
            aria-label="BTC price at expiry in dollars"
            aria-invalid={invalid}
            aria-describedby={invalid ? `${id}e` : undefined}
            title={`Set a price between ${fmtUsd0(range.low)} and ${fmtUsd0(range.high)}`}
            value={typed ?? price.toLocaleString("en-US")}
            onFocus={(e) => {
              setTyped(String(price));
              const field = e.currentTarget;
              requestAnimationFrame(() => field.select());
            }}
            onChange={(e) => {
              setTyped(e.target.value);
              const p = parseScenario(e.target.value, range);
              if (p !== null) onPrice(p);
            }}
            onBlur={() => !invalid && setTyped(null)}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </div>
        <b className="earn-qmark">?</b>
        <button
          type="button"
          className="earn-icon"
          aria-label="Reset to the current BTC price"
          title="Reset to the current BTC price"
          onClick={() => set(spot)}
        >
          <Icon name="reset" />
        </button>
      </div>
      {invalid && (
        <div id={`${id}e`} className="earn-price-error" role="alert">
          Enter a whole dollar amount from {fmtUsd0(range.low)} to {fmtUsd0(range.high)}.
        </div>
      )}
      <div className="earn-sim-content">
        <div className="earn-figure">
          <div className="earn-graph" ref={box}>
            {shown ? (
              <Plot terms={shown} price={price} range={range} width={width} />
            ) : (
              <span className="earn-sub">
                {invalid ? "Adjust the expiry price or reset it." : "Enter an amount to see the outcome."}
              </span>
            )}
          </div>
          <input
            className="earn-drag"
            type="range"
            min={range.low}
            max={range.high}
            step={1}
            value={price}
            disabled={!shown}
            aria-label="Simulated BTC price at expiry"
            aria-valuetext={`${fmtUsd0(price)} at expiry`}
            onChange={(e) => set(Number(e.target.value))}
          />
          <div className="earn-axis" ref={axis}>
            <span data-hidden={label?.low === false}>{short(range.low)}</span>
            <button
              type="button"
              className="earn-link"
              style={{ left: label?.left }}
              title={`Simulate exactly ${fmtUsd0(strike)}`}
              onClick={() => set(strike)}
            >
              Target {fmtUsd0(strike)}
            </button>
            <span data-hidden={label?.high === false}>{short(range.high)}</span>
          </div>
        </div>
        <div className="earn-sim-answer">
          <small>Compared with holding {token}</small>
          {shown && diff !== null ? (
            <>
              <b className={diff < 0n ? "earn-neg" : diff > 0n ? "earn-pos" : undefined}>
                {firm ? "" : "≈ "}
                {fmtVersus(diff)} USDC
              </b>
              <p>
                {traded ? (isPut ? `You buy ${btc}` : `You receive ${cash}`) : `You get ${isPut ? cash : btc} back`}. The{" "}
                {firm ? "" : "≈"}
                {fmtPremium(shown.premium)} USDC premium is included in the comparison.
              </p>
            </>
          ) : (
            <b>—</b>
          )}
        </div>
      </div>
    </section>
  );
}

function Plot({
  terms,
  price,
  range: { low, high },
  width,
}: {
  terms: Terms;
  price: number;
  range: { low: number; high: number };
  width: number;
}) {
  const wash = useId();
  const { isPut, strike } = terms;
  const x = (p: number) => chartX(p, { low, high }, width);
  // The far end of the losing side sits at the bottom of the picture.
  const depth = isPut ? strike - low : high - strike;
  const y = (p: number) => TOP + (Math.max(0, isPut ? strike - p : p - strike) / depth) * 64;
  const line = `M${x(low)} ${y(low)} L${x(strike)} ${TOP} L${x(high)} ${y(high)}`;
  const even = y(effectivePrice(terms, 2) ?? strike);
  // A tick for every fifth of a labelled step, longer on the step itself.
  const major = high - low > 60_000 ? 10_000 : high - low > 12_000 ? 5_000 : 1_000;
  const minor = major / 5;
  const ticks = [];
  for (let p = Math.ceil(low / minor) * minor; p <= high; p += minor) {
    ticks.push(`M${x(p)} 90v-${p % major === 0 ? 6 : 3}`);
  }
  return (
    <svg className="earn-i" viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true">
      <defs>
        <linearGradient id={wash} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="var(--accent)" stopOpacity=".14" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${x(high)} 84 H8 Z`} fill={`url(#${wash})`} />
      <path d={`M8 ${even} H${x(high)}`} stroke="var(--quiet)" strokeDasharray="3 4" strokeWidth="1" />
      <path d={`M${x(strike)} 5V82`} stroke="var(--tick)" strokeDasharray="3 4" strokeWidth="1" />
      <path d={line} fill="none" stroke="var(--accent)" strokeWidth="2.4" />
      <circle cx={x(strike)} cy={TOP} r="3.4" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" />
      <path d={ticks.join("")} stroke="var(--quiet)" strokeWidth="1" />
      <path d={`M${x(price)} 4v78`} stroke="var(--text)" opacity=".6" strokeWidth="1.1" />
      <circle cx={x(price)} cy={y(price)} r="10" fill="var(--accent)" fillOpacity=".13" />
      <circle cx={x(price)} cy={y(price)} r="5.6" stroke="var(--surface)" fill="var(--accent)" strokeWidth="2" />
    </svg>
  );
}
