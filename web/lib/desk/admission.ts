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
 * The put reserve (putReserveUsdc) splits the USDC room between the sides. A
 * call ties up its whole notional in USDC, a put only its premium, so calls
 * would take the room put premiums need. A call quote must leave the USDC floor
 * plus the reserve free, after every held quote (both sides) and its own need;
 * a put quote only the floor. Puts can use the reserve, calls cannot. The
 * team's calls are held here too while a reserve is set (access.ts
 * teamCallHeld), so live team and public quotes add up in one pool; the team's
 * puts are not held.
 *
 * The wallet cap (walletCapUsdc) is a third check, on the writer's side: the
 * notional (strike x size) of the wallet's open positions plus the largest
 * notional of each of its live slots stays at or under the cap. The same slots
 * count as for the capacity, so a refresh is counted once, and a slot whose
 * position has landed is counted as that open position, not again as a quote.
 * The cap has no exception, the smallest ticket included.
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
  /** The position's notional, USDC (1e6): strike x size, what the wallet cap counts. */
  notional: bigint;
  /**
   * The side. Only a put (true, with a BTC need) is spared the put reserve:
   * anything else, a call or a side missing or at odds with the need, must
   * leave it too.
   */
  isPut: boolean;
}

/** One chain read, everything at the same block. */
export interface View {
  /** The block's timestamp, unix seconds. */
  at: number;
  makerUsdcFree: bigint;
  makerBtcFree: bigint;
  /** The writer's open positions. */
  writerOpen: number;
  /** The notional (strike x size) of the writer's open positions, USDC (1e6). */
  writerOpenNotional: bigint;
  /** Which of the writer's slot nonces (see noncesOf) are used. */
  used: ReadonlySet<bigint>;
  /** The notional of every open position on the contract, USDC (1e6): what its open-interest cap counts. */
  totalOpenNotional?: bigint;
}

export interface Limits {
  /** Never quote the maker below these. */
  floorUsdc: bigint;
  floorBtc: bigint;
  /**
   * USDC (1e6) above floorUsdc that only puts may use: a call quote must leave
   * floorUsdc + putReserveUsdc of the maker's free USDC, after everything held.
   * Without it (or 0) both sides share the room above the floor.
   */
  putReserveUsdc?: bigint;
  /**
   * Open positions plus live slots one wallet may have: the cohort's limit.
   * Without it (the public) only the capacity is checked: a refresh of the same
   * question stays on its slot, and a new question gets a slot of its own.
   */
  maxOpen?: number;
  /**
   * Live slots a wallet may have before a new question shares one, without
   * maxOpen: the public's. It also shares one when its own quotes would
   * otherwise use up the wallet cap (see sharedPick).
   */
  shareAfter?: number;
  /**
   * The most notional, USDC (1e6), one wallet may have in open positions plus
   * live slots. Without it no wallet cap is checked.
   */
  walletCapUsdc?: bigint;
  /**
   * The contract's open-interest cap, USDC (1e6). Checked, held quotes
   * included, when the read has totalOpenNotional: quotes that each fit alone
   * would otherwise be signed past it and revert.
   */
  maxTotalNotional?: bigint;
}

export interface Admission {
  /** This quote, to release if it cannot be signed after all. */
  id: number;
  /**
   * The nonce is one a quote for another question already carries. That quote
   * may have landed since this read, so ask the chain before signing.
   */
  shared: boolean;
  /** The nonce to sign it with. */
  nonce: bigint;
  /**
   * With a wallet cap: the most notional, USDC (1e6), this question could have
   * been quoted under it, at this read. Its own slot is not counted against it.
   */
  walletRoomUsdc?: bigint;
}

/** "market_full" is the whole market at its open-interest cap; gate.ts words it for the writer (marketFull.ts). */
export type Refusal = "capacity" | "market_full" | "wallet_limit" | "wallet_cap";

export interface WalletCapRefusal {
  capUsdc: bigint;
  roomUsdc: bigint;
  freesAt?: number;
}

