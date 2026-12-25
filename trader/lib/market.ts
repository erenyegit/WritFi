/**
 * Which market data the terminal may call current: tickers by their age, the
 * order book and the trades by which answer came last. No React, so
 * `node --test` runs it (market.test.ts).
 */
import { FRESHNESS } from "../../matcher/shared/pricing.ts";

/** Past this many seconds the index, or a ticker without a newer answer, is not shown as current: the matcher's own limit for a mark. */
export const QUOTE_MAX_AGE = FRESHNESS.indexMaxAgeSec;

type Ticker = { instrument_name: string; timestamp?: number; index_time?: number; index_price: number | null; mark_status: string };
/** A ticker with the round that asked for it and this browser's time (ms) when it arrived. */
export type Held<T> = T & { round: number; received: number };

/** The answers to a round of ticker reads, laid over what is held. A slow answer to an earlier round never replaces a later one. */
export function mergeTickers<T extends Ticker>(prev: Record<string, Held<T>>, answers: (Held<T> | null)[]): Record<string, Held<T>> {
  const next = { ...prev };
  for (const a of answers) if (a && !((next[a.instrument_name]?.round ?? -1) > a.round)) next[a.instrument_name] = a;
  return next;
}

/** The ticker's answer is recent: its quotes can be shown and used as current. */
export const quoteFresh = (t: Held<Ticker> | undefined, nowMs: number) => !!t && nowMs - t.received <= QUOTE_MAX_AGE * 1000;

/**
 * The BTC index of the ticker is recent. Its age when the matcher answered
 * comes from the matcher's own clock, the time since from this browser's, so a
 * wrong clock here does not make a live index look old. An older matcher
 * without these times is judged by its mark status.
 */
export function indexFresh(t: Held<Ticker> | undefined, nowMs: number): boolean {
  if (!t || t.index_price == null || t.mark_status === "index_stale" || !quoteFresh(t, nowMs)) return false;
  if (!t.timestamp || !t.index_time) return true;
  return t.timestamp / 1000 - t.index_time + Math.max(0, nowMs - t.received) / 1000 <= QUOTE_MAX_AGE;
}

const MARK_TEXT: Record<string, string> = {
  ok: "Mark valid",
  index_stale: "BTC index not updated",
  iv_stale: "Volatility not updated",
  iv_model: "No market volatility",
  unavailable: "No mark",
};
/** The matcher's mark status in words. */
export const markText = (status: string | undefined) => (status == null ? "Waiting" : (MARK_TEXT[status] ?? status));

/**
 * Chooses between the order book pushed on the live socket and one read over
 * HTTP. Every push is a full book and the socket keeps their order, so a push
 * always counts. A read only fills in while nothing has been pushed since it
 * was asked for. publish_id is not compared: it starts again when the matcher
 * restarts, so a higher one is not a newer book.
 */
export class BookOrder {
  private pushes = 0;
  private reads = 0;
  private shown = 0;

  /** The socket delivered a book. */
  pushed() {
    this.pushes++;
  }

  /** A read is sent; the returned function says whether its answer may still be shown. */
  read(): () => boolean {
    const pushes = this.pushes;
    const seq = ++this.reads;
    return () => {
      if (pushes !== this.pushes || seq < this.shown) return false;
      this.shown = seq;
      return true;
    };
  }
}

type Leg = { lots: number; price: number };
export type MarketTrade = { fill_id: string; status: string; timestamp: number; legs: Leg[] };

/** Trades shown per contract, as many as the matcher's history returns. */
const TRADES_KEPT = 50;

/**
 * Recent trades with `more` added: one row set per fill, newest first. A fill
 * arrives when it is matched and again when the chain has decided it, and both
 * the socket and the history carry it. A confirmed fill keeps its executed
 * lots; a reverted one, and a leg that ended with no lots, never traded.
 */
export function mergeTrades<T extends MarketTrade>(shown: T[], more: T[]): T[] {
  const by = new Map(shown.map((t) => [t.fill_id, t]));
  for (const t of more) if (t.status !== "matched" || !by.has(t.fill_id)) by.set(t.fill_id, t);
  return [...by.values()]
    .map((t) => ({ ...t, legs: t.legs.filter((l) => l.lots > 0) }))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, TRADES_KEPT);
}

/** What the trades table shows: fills that traded or still may. */
export const shownTrades = <T extends MarketTrade>(trades: T[]) => trades.filter((t) => t.status !== "reverted" && t.legs.length > 0);
