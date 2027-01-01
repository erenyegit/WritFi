/** How the Earn page writes an expiry: the UTC day it settles on, and the visitor's own time next to it. */

import { fmtTimeUtc } from "./format";

const day = (ts: number, options: Intl.DateTimeFormatOptions, timeZone?: string) =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(new Date(ts * 1000));

/** "Jan 1", in UTC. */
export const shortDay = (ts: number) => day(ts, { month: "short", day: "numeric" }, "UTC");
/** "Fri, Jan 1", in UTC. */
export const weekDay = (ts: number) => day(ts, { weekday: "short", month: "short", day: "numeric" }, "UTC");
/** "Jan 1, 2027", in UTC. */
export const longDay = (ts: number) => day(ts, { month: "short", day: "numeric", year: "numeric" }, "UTC");
/** "Fri, Jan 1, 2027 · 08:00 UTC". */
export const utcStamp = (ts: number) =>
  `${day(ts, { weekday: "short", month: "short", day: "numeric", year: "numeric" }, "UTC")} · ${fmtTimeUtc(ts)}`;

/** "17:00", or "17:22:55" with seconds, on the visitor's clock. */
export const localTime = (ts: number, seconds = false) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: seconds ? "2-digit" : undefined,
    hourCycle: "h23",
  }).format(new Date(ts * 1000));

/** "Fri, Jan 1", on the visitor's calendar. */
export const localDay = (ts: number) => day(ts, { weekday: "short", month: "short", day: "numeric" });

/** "Fri, Jan 1, 2027 · 17:00 local". */
export const localStamp = (ts: number) =>
  `${day(ts, { weekday: "short", month: "short", day: "numeric", year: "numeric" })} · ${localTime(ts)} local`;

/** "17:00 local", with the day in front when it is not the UTC one. */
export function localShort(ts: number) {
  const here = localDay(ts);
  return `${here === weekDay(ts) ? "" : `${here} · `}${localTime(ts)} local`;
}

export const timeZoneName = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Local time";

/** "2027", or "2026–27" when the listed expiries span two years. */
export function yearsOf(expiries: number[]) {
  const years = [...new Set(expiries.map((e) => new Date(e * 1000).getUTCFullYear()))].sort();
  return years.length < 2 ? String(years[0] ?? "") : `${years[0]}–${String(years[years.length - 1]).slice(2)}`;
}

/** "5 days", rounded to whole days, or hours on the last one. */
export function daysLeft(ts: number, now: number) {
  const days = Math.round((ts - now) / 86_400);
  if (days < 1) {
    const hours = Math.max(1, Math.round((ts - now) / 3600));
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** The same for a narrow column: "8d", or "7h" on the last day. */
export const daysLeftShort = (ts: number, now: number) => daysLeft(ts, now).replace(/ (\w).*/, "$1");
