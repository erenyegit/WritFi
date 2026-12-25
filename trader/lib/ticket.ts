/**
 * What the order in the ticket would lock, trade and leave behind. Plain
 * functions of the account's rows and the ticket's fields, no React, so
 * `node --test` runs them (ticket.test.ts).
 *
 * The matcher reserves for claims in order: fills waiting for the chain, then
 * resting orders, then the new order (Engine.reserveOf). Lots of a long that an
 * earlier sell already uses cover nothing for a new one, so the ticket counts
 * them the same way and never shows less collateral than will be reserved.
 */

import { fmtStamp } from "./format.ts";

type OpenOrder = { order_id: string; instrument_name: string; direction: string; amount_lots: number; filled_lots: number; pending_lots: number };
type OwnTrade = { order_id: string; instrument_name: string; direction: string; lots: number; status: string };

/**
 * Lots of the position in `name` that this account's own earlier orders on
 * `direction` do not use. Lots matched but not confirmed are used: the position
 * still includes them. Resting sells use lots of a long, because the matcher
 * counts them as covered by it; resting buys hold cash instead, so they use
 * none of a short. An IOC that matched is no longer among the open orders, so
 * its pending lots come from the trades; where both lists show an order, the
 * larger number counts, since the two are not read at the same moment.
 */
export function freeLots(position: number, name: string, direction: "buy" | "sell", open: OpenOrder[], trades: OwnTrade[]): number {
  const held = direction === "sell" ? Math.max(0, position) : Math.max(0, -position);
  const pending = new Map<string, number>();
  for (const t of trades)
    if (t.instrument_name === name && t.direction === direction && t.status === "matched") pending.set(t.order_id, (pending.get(t.order_id) ?? 0) + t.lots);
  let used = 0;
  for (const o of open) {
    if (o.instrument_name !== name || o.direction !== direction) continue;
    if (direction === "sell") used += Math.max(0, o.amount_lots - o.filled_lots - o.pending_lots);
    pending.set(o.order_id, Math.max(pending.get(o.order_id) ?? 0, o.pending_lots));
  }
  for (const n of pending.values()) used += n;
  return Math.max(0, held - used);
}

export type TicketEffect = {
  /** Lots this order can trade at most: a reduce-only order stops at the lots it can close. */
  acts: number;
  /** Lots of the position it closes. */
  closes: number;
  /** Lots of a new position it opens. */
  opens: number;
  /** Collateral the matcher reserves for it, in tUSDC (never rounded down). */
  lock: number;
  /** Everything it takes from the spendable balance at its limit, in tUSDC: the premium of a buy, the collateral of a sell. */
  needs: number;
};

const cents = (v: number) => Math.ceil(Math.round(v * 1e6) / 1e4) / 100;

/**
 * `free` is freeLots for the ticket's side. When the account's rows are not
 * current it must be 0: the collateral shown is then the most this order can lock.
 */
export function ticketEffect(o: { side: "buy" | "sell"; lots: number; price: number; free: number; reduceOnly: boolean; collPerLot: number }): TicketEffect {
  const closes = Math.min(o.lots, o.free);
  const acts = o.reduceOnly ? closes : o.lots;
  const opens = acts - closes;
  if (o.side === "sell") {
    const lock = cents(opens * o.collPerLot);
    return { acts, closes, opens, lock, needs: lock };
  }
  // A reduce-only buy is paid from the collateral it releases; only a price above that needs cash.
  const perLot = o.reduceOnly ? Math.max(0, o.price / 100 - o.collPerLot) : o.price / 100;
  return { acts, closes, opens, lock: 0, needs: cents(acts * perLot) };
}

const DAY = 86_400;

/**
 * When a resting order placed at `now` ends at the latest, in seconds. The page
 * signs it for 24 h; the matcher also ends it with the session key that signed
 * it, and with trading in the contract. `session` null: no session yet, so its
 * end is not known.
 */
export function restingEnd(now: number, stop: number, session: number | null): { at: number; why: "day" | "session" | "stop" } {
  const ends = [
    { at: stop, why: "stop" as const },
    ...(session != null ? [{ at: session, why: "session" as const }] : []),
    { at: now + DAY, why: "day" as const },
  ];
  return ends.reduce((a, b) => (b.at < a.at ? b : a));
}

/** How long a GTC order rests, as the ticket and its toast say it. */
export function restingText(end: ReturnType<typeof restingEnd>): string {
  if (end.why === "day") return "for at most 24 h";
  return `until ${fmtStamp(end.at)} at the latest, when ${end.why === "session" ? "your session ends" : "trading stops"}`;
}
