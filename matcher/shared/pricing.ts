/**
 * Mark, implied-vol method and the session price band (leaf module).
 *
 * Units: prices in USDC per BTC, tick 1. Band coefficients and freshness
 * thresholds are starting assumptions for the isolated testnet prototype
 * ("öneri" in the design note).
 */

export const BAND = { floorMult: 0.5, capMult: 2, capWidthMult: 0.5, capIndexShare: 0.005 } as const;
export const FRESHNESS = { indexMaxAgeSec: 10, ivMaxAgeSec: 300 } as const;
const YEAR_SEC = 365 * 86_400;

export interface Band {
  floor: number;
  /** 0 when no session buy is possible in this series. */
  cap: number;
}

/** Session band around mark M with index I. */
export function bandFor(mark: number, index: number): Band {
  const floor = Math.max(1, Math.ceil(BAND.floorMult * mark - 1e-9));
  const width = Math.max(BAND.capWidthMult * mark, BAND.capIndexShare * index);
  const cap = Math.floor(Math.min(BAND.capMult * mark, mark + width) + 1e-9);
  return { floor, cap: cap >= 1 ? cap : 0 };
}

/** Does a fill at `price` stay on the safe side of the band for this side? */
export function withinBand(isBuy: boolean, price: number, band: Band): boolean {
  return isBuy ? band.cap >= 1 && price <= band.cap : price >= band.floor;
}

// ------------------------------------------------------------- Black-Scholes

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26 via erf.
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

/** Black-Scholes price (r = 0) in USDC per BTC. */
export function bsPrice(spot: number, strike: number, iv: number, tSec: number, isCall: boolean): number {
  const intrinsic = Math.max(0, isCall ? spot - strike : strike - spot);
  if (tSec <= 0 || iv <= 0) return intrinsic;
  const t = tSec / YEAR_SEC;
  const sd = iv * Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + 0.5 * sd * sd) / sd;
  const d2 = d1 - sd;
  const call = spot * normCdf(d1) - strike * normCdf(d2);
  return isCall ? call : call - spot + strike;
}

export function bsDelta(spot: number, strike: number, iv: number, tSec: number, isCall: boolean): number {
  if (tSec <= 0 || iv <= 0) return isCall ? (spot > strike ? 1 : 0) : spot < strike ? -1 : 0;
  const sd = iv * Math.sqrt(tSec / YEAR_SEC);
  const d1 = (Math.log(spot / strike) + 0.5 * sd * sd) / sd;
  return isCall ? normCdf(d1) : normCdf(d1) - 1;
}

// --------------------------------------------------------------- IV method

export interface Smile {
  /** Unix seconds, 08:00 UTC. */
  expiry: number;
  /** Where the smile came from; a local fixture is never market data. */
  origin?: "deribit" | "local_fixture";
  /** Sorted by strike. */
  points: { strike: number; iv: number }[];
  /** Deribit's own timestamp for this smile, unix seconds. */
  sourceTime: number;
}

export type IvOrigin = "deribit" | "local_fixture";
export type IvMethod = "exact" | "interpolated" | "front";
export type IvSource = `${IvOrigin}_${IvMethod}` | "model";

export interface IvResult {
  iv: number;
  source: IvSource;
  expiries: number[];
  /** Oldest Deribit timestamp among the smiles used; 0 for model. */
  sourceTime: number;
  strikeExtrapolated: boolean;
}

const MODEL_IV = 0.6;

function smileIv(s: Smile, strike: number): { iv: number; extrapolated: boolean } {
  const p = s.points;
  if (strike <= p[0].strike) return { iv: p[0].iv, extrapolated: strike < p[0].strike };
  const last = p[p.length - 1];
  if (strike >= last.strike) return { iv: last.iv, extrapolated: strike > last.strike };
  let i = 1;
  while (p[i].strike < strike) i++;
  const a = p[i - 1];
  const b = p[i];
  const t = (Math.log(strike) - Math.log(a.strike)) / (Math.log(b.strike) - Math.log(a.strike));
  return { iv: a.iv + t * (b.iv - a.iv), extrapolated: false };
}

/**
 * Per-instrument IV: exact Deribit expiry, total-variance interpolation
 * between two, front extrapolation (sigma of the nearest valid expiry) before
 * the first, or `model` when no market smile applies. A model result is never
 * reported as a market source.
 */
