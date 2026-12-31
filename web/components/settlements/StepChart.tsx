"use client";

import { useId, useState } from "react";

import { localDay, localTime } from "@/lib/earnDates";
import { DAY } from "@/lib/expiry";
import { tickEvery } from "@/lib/settlements";
import { useSize } from "@/lib/useSize";

const TOP = 12;
const FOOT = 28;

/**
 * How many positions were settled by when, as the chain has it: a line that
 * rises only at recorded moments and stays level in between.
 */
export function StepChart({
  steps,
  total,
  expiry,
  until,
}: {
  steps: [number, number][];
  total: number;
  expiry: number;
  /** While it is still settling: up to when the chain has been read. */
  until: number | null;
}) {
  const id = useId();
  const [box, { width, height }] = useSize<HTMLDivElement>();
  /** Seconds after the expiry that are looked at. */
  const [seen, setSeen] = useState<number | null>(null);

  const [lastAt, lastN] = steps[steps.length - 1];
  const end = Math.max(1, (until ?? lastAt) - expiry);
  const every = tickEvery(end);
  const horizon = until === null ? end : Math.ceil((end + every / 2) / every) * every;
  const small = width < 430;
  const left = small ? 33 : 41;
  const right = width - 10;
  const floor = height - FOOT;
  const x = (t: number) => left + ((right - left) * t) / horizon;
  const y = (n: number) => floor - ((floor - TOP) * n) / total;

  const line = `M${left} ${floor}${steps.map(([at, n]) => `H${x(at - expiry)}V${y(n)}`).join("")}H${x(end)}`;
  const area = `${line}V${floor}Z`;
  // The last mark is the end itself; the ones before it leave it room.
  const ticks = [0];
  for (let t = every; t < horizon; t += every) {
    if (x(t) - x(ticks[ticks.length - 1]) >= 50 && right - x(t) >= (until === null ? 84 : 56)) ticks.push(t);
  }
  ticks.push(horizon);
  const mark = (t: number) => {
    const at = expiry + t;
    if (every >= DAY) return localDay(at).replace(/^\w+, /, "");
    return localTime(at, until === null && t === horizon && at % 60 !== 0);
  };

  const settledBy = (t: number) => steps.reduce((n, step) => (step[0] - expiry <= t ? step[1] : n), 0);
  /** The recorded moment at or before `t`, or the end of what was read. */
  const momentAt = (t: number) => (t >= end ? end : steps.reduce((m, step) => (step[0] - expiry <= t ? step[0] - expiry : m), 0));
  const say = (t: number) =>
    `${end >= DAY ? `${localDay(expiry + t)}, ` : ""}${localTime(expiry + t, true)} local · ${settledBy(t).toLocaleString("en-US")} settled`;
  const at = seen === null ? null : momentAt(seen);

  return (
    <div className="st-plot" ref={box}>
      {width > 0 && (
        <>
          <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
            <defs>
              <pattern id={`${id}hatch`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(32)">
                <path d="M0 0V7" stroke="var(--lime)" strokeWidth="2" opacity=".43" />
              </pattern>
            </defs>
            <path
              d={[1, 2, 3, 4].map((i) => `M${left} ${y((total * i) / 4)}H${right}`).join("") + ticks.map((t) => `M${x(t)} ${TOP}V${floor}`).join("")}
              stroke="var(--grid)"
              strokeDasharray="3 4"
            />
            <path d={`M${left} ${floor}H${right}${ticks.map((t) => `M${x(t)} ${floor}v4`).join("")}`} stroke="var(--wire)" />
            {[0, 50, 100].map((share) => (
              <text key={share} x={left - 7} y={y((total * share) / 100) + 4} textAnchor="end" fontSize={small ? 10 : 11}>
                {share}%
              </text>
            ))}
            {ticks.map((t, i) => (
              <text
                key={t}
                x={x(t)}
                y={height - 6}
                textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                fontSize={small ? 11 : 12}
              >
                {mark(t)}
              </text>
            ))}
            <path d={area} fill="var(--lime)" opacity=".085" />
            <path d={area} fill={`url(#${id}hatch)`} />
            <path d={line} stroke="var(--lime)" strokeWidth="3" strokeLinejoin="round" />
            <circle cx={x(end)} cy={y(lastN)} r="9" fill="var(--lime)" opacity=".2" />
            <circle cx={x(end)} cy={y(lastN)} r="5" fill="var(--lime)" stroke="var(--sky)" strokeWidth="2" />
            {at !== null && (
              <>
                <path d={`M${x(at)} ${TOP}V${floor}`} stroke="#fff" strokeDasharray="3 3" />
                <circle cx={x(at)} cy={y(settledBy(at))} r="5" fill="#fff" stroke="var(--sky)" strokeWidth="2" />
              </>
            )}
          </svg>
          <input
            type="range"
            aria-label="Positions settled over time"
            aria-valuetext={say(at ?? end)}
            min={0}
            max={end}
            step={1}
            style={{ left, width: x(end) - left }}
            value={seen ?? end}
            onChange={(e) => setSeen(Number(e.target.value))}
            onFocus={() => setSeen(end)}
            onBlur={() => setSeen(null)}
            onKeyDown={(e) => {
              // From one recorded moment to the next; a second at a time would take all day.
              const way = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
              if (!way) return;
              e.preventDefault();
              const moments = [0, ...steps.map(([s]) => s - expiry), end];
              const now = at ?? end;
              setSeen((way < 0 ? moments.reverse().find((m) => m < now) : moments.find((m) => m > now)) ?? now);
            }}
            onPointerMove={(e) => {
              if (e.pointerType !== "mouse" || e.buttons) return;
              const r = e.currentTarget.getBoundingClientRect();
              setSeen(Math.round((end * Math.min(r.width, Math.max(0, e.clientX - r.left))) / r.width));
            }}
            onPointerLeave={(e) => document.activeElement !== e.currentTarget && setSeen(null)}
          />
          {at !== null && (
            <output className="st-seen" style={{ left: Math.min(width - 105, Math.max(105, x(at))), top: y(settledBy(at)) < 48 ? y(settledBy(at)) + 12 : y(settledBy(at)) - 40 }}>
              {say(at)}
            </output>
          )}
        </>
      )}
    </div>
  );
}
