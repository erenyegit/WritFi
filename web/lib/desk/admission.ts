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
 * Where the holds live: in Postgres (the shared store at the end of this
 * file), so every app process and every restart sees the same ones. Each check
 * loads them and writes its hold in one transaction, under one advisory lock
 * that every check takes, so two requests, in one process or in two, never
 * pass on the same room. The checks themselves are the functions above it,
 * run on the loaded holds (a Book). When the store cannot be read, nothing is
 * held and so nothing is quoted. A quote stays usable until its deadline
 * whatever happens to the server, and its hold stays as long, restarts
 * included. This is still not a contract guarantee.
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
  /**
   * The writer's slot nonces this read asked about. A live slot of the writer's
   * that is not among them was made after the read began, so the read cannot
   * say whether its position is in it: the check refuses to guess (Unchecked)
   * and the caller reads again. Without it every slot counts as asked about.
   */
  checked?: ReadonlySet<bigint>;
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
  /**
   * The most notional, USDC (1e6), one wallet may have in open positions plus
   * live slots. Without it no wallet cap is checked.
   */
  walletCapUsdc?: bigint;
}

export interface Admission {
  /** This quote, to release if it cannot be signed after all. */
  id: number;
  /** The nonce to sign it with. */
  nonce: bigint;
  /**
   * With a wallet cap: the most notional, USDC (1e6), this question could have
   * been quoted under it, at this read. Its own slot is not counted against it.
   */
  walletRoomUsdc?: bigint;
}

export type Refusal = "capacity" | "wallet_limit" | "wallet_cap";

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

/** The writer has a live slot the read did not ask about (View.checked); read again. */
export class Unchecked extends StaleView {}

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

