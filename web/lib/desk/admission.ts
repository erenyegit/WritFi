/**
 * The maker's capacity, shared by every quote held against its book, and the
 * beta's per-wallet limit, kept between signing a quote and seeing its position
 * on chain. The two are separate: the capacity check covers every held quote
 * (the cohort's and, once the site is public, everyone's), so two writers are
 * never quoted the same room; the wallet limit applies only when one is given
 * (the cohort's maxOpen).
 *
 * A signed quote stays usable until its deadline, whatever this server does
 * afterwards, and an open ticket asks for a new one every few seconds. So the
 * limits are kept per nonce, not per question. Every beta quote to a wallet is
 * signed with one of that wallet's slot nonces, and the contract takes each
 * (maker, nonce) once: however many quotes a slot has signed, at most one of
 * them becomes a position. A refresh of the same question stays on its slot. A
 * new question gets a slot of its own while the wallet's open positions plus
 * its live slots are under the limit; at the limit it shares the wallet's
 * latest slot, so the new quote and the earlier ones exclude each other.
 *
 * Of the maker's book, a slot holds the most any one of its live quotes would
 * take: the collateral the maker reserves (BTC for a put, the USDC notional for
 * a call) and the USDC premium it pays out at once.
 *
 * Every check is made against one chain read: a block, its timestamp, and
 * everything read at that block. A quote counts until that block is past its
 * deadline, because until then it may still land and the read may not show it
 * yet. Once a block past the deadline has been read, the quote can no longer
 * land, and if it did land, the read shows it. The check and the hold run in one
 * synchronous step, so two requests in one process never pass on the same room.
 *
 * What this is not: a contract guarantee, or shared between processes. It lives
 * in this server's memory. gate.ts holds cohort quotes back after a restart
 * until every quote signed before it has run out; docs/BETA-RUNBOOK.md says why
 * the beta runs one process.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** What one quote takes from the maker's free book if it lands. */
export interface Need {
  /** BTC (1e8) the maker reserves: a put's size. */
  btc: bigint;
  /** USDC (1e6): the premium, plus a call's notional. */
  usdc: bigint;
}

export interface Ask extends Need {
  writer: string;
  maker: string;
  /** The question asked: side, strike, size and expiry. A refresh asks the same one. */
  ticket: string;
  /** The quote's deadline, unix seconds: it can land in any block up to then. */
  deadline: number;
}

/** One chain read, everything at the same block. */
export interface View {
  /** The block's timestamp, unix seconds. */
  at: number;
  makerUsdcFree: bigint;
  makerBtcFree: bigint;
  /** The writer's open positions. */
  writerOpen: number;
  /** Which of the writer's slot nonces (see noncesOf) are used. */
  used: ReadonlySet<bigint>;
}

export interface Limits {
  /** Never quote the maker below these. */
  floorUsdc: bigint;
  floorBtc: bigint;
  /**
   * Open positions plus live slots one wallet may have: the cohort's limit.
   * Without it (the public) only the capacity is checked: a refresh of the same
   * question stays on its slot, and a new question gets a slot of its own.
   */
  maxOpen?: number;
}

export interface Admission {
  /** This quote, to release if it cannot be signed after all. */
  id: number;
  /** The nonce to sign it with. */
  nonce: bigint;
}

export type Refusal = "capacity" | "wallet_limit";

export class AdmissionRefused extends Error {
  readonly reason: Refusal;
  constructor(message: string, reason: Refusal) {
    super(message);
    this.reason = reason;
  }
}

/** The chain read is too old to check against; a fresh one is needed. */
export class StaleView extends Error {}

/** A read older than this is not checked against. */
export const MAX_VIEW_AGE_S = 30;
/**
 * A quote is forgotten this long after its deadline. Longer than MAX_VIEW_AGE_S,
 * so every read a check still accepts is past the deadline of anything forgotten.
 */
export const FORGET_AFTER_S = 60;

interface Entry extends Need {
  id: number;
  ticket: string;
  deadline: number;
}

interface Slot {
  writer: string;
  maker: string;
  nonce: bigint;
  entries: Entry[];
  /** Timestamp of the earliest read that showed this nonce used. */
  usedAt?: number;
}

const slots: Slot[] = [];
let lastId = 0;

function forget(nowS: number) {
  for (let i = slots.length - 1; i >= 0; i--) {
    const s = slots[i];
    s.entries = s.entries.filter((e) => e.deadline + FORGET_AFTER_S >= nowS);
    if (!s.entries.length) slots.splice(i, 1);
  }
}

/** The most any one of the slot's quotes that can still land at this read would take; null if none can. */
function liveNeed(s: Slot, at: number): Need | null {
  let live = false;
  let btc = 0n;
  let usdc = 0n;
  for (const e of s.entries) {
    if (e.deadline < at) continue;
    live = true;
    if (e.btc > btc) btc = e.btc;
    if (e.usdc > usdc) usdc = e.usdc;
  }
  return live ? { btc, usdc } : null;
}

const max = (a: bigint, b: bigint) => (a > b ? a : b);

function walletLimit(maxOpen: number) {
  return new AdmissionRefused(
    maxOpen === 1
      ? "A beta wallet can have one position open at a time. Once yours has passed its fixing, settle it in Portfolio and try again."
      : `A beta wallet can have ${maxOpen} positions open at a time. Once one has passed its fixing, settle it in Portfolio and try again.`,
    "wallet_limit",
  );
}

