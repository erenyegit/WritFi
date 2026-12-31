"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { shortDay } from "@/lib/earnDates";
import { parseScenario, versusHolding, type Terms } from "@/lib/earnScenario";
import { fmtUsd0, fmtVersus } from "@/lib/format";

import { Icon } from "./icons";
import { Payoff } from "./Payoff";
import { drawn } from "./words";

/** Width of the target's label, halved: it stays inside the chart. */
const LABEL = 59;

/**
 * "What if BTC ends at": the position at any price at expiry, next to simply
 * holding what it locks. Every figure comes from the ticket's own terms, the
 * signed quote's once there is one, and nothing here changes that quote.
 */
export function Simulator({
  terms,
  firm,
  isPut,
  strike,
  expiry,
  spot,
  price,
  range,
  onPrice,
  onPreview,
}: {
  /** Null while there is no amount to compute with. */
  terms: Terms | null;
  firm: boolean;
  isPut: boolean;
  strike: number;
  expiry: number;
  spot: number;
  price: number;
  range: { low: number; high: number };
  onPrice: (price: number) => void;
  onPreview: () => void;
}) {
  const id = useId();
  /** What is being typed; null shows the price. */
  const [typed, setTyped] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const invalid = typed !== null && parseScenario(typed, range) === null;
  const set = (p: number) => {
    setTyped(null);
    onPrice(Math.min(range.high, Math.max(range.low, Math.round(p))));
  };
  // A price set from elsewhere (another side) replaces what was left typed here.
  useEffect(() => {
    if (document.activeElement !== field.current) setTyped(null);
  }, [price]);

  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const shown = invalid ? null : terms;
  const diff = shown ? versusHolding(shown, price) : null;
  const text = typed ?? price.toLocaleString("en-US");
  const targetX = 11 + ((strike - range.low) * (size.width - 22)) / (range.high - range.low);

  return (
    <section className="desk-chart" aria-label="Simulate BTC at expiry">
      <div className="desk-between desk-charttop">
        <div>
          <label className="desk-label" htmlFor={`${id}p`}>
            Simulated BTC · {shortDay(expiry)}
          </label>
          <div className="desk-row">
            <span className="desk-price">
              $
              <input
                ref={field}
                id={`${id}p`}
                inputMode="numeric"
                autoComplete="off"
                maxLength={14}
                style={{ width: `${Math.max(3, text.length * 0.86)}ch` }}
                aria-invalid={invalid}
                aria-describedby={invalid ? `${id}e` : undefined}
                title={`Set a price between ${fmtUsd0(range.low)} and ${fmtUsd0(range.high)}`}
                value={text}
                onFocus={(e) => {
                  setTyped(String(price));
                  const el = e.currentTarget;
                  requestAnimationFrame(() => el.select());
                }}
                onChange={(e) => {
                  setTyped(e.target.value);
                  const p = parseScenario(e.target.value, range);
                  if (p !== null) onPrice(p);
                }}
                onBlur={() => !invalid && setTyped(null)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") setTyped(null);
                }}
              />
            </span>
            <button
              type="button"
              className="desk-reset"
              aria-label="Reset to the current BTC price"
              title="Reset to the current BTC price"
              onClick={() => set(spot)}
            >
              <Icon name="reset" small />
            </button>
          </div>
        </div>
        <div className="desk-result">
          <span className="desk-label">
            vs holding {isPut ? "USDC" : "BTC"}
            <span className="desk-wide"> · incl. premium</span>
          </span>
          <strong className={diff === null ? undefined : diff < 0n ? "desk-down" : diff > 0n ? "desk-up" : undefined}>
            {diff === null ? (
              "—"
            ) : (
              <>
                {firm ? "" : "≈ "}
                {fmtVersus(diff)} <span>USDC</span>
              </>
            )}
          </strong>
        </div>
      </div>
      {invalid && (
        <p id={`${id}e`} className="desk-price-error" role="alert">
          Enter a whole dollar amount from {fmtUsd0(range.low)} to {fmtUsd0(range.high)}.
        </p>
      )}
      <div className="desk-plot" ref={box}>
        {shown && size.width > 0 ? (
          <Payoff terms={drawn(shown)} price={price} range={range} width={size.width} height={size.height} />
        ) : (
          !shown && <p>{invalid ? "Adjust the price or reset it." : "Enter a position size to see the outcome."}</p>
        )}
        <input
          type="range"
          min={range.low}
          max={range.high}
          step={1}
          value={price}
          disabled={!shown}
          aria-label="Simulated BTC price at expiry"
          aria-valuetext={`${fmtUsd0(price)} at expiry${diff === null ? "" : `, ${fmtVersus(diff)} USDC compared with holding ${isPut ? "USDC" : "BTC"}`}`}
          onChange={(e) => set(Number(e.target.value))}
        />
        {shown && size.width > 0 && (
          <button
            type="button"
            className="desk-target"
            style={{ left: Math.max(LABEL, Math.min(size.width - LABEL, targetX)) }}
            title={`Simulate exactly ${fmtUsd0(strike)}`}
            onClick={() => set(strike)}
          >
            Target {fmtUsd0(strike)}
          </button>
        )}
      </div>
      <div className="desk-between desk-chartfoot">
        <span className="desk-row">
          <Icon name="slide" small />
          <span>
            Drag<span className="desk-wide"> the dot</span> to simulate
          </span>
        </span>
        <button type="button" disabled={!shown} onClick={onPreview}>
          <span>Preview simulation</span>
          <Icon name="arrow" small />
        </button>
      </div>
    </section>
  );
}