export interface Slot {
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

/**
 * The holds a check runs on: the shared store's, loaded for one transaction
 * (see the end of this file), or this module's own, for the tests.
 */
export interface Book {
  slots: Slot[];
  lastId: number;
}

export const newBook = (): Book => ({ slots: [], lastId: 0 });

/** This module's own holds, in memory: what the functions use when given no book. */
const memory = newBook();

function forget(nowS: number, book: Book) {
  const { slots } = book;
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
export function noncesOf(writer: string, nowMs = Date.now(), book = memory): { maker: string; nonce: bigint }[] {
  forget(Math.floor(nowMs / 1000), book);
  const w = writer.toLowerCase();
  return book.slots.filter((s) => s.writer === w).map((s) => ({ maker: s.maker, nonce: s.nonce }));
}

/**
 * The slots that still hold something at this read: the writer's own (`mine`,
 * every maker), and what all of them hold against `maker`'s book. A slot whose
 * nonce this read shows used is left out: its position is in the read.
 */
function liveAt(writer: string, maker: string, view: View, book: Book) {
  let heldBtc = 0n;
  let heldUsdc = 0n;
  const mine: { slot: Slot; need: Held }[] = [];
  for (const s of book.slots) {
    if (s.writer === writer && view.used.has(s.nonce)) {
      // Landed: its position is in this read, and its funds are out of the maker's free book.
      if (s.usedAt === undefined || view.at < s.usedAt) s.usedAt = view.at;
      continue;
    }
    // Landed by an earlier read, and this read is of the same block or a later
    // one: already in the read and the book. (A read that asked about the nonce
    // and found it unused is of an earlier block, so it never gets here.)
    if (s.usedAt !== undefined && view.at >= s.usedAt) continue;
    const need = liveNeed(s, view.at);
    if (!need) continue;
    if (s.writer === writer && view.checked && !view.checked.has(s.nonce)) {
      // Made after this read began: whether its position is in the read, the read cannot say.
      throw new Unchecked("a slot of the writer's was made after the chain read began");
    }
    if (s.writer === writer) mine.push({ slot: s, need });
    if (s.maker === maker) {
      heldBtc += need.btc;
      heldUsdc += need.usdc;
    }
  }
  return { heldBtc, heldUsdc, mine };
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

function checkView(view: View, nowMs: number, book: Book) {
  const nowS = Math.floor(nowMs / 1000);
  if (view.at < nowS - MAX_VIEW_AGE_S) throw new StaleView(`the chain read is ${nowS - view.at}s old`);
  forget(nowS, book);
}

/**
 * Checks one quote against the read and everything held, picks the nonce to
 * sign it with, and holds it. Synchronous from start to finish. Throws
 * AdmissionRefused with a reason the writer can act on, or StaleView when the
 * read is too old to check against.
 */
export function admit(
  ask: Ask,
  view: View,
  limits: Limits,
  nowMs: number,
  newNonce: () => bigint,
  book = memory,
): Admission {
  checkView(view, nowMs, book);
  const writer = ask.writer.toLowerCase();
  const maker = ask.maker.toLowerCase();
  const { heldBtc, heldUsdc, mine } = liveAt(writer, maker, view, book);

  // Which nonce: the one this question was quoted on; else a slot of its own
  // while the wallet has room for one (always, without a wallet limit); else,
  // at the limit, the latest slot.
  const ours = mine.filter((m) => m.slot.maker === maker);
  const same = ours.find((m) => m.slot.entries.some((e) => e.ticket === ask.ticket && e.deadline >= view.at));
  let pick: { slot: Slot; need: Held } | undefined;
  if (limits.maxOpen === undefined) {
    pick = same;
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
  if (view.makerBtcFree - btcHeld < limits.floorBtc || view.makerUsdcFree - usdcHeld < limits.floorUsdc) {
    throw new AdmissionRefused(
      "The desk is at its capacity for this side right now. Try again in a few minutes, or try the other side.",
      "capacity",
    );
  }

  let slot = pick?.slot;
  if (!slot) {
    slot = { writer, maker, nonce: newNonce(), entries: [] };
    book.slots.push(slot);
  }
  const id = ++book.lastId;
  slot.entries.push({
    id,
    ticket: ask.ticket,
    btc: ask.btc,
    usdc: ask.usdc,
    notional: ask.notional ?? 0n,
    deadline: ask.deadline,
  });
  return walletRoomUsdc === undefined ? { id, nonce: slot.nonce } : { id, nonce: slot.nonce, walletRoomUsdc };
}

/**
 * Where a wallet stands against the cap at this read, USDC (1e6): its open
 * notional, what its live slots hold, and the room a new question would find,
 * exactly as admit counts it: every live slot, except the one a new question
 * would share at the cohort's limit (`maxOpen`). Never below zero. `freesAt`:
 * the first chain time one of the counted slots runs out and the room grows.
 * Pass the maker's address to count only its slots, as admit does.
 */
export function walletStanding(
  writer: string,
  view: View,
  capUsdc: bigint,
  nowMs: number,
  maxOpen?: number,
  maker = "",
  book = memory,
) {
  checkView(view, nowMs, book);
  const { mine } = liveAt(writer.toLowerCase(), maker.toLowerCase(), view, book);
  let heldUsdc = 0n;
  for (const m of mine) heldUsdc += m.need.notional;
  const shared =
    maxOpen !== undefined && view.writerOpen + mine.length === maxOpen
      ? latestSlot(maker ? mine.filter((m) => m.slot.maker === maker.toLowerCase()) : mine)
      : undefined;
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
export function release(id: number, book = memory) {
  const { slots } = book;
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
export function outstanding(nowMs = Date.now(), book = memory) {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS, book);
  let live = 0;
  let quotes = 0;
  for (const s of book.slots) {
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
export function heldNeed(maker: string, nowMs = Date.now(), book = memory): Need {
  const nowS = Math.floor(nowMs / 1000);
  forget(nowS, book);
  const m = maker.toLowerCase();
  let btc = 0n;
  let usdc = 0n;
  for (const s of book.slots) {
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
  memory.slots.length = 0;
  memory.lastId = 0;
}

// ---------------------------------------------------------------------------
// The shared store: the holds in Postgres, for every process and restart.
// ---------------------------------------------------------------------------

export type HoldsQuery = <T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params?: unknown[],
) => Promise<T[]>;

/** A Postgres connection, as lib/early/db.ts gives one (PGlite in development). */
export interface HoldsDb {
  query: HoldsQuery;
  /** Runs `fn` in one transaction: everything it writes commits, or none of it. */
  tx<T>(fn: (query: HoldsQuery) => Promise<T>): Promise<T>;
}

/**
 * Every check that holds a quote takes this transaction-level advisory lock
 * first ("writ" in ASCII, then 1), so checks run one at a time across every
 * process on the database. Transaction-level, so it also holds through a
 * transaction pooler, and it is let go at commit or rollback, a crash included.
 */
export const HOLDS_LOCK = "2003986804001";

/**
 * The tables, made by migrateHolds. One row per held quote (its slot is writer,
 * maker and nonce, see Slot); a slot seen landed, with the timestamp of the
 * earliest block a read showed it used at (Slot.usedAt); and when this store
 * started holding quotes (holdsFrom).
 */
export const HOLDS_SCHEMA = [
  `create table if not exists earn_quote_holds (
    id          bigserial primary key,
    writer      text not null,
    maker       text not null,
    nonce       numeric(78, 0) not null,
    ticket      text not null,
    deadline    bigint not null,
    btc         numeric(78, 0) not null,
    usdc        numeric(78, 0) not null,
    notional    numeric(78, 0) not null,
    created_at  timestamptz not null default now()
  )`,
  `create index if not exists earn_quote_holds_writer on earn_quote_holds (writer, deadline)`,
  `create index if not exists earn_quote_holds_deadline on earn_quote_holds (deadline)`,
  `create table if not exists earn_quote_landed (
    writer   text not null,
    maker    text not null,
    nonce    numeric(78, 0) not null,
    used_at  bigint not null,
    primary key (writer, maker, nonce)
  )`,
  `create table if not exists earn_quote_meta (
    key  text primary key,
    at   bigint not null
  )`,
];

/**
 * Makes the tables, under the lock so two processes starting at once do not
 * race on them, and notes when this store first held a quote (holdsFrom).
 */
export async function migrateHolds(db: HoldsDb, nowMs = Date.now()) {
  await db.tx(async (q) => {
    await q(`select pg_advisory_xact_lock(${HOLDS_LOCK})`);
    for (const s of HOLDS_SCHEMA) await q(s);
    await q(`insert into earn_quote_meta (key, at) values ('holds_since', $1) on conflict (key) do nothing`, [
      Math.floor(nowMs / 1000),
    ]);
  });
}

/**
 * When this store started holding quotes, unix seconds. Quotes signed before
 * it, by a version that kept its holds in memory, are not in it, so held
 * quotes wait until those have run out: `since` plus the longest quote
 * lifetime. After that, a restart loses nothing and has no wait.
 */
export async function holdsSince(db: HoldsDb): Promise<number> {
  const [row] = await db.query<{ at: string }>(`select at::text as at from earn_quote_meta where key = 'holds_since'`);
  if (!row) throw new Error("the held-quote store has no start time (migrateHolds)");
  return Number(row.at);
}

/** Holds a check may still need: none of them past its deadline by more than FORGET_AFTER_S. */
async function loadBook(q: HoldsQuery, nowS: number, writer?: string): Promise<Book> {
  const rows = await q<{
    id: string;
    writer: string;
    maker: string;
    nonce: string;
    ticket: string;
    deadline: string;
    btc: string;
    usdc: string;
    notional: string;
    used_at: string | null;
  }>(
    `select h.id::text as id, h.writer, h.maker, h.nonce::text as nonce, h.ticket, h.deadline::text as deadline,
            h.btc::text as btc, h.usdc::text as usdc, h.notional::text as notional, l.used_at::text as used_at
       from earn_quote_holds h
       left join earn_quote_landed l on l.writer = h.writer and l.maker = h.maker and l.nonce = h.nonce
      where h.deadline >= $1 ${writer ? "and h.writer = $2" : ""}
      order by h.id`,
    writer ? [nowS - FORGET_AFTER_S, writer] : [nowS - FORGET_AFTER_S],
  );
  const book = newBook();
  const byKey = new Map<string, Slot>();
  for (const r of rows) {
    const key = `${r.writer}|${r.maker}|${r.nonce}`;
    let slot = byKey.get(key);
    if (!slot) {
      slot = { writer: r.writer, maker: r.maker, nonce: BigInt(r.nonce), entries: [] };
      if (r.used_at !== null) slot.usedAt = Number(r.used_at);
      byKey.set(key, slot);
      book.slots.push(slot);
    }
    const id = Number(r.id);
    slot.entries.push({
      id,
      ticket: r.ticket,
      deadline: Number(r.deadline),
      btc: BigInt(r.btc),
      usdc: BigInt(r.usdc),
      notional: BigInt(r.notional),
    });
    if (id > book.lastId) book.lastId = id;
  }
  return book;
}

/** Saves what a read showed landed, earliest read first, for every process's later checks. */
async function saveLanded(q: HoldsQuery, book: Book, before: Map<Slot, number | undefined>) {
  for (const s of book.slots) {
    if (s.usedAt === undefined || before.get(s) === s.usedAt) continue;
    await q(
      `insert into earn_quote_landed (writer, maker, nonce, used_at) values ($1, $2, $3, $4)
       on conflict (writer, maker, nonce) do update set used_at = least(earn_quote_landed.used_at, excluded.used_at)`,
      [s.writer, s.maker, s.nonce.toString(), s.usedAt],
    );
  }
}

/**
 * admit, against the shared store: under the lock, it forgets what no check
 * needs any more, loads every hold, checks the quote as admit does, and writes
 * its hold, all in one transaction. Throws what admit throws; a store that
 * cannot be read or written throws its own error, and nothing is held.
 */
export async function admitShared(
  db: HoldsDb,
  ask: Ask,
  view: View,
  limits: Limits,
  nowMs: number,
  newNonce: () => bigint,
): Promise<Admission> {
  const result = await db.tx(async (q) => {
    await q(`select pg_advisory_xact_lock(${HOLDS_LOCK})`);
    const nowS = Math.floor(nowMs / 1000);
    await q(`delete from earn_quote_holds where deadline < $1`, [nowS - FORGET_AFTER_S]);
    await q(
      `delete from earn_quote_landed l where not exists
         (select 1 from earn_quote_holds h where h.writer = l.writer and h.maker = l.maker and h.nonce = l.nonce)`,
    );
    const book = await loadBook(q, nowS);
    const before = new Map(book.slots.map((s) => [s, s.usedAt] as const));
    let admitted: Admission;
    try {
      admitted = admit(ask, view, limits, nowMs, newNonce, book);
    } catch (err) {
      // A refusal holds nothing, but what its read showed landed is kept for later checks.
      if (!(err instanceof AdmissionRefused || err instanceof StaleView)) throw err;
      await saveLanded(q, book, before);
      return { refused: err };
    }
    await saveLanded(q, book, before);
    const slot = book.slots.find((s) => s.entries.some((e) => e.id === admitted.id));
    if (!slot) throw new Error("the admitted quote has no slot");
    const [row] = await q<{ id: string }>(
      `insert into earn_quote_holds (writer, maker, nonce, ticket, deadline, btc, usdc, notional)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id::text as id`,
      [
        slot.writer,
        slot.maker,
        slot.nonce.toString(),
        ask.ticket,
        ask.deadline,
        ask.btc.toString(),
        ask.usdc.toString(),
        (ask.notional ?? 0n).toString(),
      ],
    );
    return { admitted: { ...admitted, id: Number(row.id) } };
  });
  if ("refused" in result) throw result.refused;
  return result.admitted;
}

/** noncesOf, from the shared store: every slot nonce of the writer's a check may still count. */
export async function noncesShared(db: HoldsDb, writer: string, nowMs = Date.now()) {
  const rows = await db.query<{ maker: string; nonce: string }>(
    `select distinct maker, nonce::text as nonce from earn_quote_holds where writer = $1 and deadline >= $2`,
    [writer.toLowerCase(), Math.floor(nowMs / 1000) - FORGET_AFTER_S],
  );
  return rows.map((r) => ({ maker: r.maker, nonce: BigInt(r.nonce) }));
}

/** walletStanding, from the shared store. Reads only: nothing is held or saved. */
export async function standingShared(
  db: HoldsDb,
  writer: string,
  view: View,
  capUsdc: bigint,
  nowMs: number,
  maxOpen?: number,
  maker = "",
) {
  const book = await loadBook(db.query, Math.floor(nowMs / 1000), writer.toLowerCase());
  return walletStanding(writer, view, capUsdc, nowMs, maxOpen, maker, book);
}

/** release, in the shared store: drops one quote that could not be signed after all. */
export async function releaseShared(db: HoldsDb, id: number) {
  await db.query(`delete from earn_quote_holds where id = $1`, [id]);
}

/** heldNeed and outstanding, from the shared store, for the health check. */
export async function heldShared(db: HoldsDb, maker: string, nowMs = Date.now()) {
  const book = await loadBook(db.query, Math.floor(nowMs / 1000));
  return { need: heldNeed(maker, nowMs, book), outstanding: outstanding(nowMs, book) };
}