/** The writer's slot nonces, for the next chain read to say which are used. */
export function noncesOf(writer: string, nowMs = Date.now()): { maker: string; nonce: bigint }[] {
  forget(Math.floor(nowMs / 1000));
  const w = writer.toLowerCase();
  return slots.filter((s) => s.writer === w).map((s) => ({ maker: s.maker, nonce: s.nonce }));
}

/**
 * Checks one quote against the read and everything held, picks the nonce to
 * sign it with, and holds it. Synchronous from start to finish. Throws
 * AdmissionRefused with a reason the writer can act on, or StaleView when the
 * read is too old to check against.
 */
export function admit(ask: Ask, view: View, limits: Limits, nowMs: number, newNonce: () => bigint): Admission {
  const nowS = Math.floor(nowMs / 1000);
  if (view.at < nowS - MAX_VIEW_AGE_S) throw new StaleView(`the chain read is ${nowS - view.at}s old`);
  forget(nowS);
  const writer = ask.writer.toLowerCase();
  const maker = ask.maker.toLowerCase();

  let heldBtc = 0n;
  let heldUsdc = 0n;
  const mine: { slot: Slot; need: Need }[] = [];
  for (const s of slots) {
    if (s.writer === writer && view.used.has(s.nonce)) {
      // Landed: its position is in this read, and its funds are out of the maker's free book.
      if (s.usedAt === undefined || view.at < s.usedAt) s.usedAt = view.at;
      continue;
    }
    // Landed by an earlier read, and this read is of a later block: already in the book.
    if (s.usedAt !== undefined && view.at > s.usedAt) continue;
    const need = liveNeed(s, view.at);
    if (!need) continue;
    if (s.writer === writer) mine.push({ slot: s, need });
    if (s.maker === maker) {
      heldBtc += need.btc;
      heldUsdc += need.usdc;
    }
  }

  // Which nonce: the one this question was quoted on; else a slot of its own
  // while the wallet has room for one (always, without a wallet limit); else,
  // at the limit, the latest slot.
  const ours = mine.filter((m) => m.slot.maker === maker);
  const same = ours.find((m) => m.slot.entries.some((e) => e.ticket === ask.ticket && e.deadline >= view.at));
  let pick: { slot: Slot; need: Need } | undefined;
  if (limits.maxOpen === undefined) {
    pick = same;
  } else {
    const count = view.writerOpen + mine.length;
    if (count < limits.maxOpen) {
      pick = same;
    } else if (count === limits.maxOpen) {
      const latest = (m: { slot: Slot }) => Math.max(...m.slot.entries.map((e) => e.deadline));
      pick =
        same ?? ours.reduce<(typeof ours)[number] | undefined>((a, b) => (!a || latest(b) > latest(a) ? b : a), undefined);
      if (!pick) throw walletLimit(limits.maxOpen);
    } else {
      throw walletLimit(limits.maxOpen);
    }
  }

  // The slot holds the larger of what it held and what this quote needs.
  const before = pick?.need ?? { btc: 0n, usdc: 0n };
  const btcHeld = heldBtc - before.btc + max(before.btc, ask.btc);
  const usdcHeld = heldUsdc - before.usdc + max(before.usdc, ask.usdc);
  if (view.makerBtcFree - btcHeld < limits.floorBtc || view.makerUsdcFree - usdcHeld < limits.floorUsdc) {
    throw new AdmissionRefused(
      "The desk is at its capacity for this side right now. Try again in a few minutes, or try the other side.",
      "capacity",
    );
  }

  let slot = pick?.slot;
  if (!slot) {
    slot = { writer, maker, nonce: newNonce(), entries: [] };
    slots.push(slot);
  }
  const id = ++lastId;
  slot.entries.push({ id, ticket: ask.ticket, btc: ask.btc, usdc: ask.usdc, deadline: ask.deadline });
  return { id, nonce: slot.nonce };
}

/** Drops one quote that could not be signed after all; the others on its slot stay held. */
export function release(id: number) {
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const at = s.entries.findIndex((e) => e.id === id);
    if (at < 0) continue;
    s.entries.splice(at, 1);
    if (!s.entries.length) slots.splice(i, 1);
    return;
  }
}

/** For the health check: slots not seen landed and quotes not past their deadline, by this server's clock. */
export function outstanding(nowMs = Date.now()) {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS);
  let live = 0;
  let quotes = 0;
  for (const s of slots) {
    const n = s.entries.filter((e) => e.deadline >= nowS).length;
    quotes += n;
    if (n && s.usedAt === undefined) live += 1;
  }
  return { slots: live, quotes };
}

/**
 * For the health check: what the quotes held against one maker may still take
 * from its free book, by this server's clock. Slots seen landed are left out:
 * their positions are already in the book. A held quote that has landed but
 * not been seen yet is counted twice, once here and once in the book, so the
 * room this leaves is never more than the real one.
 */
export function heldNeed(maker: string, nowMs = Date.now()): Need {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS);
  const m = maker.toLowerCase();
  let btc = 0n;
  let usdc = 0n;
  for (const s of slots) {
    if (s.maker !== m || s.usedAt !== undefined) continue;
    const need = liveNeed(s, nowS);
    if (!need) continue;
    btc += need.btc;
    usdc += need.usdc;
  }
  return { btc, usdc };
}

/** Tests only. */
export function _resetHolds() {
  slots.length = 0;
  lastId = 0;
}