export function ivFor(smiles: Smile[] | null, expiry: number, strike: number, now: number): IvResult {
  const model: IvResult = { iv: MODEL_IV, source: "model", expiries: [], sourceTime: 0, strikeExtrapolated: false };
  if (!smiles) return model;
  const valid = smiles.filter((s) => s.points.length >= 3 && s.expiry > now).sort((a, b) => a.expiry - b.expiry);
  if (valid.length === 0) return model;
  const origin: IvOrigin = valid[0].origin ?? "deribit";
  const exact = valid.find((s) => s.expiry === expiry);
  if (exact) {
    const r = smileIv(exact, strike);
    return { iv: r.iv, source: `${origin}_exact`, expiries: [exact.expiry], sourceTime: exact.sourceTime, strikeExtrapolated: r.extrapolated };
  }
  const first = valid[0];
  if (expiry < first.expiry) {
    const r = smileIv(first, strike);
    return { iv: r.iv, source: `${origin}_front`, expiries: [first.expiry], sourceTime: first.sourceTime, strikeExtrapolated: r.extrapolated };
  }
  const before = [...valid].reverse().find((s) => s.expiry < expiry);
  const after = valid.find((s) => s.expiry > expiry);
  if (!before || !after) return model;
  const a = smileIv(before, strike);
  const b = smileIv(after, strike);
  const t1 = (before.expiry - now) / YEAR_SEC;
  const t2 = (after.expiry - now) / YEAR_SEC;
  const t = (expiry - now) / YEAR_SEC;
  const w1 = a.iv * a.iv * t1;
  const w2 = b.iv * b.iv * t2;
  const w = w1 + ((w2 - w1) * (t - t1)) / (t2 - t1);
  if (!(w > 0)) return model;
  return {
    iv: Math.sqrt(w / t),
    source: `${origin}_interpolated`,
    expiries: [before.expiry, after.expiry],
    sourceTime: Math.min(before.sourceTime, after.sourceTime),
    strikeExtrapolated: a.extrapolated || b.extrapolated,
  };
}

export type MarkStatus = "ok" | "index_stale" | "iv_stale" | "iv_model" | "unavailable";

export interface MarkView {
  mark: number | null;
  status: MarkStatus;
  index: number | null;
  indexTime: number;
  iv: IvResult | null;
  band: Band | null;
}

export function markStatus(now: number, indexTime: number, index: number | null, iv: IvResult | null): MarkStatus {
  if (index == null || !iv) return "unavailable";
  if (now - indexTime > FRESHNESS.indexMaxAgeSec) return "index_stale";
  if (iv.source === "model") return "iv_model";
  if (now - iv.sourceTime > FRESHNESS.ivMaxAgeSec) return "iv_stale";
  return "ok";
}

/** Parse Deribit's get_book_summary_by_currency rows into smiles. */
export function smilesFromDeribit(rows: { instrument_name: string; mark_iv?: number; creation_timestamp?: number }[]): Smile[] {
  const months: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  const by = new Map<number, { pts: Map<number, number>; ts: number }>();
  for (const row of rows) {
    const [, code, strikeText] = row.instrument_name.split("-");
    const m = code?.match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
    if (!m || months[m[2]] === undefined) continue;
    const expiry = Date.UTC(2000 + Number(m[3]), months[m[2]], Number(m[1]), 8) / 1000;
    const strike = Number(strikeText);
    const iv = Number(row.mark_iv) / 100;
    if (!Number.isFinite(strike) || !(iv > 0.05 && iv < 5)) continue;
    const e = by.get(expiry) ?? { pts: new Map(), ts: Number.POSITIVE_INFINITY };
    e.pts.set(strike, iv);
    const ts = row.creation_timestamp ? Math.floor(row.creation_timestamp / 1000) : 0;
    e.ts = Math.min(e.ts, ts);
    by.set(expiry, e);
  }
  return [...by.entries()]
    .map(([expiry, e]) => ({
      expiry,
      origin: "deribit" as const,
      points: [...e.pts.entries()].sort(([a], [b]) => a - b).map(([strike, iv]) => ({ strike, iv })),
      sourceTime: Number.isFinite(e.ts) ? e.ts : 0,
    }))
    .sort((a, b) => a.expiry - b.expiry);
}

/**
 * Local-only synthetic smiles (anvil runs where Deribit is unreachable):
 * 08:00 UTC dailies for a week and Fridays for eight weeks, a mild smile
 * around `spot`, stamped `now`. Labelled `local_fixture`; never market data.
 */
export function localFixtureSmiles(spot: number, now: number): Smile[] {
  const out: Smile[] = [];
  const day = 86_400;
  const first = Math.floor(now / day) * day + 8 * 3600;
  const expiries = new Set<number>();
  for (let i = 0; i <= 7; i++) expiries.add(first + i * day);
  for (let i = 0; i < 8 * 7; i++) {
    const t = first + i * day;
    if (new Date(t * 1000).getUTCDay() === 5) expiries.add(t);
  }
  const atm = Math.round(spot / 1000) * 1000;
  for (const e of [...expiries].filter((x) => x > now).sort((a, b) => a - b)) {
    const years = (e - now) / (365 * day);
    const base = 0.48 + 0.04 * Math.min(1, years * 4);
    const points: { strike: number; iv: number }[] = [];
    for (let k = atm - 20_000; k <= atm + 20_000; k += 1000) {
      if (k <= 0) continue;
      const m = Math.log(k / spot);
      points.push({ strike: k, iv: base + 0.9 * m * m - 0.05 * m });
    }
    out.push({ expiry: e, points, sourceTime: now, origin: "local_fixture" });
  }
  return out;
}