export class AdmissionRefused extends Error {
  readonly reason: Refusal;
  /**
   * For "wallet_cap": the cap, the most notional this question could take under
   * it (USDC 1e6), and, when quotes of the wallet's still hold part of it, the
   * chain time (unix seconds) the first of them runs out and the room grows.
   */
  readonly walletCap?: WalletCapRefusal;
  constructor(message: string, reason: Refusal, walletCap?: WalletCapRefusal) {
    super(message);
    this.reason = reason;
    this.walletCap = walletCap;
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
  notional: bigint;
}

interface Slot {
  writer: string;
  maker: string;
  nonce: bigint;
  entries: Entry[];
  /** Timestamp of the earliest read that showed this nonce used. */
  usedAt?: number;
}

/** What a live slot holds: of the maker's book, and of its writer's cap. */
interface Held extends Need {
  notional: bigint;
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
function liveNeed(s: Slot, at: number): Held | null {
  let live = false;
  let btc = 0n;
  let usdc = 0n;
  let notional = 0n;
  for (const e of s.entries) {
    if (e.deadline < at) continue;
    live = true;
    if (e.btc > btc) btc = e.btc;
    if (e.usdc > usdc) usdc = e.usdc;
    if (e.notional > notional) notional = e.notional;
  }
  return live ? { btc, usdc, notional } : null;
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

const usd0 = (usdc: bigint) => `$${(usdc / 1_000_000n).toLocaleString("en-US")}`;

function walletCapped(capUsdc: bigint, roomUsdc: bigint, freesAt: number | undefined, at: number) {
  const room = roomUsdc > 0n ? roomUsdc : 0n;
  const limit = `A wallet can have up to ${usd0(capUsdc)} of positions open at a time (strike × size).`;
  const message =
    freesAt !== undefined
      ? `${limit} Quotes this wallet asked for moments ago still hold part of it for up to ${Math.max(1, freesAt - at)}s: try again then, or choose a smaller size.`
      : room === 0n
        ? `${limit} This one has no room left. Once a position has passed its fixing, settle it in Portfolio to make room.`
        : `${limit} This one has about ${usd0(room)} left: choose a smaller size.`;
  return new AdmissionRefused(message, "wallet_cap", freesAt === undefined ? { capUsdc, roomUsdc: room } : { capUsdc, roomUsdc: room, freesAt });
}

/** The writer's slot nonces, for the next chain read to say which are used. */
export function noncesOf(writer: string, nowMs = Date.now()): { maker: string; nonce: bigint }[] {
  forget(Math.floor(nowMs / 1000));
  const w = writer.toLowerCase();
  return slots.filter((s) => s.writer === w).map((s) => ({ maker: s.maker, nonce: s.nonce }));
}

/**
 * The slots that still hold something at this read: the writer's own (`mine`,
 * every maker), what all of them hold against `maker`'s book, and the notional
 * they hold together, whoever the maker. A slot whose
 * nonce this read shows used is left out: its position is in the read.
 */
function liveAt(writer: string, maker: string, view: View) {
  let heldBtc = 0n;
  let heldUsdc = 0n;
  let heldNotional = 0n;
  const mine: { slot: Slot; need: Held }[] = [];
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
    heldNotional += need.notional;
    if (s.maker === maker) {
      heldBtc += need.btc;
      heldUsdc += need.usdc;
    }
  }
  return { heldBtc, heldUsdc, heldNotional, mine };
}

/**
 * What the wallet's live slots other than `except` hold of its cap, and the
 * first chain time one of them can no longer land, when the room grows.
 */
function heldBesides(mine: { slot: Slot; need: Held }[], except: { slot: Slot } | undefined, at: number) {
  let others = 0n;
  let freesAt: number | undefined;
  for (const m of mine) {
    if (m === except || m.need.notional === 0n) continue;
    others += m.need.notional;
    const last = Math.max(...m.slot.entries.filter((e) => e.deadline >= at).map((e) => e.deadline)) + 1;
    if (freesAt === undefined || last < freesAt) freesAt = last;
  }
  return { others, freesAt };
}

/** At the cohort's limit a new question shares the wallet's latest slot (see admit). */
function latestSlot<T extends { slot: Slot }>(ours: T[]): T | undefined {
  const latest = (m: T) => Math.max(...m.slot.entries.map((e) => e.deadline));
  return ours.reduce<T | undefined>((a, b) => (!a || latest(b) > latest(a) ? b : a), undefined);
}

/** The slot that leaves the most of the wallet's cap when a new question shares it. */
const largestSlot = <T extends { need: Held }>(ours: T[]): T | undefined =>
  ours.reduce<T | undefined>((a, b) => (!a || b.need.notional > a.need.notional ? b : a), undefined);

/**
 * The slot a public wallet's new question shares, or undefined for one of its
 * own. Anyone may ask for a quote for any wallet, so the quotes held for a
 * wallet need not be its own doing: they must not be able to use up its cap
 * and turn it away. Sharing a nonce keeps the cap true, because only one of
 * the slot's quotes can land.
 */
function sharedPick(
  ours: { slot: Slot; need: Held }[],
  mine: { need: Held }[],
  notional: bigint,
  room: bigint | undefined,
  shareAfter: number,
) {
  if (ours.length === 0) return undefined;
  const held = mine.reduce((sum, m) => sum + m.need.notional, 0n);
  const fits = room === undefined || notional + held <= room;
  return fits && ours.length < shareAfter ? undefined : largestSlot(ours);
}

function checkView(view: View, nowMs: number) {
  const nowS = Math.floor(nowMs / 1000);
  if (view.at < nowS - MAX_VIEW_AGE_S) throw new StaleView(`the chain read is ${nowS - view.at}s old`);
  forget(nowS);
}

/**
 * Checks one quote against the read and everything held, picks the nonce to
 * sign it with, and holds it. Synchronous from start to finish. Throws
 * AdmissionRefused with a reason the writer can act on, or StaleView when the
 * read is too old to check against.
 */
export function admit(ask: Ask, view: View, limits: Limits, nowMs: number, newNonce: () => bigint): Admission {
  checkView(view, nowMs);
  const writer = ask.writer.toLowerCase();
  const maker = ask.maker.toLowerCase();
  const { heldBtc, heldUsdc, heldNotional, mine } = liveAt(writer, maker, view);

  // Which nonce: the one this question was quoted on; else a slot of its own
  // while the wallet has room for one; else one it shares: at the cohort's limit
  // the latest, for the public see sharedPick.
  const ours = mine.filter((m) => m.slot.maker === maker);
  const same = ours.find((m) => m.slot.entries.some((e) => e.ticket === ask.ticket && e.deadline >= view.at));
  let pick: { slot: Slot; need: Held } | undefined;
  if (limits.maxOpen === undefined) {
    pick = same;
    if (!pick && limits.shareAfter !== undefined) {
      const room = limits.walletCapUsdc === undefined ? undefined : limits.walletCapUsdc - (view.writerOpenNotional ?? 0n);
      pick = sharedPick(ours, mine, ask.notional ?? 0n, room, limits.shareAfter);
    }
  } else {
    const count = view.writerOpen + mine.length;
    if (count < limits.maxOpen) {
      pick = same;
    } else if (count === limits.maxOpen) {
      pick = same ?? latestSlot(ours);
      if (!pick) throw walletLimit(limits.maxOpen);
    } else {
      throw walletLimit(limits.maxOpen);
    }
  }

  // The wallet cap: open notional plus every other live slot of the wallet's.
  // The picked slot's quotes and this one exclude each other (one nonce), so
  // that slot holds the larger of the two, and this quote fits when it fits
  // the room the others leave.
  let walletRoomUsdc: bigint | undefined;
  if (limits.walletCapUsdc !== undefined) {
    if (typeof view.writerOpenNotional !== "bigint" || typeof ask.notional !== "bigint") {
      throw new StaleView("the wallet cap needs the open notional and the quote's notional");
    }
    const { others, freesAt } = heldBesides(mine, pick, view.at);
    walletRoomUsdc = limits.walletCapUsdc - view.writerOpenNotional - others;
    if (ask.notional > walletRoomUsdc) throw walletCapped(limits.walletCapUsdc, walletRoomUsdc, freesAt, view.at);
    if (walletRoomUsdc < 0n) walletRoomUsdc = 0n;
  }

  // The slot holds the larger of what it held and what this quote needs.
  const before = pick?.need ?? { btc: 0n, usdc: 0n };
  const btcHeld = heldBtc - before.btc + max(before.btc, ask.btc);
  const usdcHeld = heldUsdc - before.usdc + max(before.usdc, ask.usdc);
  // Held quotes of both sides are in usdcHeld; everything but a put must also leave the put reserve.
  const usdcFloor = limits.floorUsdc + reserveFor(ask, limits.putReserveUsdc);
  if (view.makerBtcFree - btcHeld < limits.floorBtc || view.makerUsdcFree - usdcHeld < usdcFloor) {
    throw new AdmissionRefused(
      "The desk is at its capacity for this side right now. Try again in a few minutes, or try the other side.",
      "capacity",
    );
  }

  if (limits.maxTotalNotional !== undefined && view.totalOpenNotional !== undefined) {
    const held = heldNotional - (pick?.need.notional ?? 0n) + max(pick?.need.notional ?? 0n, ask.notional ?? 0n);
    if (view.totalOpenNotional + held > limits.maxTotalNotional) {
      throw new AdmissionRefused("The market is at its open-interest cap.", "market_full");
    }
  }

  // Another question's quote is signed on this nonce too, and may have landed after this read.
  const shared = !!pick?.slot.entries.some((e) => e.ticket !== ask.ticket);
  let slot = pick?.slot;
  if (!slot) {
    slot = { writer, maker, nonce: newNonce(), entries: [] };
    slots.push(slot);
  }
  const id = ++lastId;
  slot.entries.push({
    id,
    ticket: ask.ticket,
    btc: ask.btc,
    usdc: ask.usdc,
    notional: ask.notional ?? 0n,
    deadline: ask.deadline,
  });
  return walletRoomUsdc === undefined ? { id, nonce: slot.nonce, shared } : { id, nonce: slot.nonce, shared, walletRoomUsdc };
}

/**
 * Where a wallet stands against the cap at this read, USDC (1e6): its open
 * notional, what its live slots hold, and the room a new question would find,
 * exactly as admit counts it: every live slot, except the one a new question
 * would share: at the cohort's limit (`maxOpen`), or, with `shares`, the
 * public's largest (sharedPick). Never below zero. `freesAt`:
 * the first chain time one of the counted slots runs out and the room grows.
 * Pass the maker's address to count only its slots, as admit does.
 */
export function walletStanding(writer: string, view: View, capUsdc: bigint, nowMs: number, maxOpen?: number, maker = "", shares = false) {
  checkView(view, nowMs);
  const { mine } = liveAt(writer.toLowerCase(), maker.toLowerCase(), view);
  let heldUsdc = 0n;
  for (const m of mine) heldUsdc += m.need.notional;
  const ours = maker ? mine.filter((m) => m.slot.maker === maker.toLowerCase()) : mine;
  const shared =
    shares ? largestSlot(ours) : maxOpen !== undefined && view.writerOpen + mine.length === maxOpen ? latestSlot(ours) : undefined;
  const { others, freesAt } = heldBesides(mine, shared, view.at);
  const room = capUsdc - view.writerOpenNotional - others;
  return {
    capUsdc,
    openUsdc: view.writerOpenNotional,
    heldUsdc,
    roomUsdc: room > 0n ? room : 0n,
    ...(freesAt !== undefined ? { freesAt } : {}),
  };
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
 * The put reserve a quote must leave, on top of any floor: none for a put, the
 * whole reserve for anything else. Only a real put (isPut true, with the BTC a
 * put reserves) is spared: a side that is missing, not a boolean, or says put
 * without a BTC need is held to the call's rule.
 */
export function reserveFor(ask: { isPut?: unknown; btc: bigint }, putReserveUsdc: bigint | undefined): bigint {
  return ask.isPut === true && ask.btc > 0n ? 0n : (putReserveUsdc ?? 0n);
}

/**
 * Why the team's quote, which is not held and skips the floors, may not be
 * signed: a call (anything but a real put, as reserveFor) whose need would take
 * the maker's free USDC, after every held quote of both sides, below the floor
 * plus the put reserve. The reserve sits above the floor, so a call that dipped
 * into the floor would leave puts less than the whole reserve. With no reserve
 * (0) nothing is refused: the team's other privileges, the floors for its puts
 * and BTC, no wallet cap or limit, no hold, stay as they were. Null when it may.
 */
export function teamReserveRefusal(
  ask: { isPut?: unknown; btc: bigint; usdc: bigint },
  usdcFree: bigint,
  heldUsdc: bigint,
  limits: { floorUsdc: bigint; putReserveUsdc?: bigint },
): string | null {
  const reserve = reserveFor(ask, limits.putReserveUsdc);
  if (reserve === 0n) return null;
  if (usdcFree - heldUsdc - ask.usdc >= limits.floorUsdc + reserve) return null;
  return "The maker is keeping its remaining USDC for put premiums right now. Try a smaller call, or a put.";
}

/**
 * What the quotes held against one maker may still take from a book read at
 * chain time `bookAt` (book.ts blockTime): /api/health's capacity and the
 * team's unheld quotes (quote.ts buildSignedQuote). Judged at that block, as
 * admit judges a read (liveAt): a quote that could still land at it counts,
 * and a slot seen landed is left out only when the book is of a later block.
 *
 * Judged at the current time instead, a quote that landed after the book's
 * block dropped out twice over: a wallet-room poll had seen it used, or its
 * deadline had passed, yet the book did not have it. The room was overstated
 * by the whole quote, and a team call could be signed into the floor plus the
 * put reserve (tests/held-need-block.test.mjs).
 *
 * Without `bookAt` it is judged at the current time, as before.
 */
export function heldNeed(maker: string, nowMs = Date.now(), bookAt?: number): Need {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS);
  const m = maker.toLowerCase();
  let btc = 0n;
  let usdc = 0n;
  for (const s of slots) {
    if (s.maker !== m) continue;
    if (s.usedAt !== undefined && (bookAt === undefined || bookAt > s.usedAt)) continue;
    const need = liveNeed(s, bookAt ?? nowS);
    if (!need) continue;
    btc += need.btc;
    usdc += need.usdc;
  }
  return { btc, usdc };
}

/** The notional every held quote may still open, whoever its maker: what they take of the open-interest cap. */
export function heldNotional(nowMs = Date.now(), bookAt?: number): bigint {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS);
  let sum = 0n;
  for (const s of slots) {
    if (s.usedAt !== undefined && (bookAt === undefined || bookAt > s.usedAt)) continue;
    sum += liveNeed(s, bookAt ?? nowS)?.notional ?? 0n;
  }
  return sum;
}

/** Tests only. */
export function _resetHolds() {
  slots.length = 0;
  lastId = 0;
}
