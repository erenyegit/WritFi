/**
 * One set of formatters with an explicit locale. Browser defaults would render
 * "0,001" for a Turkish or German visitor and "0.001" for everyone else, which
 * is how a size gets misread.
 */

const LOCALE = "en-US";

export const fmtUsd = (v: number, digits = 2) =>
  v.toLocaleString(LOCALE, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });

/** Whole dollars for strikes and spot headlines: "$82,500". */
export const fmtUsd0 = (v: number) => fmtUsd(v, 0);

/** USDC scaled 1e6 -> "1,234.56". Currency is named by the caller. */
export const fmtUsdcAmount = (v: bigint) =>
  (Number(v) / 1e6).toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Decimals a small amount of USDC (1e6, positive) needs to be more than "0.00". */
const usdcDigits = (v: bigint) => (v >= 100_000n ? 2 : v >= 100n ? 4 : 6);

/** USDC (1e6) cut, not rounded, to `max` decimals: an amount to be paid never reads higher than it is. */
const cutUsdc = (v: bigint, min: number, max: number) => {
  const step = 10n ** BigInt(6 - max);
  return (Number((v / step) * step) / 1e6).toLocaleString(LOCALE, { minimumFractionDigits: min, maximumFractionDigits: max });
};

/**
 * A premium in USDC (1e6): two decimals, or up to four below 0.10 USDC, so a
 * short test position's premium (0.0054) does not read as "0.00", and six for
 * the few that four would still show as nothing.
 */
export const fmtPremium = (v: bigint) => cutUsdc(v, 2, usdcDigits(v));

/** A loss in USDC (1e6, positive), rounded up: never shown smaller than it is. */
export function fmtLoss(v: bigint) {
  const digits = usdcDigits(v);
  const step = 10n ** BigInt(6 - digits);
  return cutUsdc(((v + step - 1n) / step) * step, 2, digits);
}

/** Better or worse, USDC (1e6): "+5.09", "−19.91", "0.00". */
export const fmtVersus = (v: bigint) => (v < 0n ? `−${fmtLoss(-v)}` : v > 0n ? `+${fmtPremium(v)}` : "0.00");

/** What was really paid, to all six decimals USDC has, without the zeros after them: "5.090312", "0.0432", "5.00". */
export const fmtUsdcExact = (v: bigint) => cutUsdc(v, 2, 6);

/**
 * Two premiums (USDC 1e6) written so they can be told apart: as fmtPremium
 * writes them, the way the rest of the ticket shows them, or with more decimals
 * (up to six) when that would show two different amounts the same. With two
 * decimals 0.0135 and 0.0154 both read "0.01".
 */
export function fmtUsdcPair(a: bigint, b: bigint): [string, string] {
  const pair: [string, string] = [fmtPremium(a), fmtPremium(b)];
  for (let digits = 3; pair[0] === pair[1] && a !== b && digits <= 6; digits++) {
    pair[0] = cutUsdc(a, digits, digits);
    pair[1] = cutUsdc(b, digits, digits);
  }
  return pair;
}

/** Price scaled 1e8 -> "$65,000" (or with cents when it has them). */
export const fmtPrice8 = (v: bigint, digits?: number) => {
  const usd = Number(v) / 1e8;
  return fmtUsd(usd, digits ?? (Number.isInteger(usd) ? 0 : 2));
};

/** BTC amount -> "0.0125" with no trailing zeros and at most 8 places. */
export const fmtBtc = (btc: number) =>
  btc.toLocaleString(LOCALE, { minimumFractionDigits: 0, maximumFractionDigits: 8 });

/** BTC scaled 1e8 -> "0.0125". */
export const fmtBtc8 = (v: bigint) => fmtBtc(Number(v) / 1e8);

export const fmtPct = (v: number, digits = 1) =>
  `${v.toLocaleString(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;

/** Signed distance from spot: "−2.5%" / "+4.0%". */
export const fmtDistance = (strike: number, spot: number) => {
  const d = ((strike - spot) / spot) * 100;
  const s = Math.abs(d).toLocaleString(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${d < 0 ? "−" : "+"}${s}%`;
};

const dateParts = (ts: number, timeZone: string) =>
  new Intl.DateTimeFormat(LOCALE, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).formatToParts(new Date(ts * 1000));

const part = (parts: Intl.DateTimeFormatPart[], type: string) =>
  parts.find((p) => p.type === type)?.value ?? "";

/** "Fri 26 Sep". */
export const fmtDay = (ts: number) => {
  const p = dateParts(ts, "UTC");
  return `${part(p, "weekday")} ${part(p, "day")} ${part(p, "month")}`;
};

/** "08:00 UTC". */
export const fmtTimeUtc = (ts: number) => {
  const p = dateParts(ts, "UTC");
  return `${part(p, "hour")}:${part(p, "minute")} UTC`;
};

/** "17:00 KST". Most GIWA users read Korean time first. */
export const fmtTimeKst = (ts: number) => {
  const p = dateParts(ts, "Asia/Seoul");
  return `${part(p, "hour")}:${part(p, "minute")} KST`;
};

/** "Fri 26 Sep, 08:00 UTC". */
export const fmtDateTime = (ts: number | bigint) => `${fmtDay(Number(ts))}, ${fmtTimeUtc(Number(ts))}`;

/** "in 1d 4h" / "in 35m" / "2h ago". */
export function fmtRelative(ts: number, now: number) {
  const d = ts - now;
  const a = Math.abs(d);
  const days = Math.floor(a / 86_400);
  const hours = Math.floor((a % 86_400) / 3600);
  const mins = Math.max(1, Math.floor((a % 3600) / 60));
  const body = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${Math.floor((a % 3600) / 60)}m` : `${mins}m`;
  return d >= 0 ? `in ${body}` : `${body} ago`;
}

/**
 * How long ago something was read: "just now" / "3m ago". A price fetched this
 * second can carry a time slightly ahead of this device's clock, and that is
 * not "in 1m".
 */
export const fmtAge = (ts: number, now: number) => (now - ts < 60 ? "just now" : fmtRelative(ts, now));

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
