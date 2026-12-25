import { recoverTypedDataAddress } from "viem";

import {
  CUTOFF_BEFORE,
  MATCH_STOP_BEFORE_CUTOFF,
  ORDER_TYPES,
  TIF,
  UNIT,
  eip712Domain,
  instrumentName,
  orderFromJson,
  orderToJson,
  type Address,
  type Hex,
  type Order,
  type OrderJson,
} from "../shared/orders.ts";
import { withinBand } from "../shared/pricing.ts";
import type { AccountChain, Chain, SeriesInfo } from "./chain.ts";
import type { Db } from "./db.ts";
import type { Feeds } from "./feeds.ts";
import { RateLimiter } from "./ratelimit.ts";

export type Status = "open" | "filled" | "cancelled" | "expired" | "rejected";

export interface Rec {
  id: string;
  order: Order;
  json: OrderJson;
  sig: Hex;
  instrument: string;
  seriesId: number;
  session: boolean;
  seq: number;
  status: Status;
  reason?: string;
  filled: bigint;
  pending: bigint;
  createdAt: number;
  updatedAt: number;
  clientOrderId?: string;
}

export interface LegRec {
  makerId: string;
  lots: bigint;
  price: bigint;
  /** Lots the chain actually filled (from Trade events); set on confirmation. */
  filled?: bigint;
}

export interface FillRec {
  id: string;
  takerId: string;
  seriesId: number;
  legs: LegRec[];
  status: "matched" | "confirmed" | "reverted";
  txHash?: Hex;
  reason?: string;
  seq: number;
  at: number;
}

export const LIMITS = {
  /** Order attempts per account, whatever becomes of them. */
  ordersPerSecond: 10,
  maxOpenOrders: 100,
  maxLotsPerOrder: 100n,
  maxLegs: 10,
  /** Rejections kept in the log per account; later ones in that minute are only answered. */
  recordedRejectionsPerMinute: 30,
} as const;

/** An account read this long ago, with nothing open, is dropped from memory (read again when next needed). */
export const ACCOUNT_IDLE_MS = 30 * 60_000;

type Listener = (topic: string, data: unknown) => void;

const key = (account: string, nonce: bigint | string) => `${account.toLowerCase()}:${nonce.toString()}`;

/**
 * Sequencer, book and reserve. Every book event is appended to the persistent
 * log first and applied to memory second; on start the book is rebuilt from
 * the log. Chain state (balances, locks, positions, sessions, epochs) is read
 * from the chain and is authoritative; the reserve is the matcher's own claim
 * on top of it.
 */
export class Engine {
  series = new Map<number, SeriesInfo>();
  hidden = new Set<number>();
  orders = new Map<string, Rec>();
  fills = new Map<string, FillRec>();
  /**
   * Views of `orders` and `fills` kept by apply(): matching, reserves, the book
   * and the account reads run many times a second, and the full maps only grow.
   * All are in log order.
   */
  private open = new Map<string, Rec>();
  private pendingFills = new Map<string, FillRec>();
  private ordersByAccount = new Map<string, Rec[]>();
  private fillsByAccount = new Map<string, FillRec[]>();
  private fillsBySeries = new Map<number, FillRec[]>();
  private orderSeries = new Map<string, Set<number>>();
  accounts = new Map<string, AccountChain>();
  sessions = new Map<string, { expiry: number; revoked: boolean }>();
  revokedKeys = new Set<string>();
  /** The part of revokedKeys that only a signed revoke put there: the chain may still have these keys active. */
  offchainRevokedKeys = new Set<string>();
  /**
   * Lowest order epoch the matcher accepts per account (lowercased), set by a
   * signed AccountRevoke with bumpEpoch before its transaction lands. Orders
   * below it are refused and never matched; once the chain epoch reaches it
   * the floor has no further effect.
   */
  epochFloor = new Map<string, bigint>();
  seenNonces = new Set<string>();
  seenClientIds = new Set<string>();
  queue: string[] = [];
  private orderRate = new RateLimiter(LIMITS.ordersPerSecond, 1_000);
  private rejectionRate = new RateLimiter(LIMITS.recordedRejectionsPerMinute, 60_000);
  /** When each cached account was last read or asked for (ms). */
  private accountUsedAt = new Map<string, number>();
  private listeners: Listener[] = [];
  private fillCounter = 0;
  /** Local fault injection for crash tests ("exit_after_order_accepted"). */
  fault = "";
  /** Accounts whose reserve check was put off because a fill of theirs was unresolved. */
  deferredReserve = new Set<string>();
  private lock: Promise<unknown> = Promise.resolve();

  readonly db: Db;
  readonly chain: Chain;
  readonly feeds: Feeds;
  readonly clearing: Address;
  /** Lowercased team maker account, or null; its resting lots are reported per level. */
  readonly teamMaker: string | null;

  constructor(db: Db, chain: Chain, feeds: Feeds, clearing: Address, teamMaker: Address | null = null) {
    this.db = db;
    this.chain = chain;
    this.feeds = feeds;
    this.clearing = clearing;
    this.teamMaker = teamMaker ? teamMaker.toLowerCase() : null;
  }

  /** Whether an account is the team maker; null when no team maker is set (unknown, not "no"). */
  isTeam(account: string | undefined): boolean | null {
    if (this.teamMaker === null) return null;
    return !!account && account.toLowerCase() === this.teamMaker;
  }

  on(l: Listener) {
    this.listeners.push(l);
  }

  emit(topic: string, data: unknown) {
    for (const l of this.listeners) {
      try {
        l(topic, data);
      } catch {
        /* a broken listener must not stop the sequencer */
      }
    }
  }

  /** Serialize every mutation: the log decides order. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  now() {
    return this.feeds.now();
  }

  // ----------------------------------------------------------------- loading

  async loadSeries() {
    const n = await this.chain.seriesCount();
    for (let i = 0; i < n; i++) {
      if (!this.series.has(i)) this.series.set(i, await this.chain.getSeries(i));
    }
    const hidden = (await this.db.getMeta<number[]>("hidden_series")) ?? [];
    hidden.forEach((h) => this.hidden.add(h));
  }

  /** Listing floor (product change): a call with K < half the index at listing is never traded. */
  async admitSeries(s: SeriesInfo) {
    this.series.set(s.id, s);
    const idx = this.feeds.index?.value;
    if (s.isCall && idx && s.strike < 0.5 * idx) {
      this.hidden.add(s.id);
      await this.db.setMeta("hidden_series", [...this.hidden]);
    }
  }

  /**
   * Series listed on chain that the engine does not know. Ids are consecutive,
   * so a count is enough to find one whose SeriesListed event was missed: until
   * it is known it cannot trade and, worse, the keeper does not settle it.
   */
  async syncSeries(): Promise<number[]> {
    const n = await this.chain.seriesCount();
    const added: number[] = [];
    for (let i = 0; i < n; i++) {
      if (this.series.has(i)) continue;
      await this.admitSeries(await this.chain.getSeries(i));
      added.push(i);
    }
    if (added.length) this.emit("instruments", {});
    return added;
  }

  async rebuild() {
    const rows = await this.db.readLog();
    for (const r of rows) this.apply(r.kind, r.data, r.seq, r.at.getTime());
    // An IOC accepted just before a crash, with nothing pending, can never trade: close it.
    for (const r of [...this.open.values()]) {
      if (r.order.tif === TIF.IOC && r.pending === 0n && this.remaining(r) > 0n) {
        await this.record("order_closed", { id: r.id, status: "cancelled", reason: "ioc_remainder" });
      }
    }
    const maxFill = [...this.fills.keys()].map((k) => Number(k.split("-")[1] ?? 0)).reduce((a, b) => Math.max(a, b), 0);
    this.fillCounter = maxFill;
  }

  apply(kind: string, d: any, seq: number, at: number) {
    switch (kind) {
      case "order_accepted": {
        const order = orderFromJson(d.order);
        const id = key(order.account, order.nonce);
        this.seenNonces.add(id);
        if (d.clientOrderId) this.seenClientIds.add(`${order.account.toLowerCase()}:${d.clientOrderId}`);
        const rec: Rec = {
          id,
          order,
          json: d.order,
          sig: d.sig,
          instrument: d.instrument,
          seriesId: Number(order.seriesId),
          session: order.signer.toLowerCase() !== order.account.toLowerCase(),
          seq,
          status: "open",
          filled: 0n,
          pending: 0n,
          createdAt: at,
          updatedAt: at,
          clientOrderId: d.clientOrderId,
        };
        this.orders.set(id, rec);
        this.open.set(id, rec);
        const acct = order.account.toLowerCase();
        push(this.ordersByAccount, acct, rec);
        const traded = this.orderSeries.get(acct) ?? new Set<number>();
        this.orderSeries.set(acct, traded.add(rec.seriesId));
        break;
      }
      case "order_rejected": {
        const order = orderFromJson(d.order);
        const id = key(order.account, order.nonce);
        this.seenNonces.add(id);
        if (!this.orders.has(id)) {
          const rec = rejectedRec(order, d.order, d.sig, d.reason, d.instrument, seq, at);
          this.orders.set(id, rec);
          push(this.ordersByAccount, order.account.toLowerCase(), rec);
        }
        break;
      }
      case "order_closed": {
        const r = this.orders.get(d.id);
        if (r && r.status === "open") {
          r.status = d.status;
          r.reason = d.reason;
          r.updatedAt = at;
          this.open.delete(r.id);
        }
        break;
      }
      case "fill_matched": {
        const f: FillRec = {
          id: d.id,
          takerId: d.takerId,
          seriesId: d.seriesId,
          legs: d.legs.map((l: any) => ({ makerId: l.makerId, lots: BigInt(l.lots), price: BigInt(l.price) })),
          status: "matched",
          seq,
          at,
        };
        this.fills.set(f.id, f);
        this.pendingFills.set(f.id, f);
        push(this.fillsBySeries, f.seriesId, f);
        const t = this.orders.get(f.takerId);
        const sides = new Set<string>(t ? [t.order.account.toLowerCase()] : []);
        for (const l of f.legs) {
          const m = this.orders.get(l.makerId);
          if (m) {
            m.pending += l.lots;
            sides.add(m.order.account.toLowerCase());
          }
          if (t) t.pending += l.lots;
        }
        for (const a of sides) push(this.fillsByAccount, a, f);
        break;
      }
      case "fill_confirmed": {
        const f = this.fills.get(d.id);
        if (!f || f.status !== "matched") break;
        f.status = "confirmed";
        this.pendingFills.delete(f.id);
        f.txHash = d.txHash;
        // Credit what the chain filled (Trade events), not what was planned: a
        // reduce-only taker can be clipped on chain. Unfilled planned lots return.
        const actual: Map<string, bigint> | null = d.actual ? new Map(d.actual.map((a: any) => [a.makerId, BigInt(a.lots)])) : null;
        const t = this.orders.get(f.takerId);
        for (const l of f.legs) {
          const got = actual ? (actual.get(l.makerId) ?? 0n) : l.lots;
          l.filled = got;
          for (const r of [this.orders.get(l.makerId), t]) {
            if (!r) continue;
            r.pending -= l.lots;
            r.filled += got;
            if (r.filled >= r.order.lots && r.status === "open") {
              r.status = "filled";
              r.updatedAt = at;
              this.open.delete(r.id);
            }
          }
        }
        this.finishIoc(t, at);
        break;
      }
      case "fill_reverted": {
        const f = this.fills.get(d.id);
        if (!f || f.status !== "matched") break;
        f.status = "reverted";
        this.pendingFills.delete(f.id);
        f.reason = d.reason;
        f.txHash = d.txHash;
        const t = this.orders.get(f.takerId);
        for (const l of f.legs) {
          const m = this.orders.get(l.makerId);
          if (m) m.pending -= l.lots;
          if (t) t.pending -= l.lots;
        }
        this.finishIoc(t, at);
        break;
      }
      case "fill_amended": {
        // Legs dropped before broadcast (pre-send check): their lots stop being pending.
        const f = this.fills.get(d.id);
        if (!f || f.status !== "matched") break;
        const keep = new Set<string>(d.keep);
        const t = this.orders.get(f.takerId);
        for (const l of f.legs) {
          if (keep.has(l.makerId)) continue;
          const m = this.orders.get(l.makerId);
          if (m) {
            m.pending -= l.lots;
            this.deferredReserve.add(m.order.account.toLowerCase());
          }
          if (t) t.pending -= l.lots;
        }
        f.legs = f.legs.filter((l) => keep.has(l.makerId));
        this.finishIoc(t, at);
        break;
      }
      case "key_revoked": {
        const k = `${d.account.toLowerCase()}:${d.key.toLowerCase()}`;
        this.revokedKeys.add(k);
        if (d.source === "signed_revoke") this.offchainRevokedKeys.add(k);
        break;
      }
      case "epoch_floor": {
        const a = String(d.account).toLowerCase();
        const floor = BigInt(d.floor);
        if ((this.epochFloor.get(a) ?? 0n) < floor) this.epochFloor.set(a, floor);
        break;
      }
      case "nonce_seen":
        this.seenNonces.add(d.id);
        break;
    }
  }

  /**
   * An IOC never rests: once nothing of it is pending, whatever did not fill is
   * cancelled. Derived from the log entry itself, so a crash between two writes
   * cannot leave an IOC open after replay.
   */
  private finishIoc(t: Rec | undefined, at: number) {
    if (!t || t.status !== "open" || t.order.tif !== TIF.IOC || t.pending > 0n) return;
    if (t.filled >= t.order.lots) return;
    t.status = "cancelled";
    t.reason = "ioc_remainder";
    t.updatedAt = at;
    this.open.delete(t.id);
  }

  /** Every recorded order of an account, oldest first. */
  ordersOf(account: string): readonly Rec[] {
    return this.ordersByAccount.get(account.toLowerCase()) ?? [];
  }

  /** Every fill an account was matched into, oldest first (a leg dropped later may leave it with none). */
  fillsOf(account: string): readonly FillRec[] {
    return this.fillsByAccount.get(account.toLowerCase()) ?? [];
  }

  fillsIn(seriesId: number): readonly FillRec[] {
    return this.fillsBySeries.get(seriesId) ?? [];
  }

  /** Open orders in time priority, all accounts. */
  openOrders(): Rec[] {
    return [...this.open.values()];
  }

  /** The oldest fill without a verdict yet: in flight, waiting behind it, or being recovered. */
  oldestPendingFill(): FillRec | null {
    for (const f of this.pendingFills.values()) return f;
    return null;
  }

  /**
   * One JSON line per log entry on stdout (LOG_EVENTS=0 turns it off): the
   * time-ordered service record an operator can show for off-chain cancels
   * and fills. Signatures are never written.
   */
  logEvents = process.env.LOG_EVENTS !== "0";

  async record(kind: string, data: any): Promise<number> {
    const seq = await this.db.append(kind, data);
    this.apply(kind, data, seq, Date.now());
    if (this.logEvents && kind !== "nonce_seen") {
      try {
        console.log(`[event] ${JSON.stringify({ at: new Date().toISOString(), seq, kind, ...eventSummary(kind, data) })}`);
      } catch {
        /* logging never stops the matcher */
      }
    }
    return seq;
  }

  // ---------------------------------------------------------------- accounts

  seriesIds(): number[] {
    return [...this.series.keys()];
  }

  /** Series an account has traded on chain, as seen by the indexer since this process started. */
  tradedSeries = new Map<string, Set<number>>();

  noteTrade(seriesId: number, ...accounts: string[]) {
    for (const a of accounts) {
      const k = a.toLowerCase();
      let s = this.tradedSeries.get(k);
      if (!s) this.tradedSeries.set(k, (s = new Set()));
      s.add(seriesId);
    }
  }

  /**
   * The series an account can hold a position on: those of its own orders (every
   * fill has one, and orders are in the persisted log), those the indexer saw it
   * trade, and any the cache holds a position on. A refresh reads only these, so
   * a new account costs 3 chain reads instead of 3 + 2 per listed series.
   */
  seriesIdsFor(account: Address): number[] {
    const k = account.toLowerCase();
    const ids = new Set<number>([...(this.tradedSeries.get(k) ?? []), ...(this.orderSeries.get(k) ?? [])]);
    const cached = this.accounts.get(k);
    if (cached) for (const [id, p] of cached.positions) if (p !== 0n) ids.add(id);
    return [...ids].filter((id) => this.series.has(id)).sort((x, y) => x - y);
  }

  async refreshAccount(account: Address): Promise<AccountChain> {
    const k = account.toLowerCase();
    const a = await this.chain.readAccount(account, this.seriesIdsFor(account));
    // An epoch only rises. A backend behind the one that showed the bump must not
    // bring the old one back, or orders it invalidated would be accepted again.
    const known = this.accounts.get(k)?.epoch ?? 0n;
    if (a.epoch < known) a.epoch = known;
    this.accounts.set(k, a);
    this.accountUsedAt.set(k, Date.now());
    this.emit("balances", { account: k });
    return a;
  }

  async accountState(account: Address): Promise<AccountChain> {
    const k = account.toLowerCase();
    const a = this.accounts.get(k);
    if (!a) return this.refreshAccount(account);
    this.accountUsedAt.set(k, Date.now());
    return a;
  }

  /**
   * Forget accounts nobody has used for a while, and session keys that ended.
   * Anyone can log in with a new key, so this cache would otherwise grow without
   * end. An account stays while it has an open order, a fill without a verdict,
   * a reserve check to run, a position, or a live connection (`connected`).
   * What is dropped is only a copy of chain state.
   */
  evictIdle(connected: (account: string) => boolean, idleMs = ACCOUNT_IDLE_MS): number {
    const busy = new Set<string>(this.deferredReserve);
    const signers = new Set<string>();
    for (const r of this.open.values()) {
      busy.add(r.order.account.toLowerCase());
      signers.add(`${r.order.account}:${r.order.signer}`.toLowerCase());
    }
    for (const f of this.pendingFills.values())
      for (const id of [f.takerId, ...f.legs.map((l) => l.makerId)]) busy.add(id.split(":")[0]);
    let n = 0;
    for (const [k, a] of this.accounts) {
      if (Date.now() - (this.accountUsedAt.get(k) ?? 0) < idleMs || busy.has(k) || connected(k)) continue;
      if ([...a.positions.values()].some((p) => p !== 0n)) continue;
      this.accounts.delete(k);
      this.accountUsedAt.delete(k);
      n++;
    }
    const now = this.now();
    for (const [k, st] of this.sessions) if (!st.revoked && st.expiry <= now && !signers.has(k)) this.sessions.delete(k);
    return n;
  }

  async sessionOf(account: Address, signer: Address, fresh = false) {
    const k = `${account.toLowerCase()}:${signer.toLowerCase()}`;
    let s = this.sessions.get(k);
    if (!s || fresh) {
      s = await this.chain.session(account, signer);
      this.sessions.set(k, s);
    }
    return s;
  }

  remaining(r: Rec): bigint {
    return r.order.lots - r.filled - r.pending;
  }

  /** An order's epoch is live: the chain's current one, and not below an off-chain floor. */
  epochLive(order: Order, chainEpoch: bigint): boolean {
    return order.epoch === chainEpoch && order.epoch >= (this.epochFloor.get(order.account.toLowerCase()) ?? 0n);
  }

  /**
   * An unrevoked, unexpired session key of the account that the engine knows
   * of (chain events or reads). `chainView` counts a key that only a signed
   * revoke stopped off chain as active: the chain still accepts it.
   */
  hasActiveSession(account: Address, chainView = false): boolean {
    const prefix = `${account.toLowerCase()}:`;
    const now = this.now();
    for (const [k, st] of this.sessions) {
      if (!k.startsWith(prefix) || st.revoked || st.expiry <= now) continue;
      if (!this.revokedKeys.has(k) || (chainView && this.offchainRevokedKeys.has(k))) return true;
    }
    return false;
  }

  openOrdersOf(account: Address): Rec[] {
    const a = account.toLowerCase();
    return [...this.open.values()].filter((r) => r.order.account.toLowerCase() === a);
  }

  private signerValid(r: { order: Order; session: boolean }, s?: { expiry: number; revoked: boolean }): boolean {
    if (!r.session) return true;
    if (this.revokedKeys.has(`${r.order.account.toLowerCase()}:${r.order.signer.toLowerCase()}`)) return false;
    return !!s && !s.revoked && s.expiry > this.now();
  }

  /**
   * Cash the matcher holds back for this account: pending legs first, then open
   * orders by sequence, against the chain position. Normal buys reserve their
   * premium; short-closing reduce-only buys reserve only what the released lot
   * collateral does not cover; sells use free long lots first and reserve full
   * collateral for new short lots. Expected premium never reduces it.
   */
  reserveOf(account: Address, extra?: Order): { cash: bigint; closable: bigint; lots: { order: string; close: bigint; cash: bigint }[] } {
    const a = this.accounts.get(account.toLowerCase());
    const acct = account.toLowerCase();
    type Claim = { isBuy: boolean; reduceOnly: boolean; lots: bigint; price: bigint; seriesId: number; id: string };
    const claims: Claim[] = [];
    for (const f of this.pendingFills.values()) {
      const t = this.orders.get(f.takerId);
      if (!t) continue;
      for (const l of f.legs) {
        const m = this.orders.get(l.makerId);
        if (!m) continue;
        if (t.order.account.toLowerCase() === acct)
          claims.push({ isBuy: t.order.isBuy, reduceOnly: t.order.reduceOnly, lots: l.lots, price: l.price, seriesId: t.seriesId, id: t.id });
        if (m.order.account.toLowerCase() === acct)
          claims.push({ isBuy: m.order.isBuy, reduceOnly: false, lots: l.lots, price: l.price, seriesId: m.seriesId, id: m.id });
      }
    }
    for (const r of this.openOrdersOf(account).sort((x, y) => x.seq - y.seq)) {
      const rem = this.remaining(r);
      if (rem > 0n)
        claims.push({ isBuy: r.order.isBuy, reduceOnly: r.order.reduceOnly, lots: rem, price: r.order.limitPrice, seriesId: r.seriesId, id: r.id });
    }
    if (extra)
      claims.push({ isBuy: extra.isBuy, reduceOnly: extra.reduceOnly, lots: extra.lots, price: extra.limitPrice, seriesId: Number(extra.seriesId), id: "candidate" });

    const longAvail = new Map<number, bigint>();
    const shortAvail = new Map<number, bigint>();
    for (const id of this.seriesIds()) {
      const p = a?.positions.get(id) ?? 0n;
      longAvail.set(id, p > 0n ? p : 0n);
      shortAvail.set(id, p < 0n ? -p : 0n);
    }
    let cash = 0n;
    let closable = 0n;
    const lots: { order: string; close: bigint; cash: bigint }[] = [];
    for (const c of claims) {
      const s = this.series.get(c.seriesId);
      if (!s) continue;
      const coll = s.collateralPerLot;
      if (c.isBuy) {
        if (c.reduceOnly) {
          const avail = shortAvail.get(c.seriesId) ?? 0n;
          const n = c.lots < avail ? c.lots : avail;
          shortAvail.set(c.seriesId, avail - n);
          const per = c.price * UNIT - coll;
          const add = per > 0n ? n * per : 0n;
          cash += add;
          if (c.id === "candidate") closable = n;
          lots.push({ order: c.id, close: n, cash: add });
        } else {
          const add = c.lots * c.price * UNIT;
          cash += add;
          lots.push({ order: c.id, close: 0n, cash: add });
        }
      } else {
        const avail = longAvail.get(c.seriesId) ?? 0n;
        const close = c.lots < avail ? c.lots : avail;
        longAvail.set(c.seriesId, avail - close);
        const add = c.reduceOnly ? 0n : (c.lots - close) * coll;
        cash += add;
        if (c.id === "candidate") closable = close;
        lots.push({ order: c.id, close, cash: add });
      }
    }
    return { cash, closable, lots };
  }

  freeOf(account: Address): { balance: bigint; locked: bigint; reserve: bigint; free: bigint } {
    const a = this.accounts.get(account.toLowerCase());
    const balance = a?.balance ?? 0n;
    const locked = a?.locked ?? 0n;
    const reserve = this.reserveOf(account).cash;
    return { balance, locked, reserve, free: balance - locked - reserve };
  }

  // ------------------------------------------------------------------ orders

  private instrumentOf(order: Order): string {
    const s = this.series.get(Number(order.seriesId));
    return s ? instrumentName(s.expiry, s.strike, s.isCall) : `series-${order.seriesId}`;
  }

  /**
   * Refuse an order without writing it down: it is over the rate limit, malformed,
   * or not shown to be signed by its signer. Anyone with a new key can send these
   * without end, so they must cost no log row and no memory. The nonce is not
   * used up: the same order can be sent again. `rec` is what the answer shows.
   */
  refuse(order: Order, sig: Hex, reason: string) {
    const rec = rejectedRec(order, orderToJson(order), sig, reason, this.instrumentOf(order), 0, Date.now());
    return { status: "rejected" as const, reason, order_id: rec.id, rec };
  }

  /**
   * Reject a well-formed, correctly signed order. It goes to the log, so the
   * account's history shows it and its nonce stays used, unless the account has
   * nothing on the clearing or is over its rejections for the minute (both can be
   * repeated for free).
   */
  private async reject(order: Order, sig: Hex, reason: string, instrument: string) {
    const id = key(order.account, order.nonce);
    const acct = order.account.toLowerCase();
    const a = this.accounts.get(acct);
    const holds = (!!a && (a.balance > 0n || a.locked > 0n)) || this.orderSeries.has(acct);
    if (!this.seenNonces.has(id)) {
      if (!holds || !this.rejectionRate.take(acct)) return this.refuse(order, sig, reason);
      await this.record("order_rejected", { order: orderToJson(order), sig, reason, instrument });
    }
    return { status: "rejected" as const, reason, order_id: id };
  }

  /** Every attempt counts against the account's rate, before it waits for the engine or costs a check. */
  async submit(order: Order, sig: Hex, clientOrderId?: string): Promise<{ status: Status; reason?: string; order_id: string; rec?: Rec }> {
    if (!this.orderRate.take(order.account.toLowerCase())) return this.refuse(order, sig, "rate_limited");
    return this.serial(() => this.acceptAndMatch(order, sig, clientOrderId));
  }

  private async acceptAndMatch(order: Order, sig: Hex, clientOrderId?: string) {
    const now = this.now();
    const s = this.series.get(Number(order.seriesId));
    const instrument = this.instrumentOf(order);
    const id = key(order.account, order.nonce);
    // Until the signature is checked nothing is written down (see refuse).
    if (!s || this.hidden.has(s.id) || s.state !== 0) return this.refuse(order, sig, "unknown_instrument");
    if (now >= s.expiry - CUTOFF_BEFORE - MATCH_STOP_BEFORE_CUTOFF) return this.refuse(order, sig, "trading_closed");
    if (this.seenNonces.has(id)) return { status: "rejected" as const, reason: "duplicate_nonce", order_id: id };
    if (clientOrderId && this.seenClientIds.has(`${order.account.toLowerCase()}:${clientOrderId}`))
      return { status: "rejected" as const, reason: "duplicate_client_order_id", order_id: id };
    if (order.lots < 1n || order.lots > LIMITS.maxLotsPerOrder) return this.refuse(order, sig, "bad_amount");
    if (order.limitPrice < 1n) return this.refuse(order, sig, "bad_price");
    if (order.tif !== TIF.GTC && order.tif !== TIF.IOC) return this.refuse(order, sig, "unsupported_tif");
    if (order.reduceOnly && order.tif !== TIF.IOC) return this.refuse(order, sig, "reduce_only_requires_ioc");
    if (Number(order.expiry) <= now) return this.refuse(order, sig, "order_expired");

    let signer: Address;
    try {
      signer = await recoverTypedDataAddress({
        domain: eip712Domain(this.clearing),
        types: ORDER_TYPES,
        primaryType: "Order",
        message: order as any,
        signature: sig,
      });
    } catch {
      return this.refuse(order, sig, "bad_signature");
    }
    if (signer.toLowerCase() !== order.signer.toLowerCase()) return this.refuse(order, sig, "bad_signature");
    const session = order.signer.toLowerCase() !== order.account.toLowerCase();
    if (session) {
      const st = await this.sessionOf(order.account, order.signer);
      if (!this.signerValid({ order, session }, st)) return this.reject(order, sig, "session_invalid", instrument);
    }
    const acct = await this.accountState(order.account);
    if (!this.epochLive(order, acct.epoch)) return this.reject(order, sig, "stale_epoch", instrument);

    if (this.openOrdersOf(order.account).length >= LIMITS.maxOpenOrders) return this.reject(order, sig, "too_many_open_orders", instrument);

    if (session) {
      const mv = this.feeds.markFor(s.expiry, s.strike, s.isCall);
      if (mv.status !== "ok" || !mv.band) return this.reject(order, sig, "mark_unavailable", instrument);
      if (!withinBand(order.isBuy, Number(order.limitPrice), mv.band)) return this.reject(order, sig, "price_band", instrument);
    }

    const before = this.reserveOf(order.account).cash;
    const res = this.reserveOf(order.account, order);
    if (order.reduceOnly && res.closable === 0n) return this.reject(order, sig, "nothing_to_close", instrument);
    const chainFree = acct.balance - acct.locked;
    if (res.cash > chainFree && res.cash > before) return this.reject(order, sig, "insufficient_balance", instrument);

    await this.record("order_accepted", { order: orderToJson(order), sig, instrument, clientOrderId });
    if (this.fault === "exit_after_order_accepted" && order.tif === TIF.IOC) process.kill(process.pid, "SIGKILL");
    const rec = this.orders.get(id)!;
    this.emit("orders", { account: order.account.toLowerCase(), id });

    try {
      await this.match(rec, order.reduceOnly ? res.closable : undefined);
    } catch (err) {
      // Matching did not finish (e.g. an RPC read failed): do not leave this order
      // resting where it may cross the book. Nothing of it is pending unless a
      // fill was already recorded, which then resolves as usual.
      if (rec.status === "open" && this.remaining(rec) > 0n) await this.close(rec, "cancelled", rec.order.tif === TIF.IOC ? "ioc_remainder" : "match_failed");
      throw err;
    }

    if (rec.status === "open" && rec.order.tif === TIF.IOC && this.remaining(rec) > 0n) {
      await this.close(rec, "cancelled", "ioc_remainder");
    }
    this.emit("book", { seriesId: rec.seriesId });
    return { status: rec.status, reason: rec.reason, order_id: id };
  }

  /**
   * Match an incoming (or re-matched) order. One fill carries at most
   * LIMITS.maxLegs makers; a GTC that still crosses after a full fill keeps
   * matching into further fills (an IOC is closed on chain after its first one).
   */
  private async match(taker: Rec, closable?: bigint) {
    for (let round = 0; round < 20; round++) {
      const legs = await this.matchOnce(taker, closable);
      if (legs < LIMITS.maxLegs || taker.order.tif !== TIF.GTC || taker.status !== "open" || this.remaining(taker) <= 0n) return;
    }
  }

  private async matchOnce(taker: Rec, closable?: bigint): Promise<number> {
    const s = this.series.get(taker.seriesId)!;
    let want = this.remaining(taker);
    if (closable !== undefined && closable < want) want = closable;
    if (want <= 0n) return 0;
    const mv = this.feeds.markFor(s.expiry, s.strike, s.isCall);
    const makers = [...this.open.values()]
      .filter(
        (m) =>
          m.seriesId === taker.seriesId &&
          m.order.isBuy !== taker.order.isBuy &&
          m.order.tif === TIF.GTC &&
          m.id !== taker.id &&
          this.remaining(m) > 0n &&
          (taker.order.isBuy ? m.order.limitPrice <= taker.order.limitPrice : m.order.limitPrice >= taker.order.limitPrice),
      )
      .sort((x, y) => {
        const p = taker.order.isBuy ? Number(x.order.limitPrice - y.order.limitPrice) : Number(y.order.limitPrice - x.order.limitPrice);
        return p !== 0 ? p : x.seq - y.seq;
      });

    const legs: LegRec[] = [];
    for (const m of makers) {
      if (want <= 0n || legs.length >= LIMITS.maxLegs) break;
      if (m.order.account.toLowerCase() === taker.order.account.toLowerCase()) {
        await this.close(taker, "cancelled", "self_match");
        break;
      }
      const v = await this.counterCheck(m, m.order.limitPrice, mv);
      if (!v.ok) {
        if (v.close) await this.close(m, v.close.status, v.close.reason);
        continue; // without a valid mark a session maker is skipped, not cancelled
      }
      if (taker.session) {
        if (mv.status !== "ok" || !mv.band) break;
        if (!withinBand(taker.order.isBuy, Number(m.order.limitPrice), mv.band)) break;
      }
      const rem = this.remaining(m);
      const lots = rem < want ? rem : want;
      legs.push({ makerId: m.id, lots, price: m.order.limitPrice });
      want -= lots;
    }
    if (legs.length === 0) return 0;
    const fillId = `fill-${++this.fillCounter}`;
    await this.record("fill_matched", {
      id: fillId,
      takerId: taker.id,
      seriesId: taker.seriesId,
      legs: legs.map((l) => ({ makerId: l.makerId, lots: l.lots.toString(), price: l.price.toString() })),
    });
    this.queue.push(fillId);
    this.emit("fill", { id: fillId });
    this.emit("orders", { account: taker.order.account.toLowerCase(), id: taker.id });
    for (const l of legs) {
      const m = this.orders.get(l.makerId)!;
      this.emit("orders", { account: m.order.account.toLowerCase(), id: m.id });
    }
    return legs.length;
  }

  /**
   * A book left crossed (lots returned to a GTC after a dropped leg or a revert,
   * matching cut short by a crash) is matched again: the later order of the
   * crossed pair acts as the taker. If the pair cannot trade now (no valid mark
   * for a session side, a band), it waits; it is never forced.
   */
  async uncross() {
    return this.serial(async () => {
      for (const id of new Set([...this.open.values()].map((r) => r.seriesId))) {
        const s = this.series.get(id);
        if (!s || s.state !== 0 || this.hidden.has(id) || this.now() >= s.expiry - CUTOFF_BEFORE - MATCH_STOP_BEFORE_CUTOFF) continue;
        for (let i = 0; i < 10; i++) {
          const live = [...this.open.values()].filter((r) => r.seriesId === id && r.order.tif === TIF.GTC && this.remaining(r) > 0n);
          const bid = live.filter((r) => r.order.isBuy).sort((a, b) => Number(b.order.limitPrice - a.order.limitPrice) || a.seq - b.seq)[0];
          const ask = live.filter((r) => !r.order.isBuy).sort((a, b) => Number(a.order.limitPrice - b.order.limitPrice) || a.seq - b.seq)[0];
          if (!bid || !ask || bid.order.limitPrice < ask.order.limitPrice) break;
          const taker = bid.seq > ask.seq ? bid : ask;
          const before = this.fills.size;
          const status = taker.status;
          await this.match(taker);
          if (this.fills.size === before && taker.status === status) break; // cannot trade now
          this.emit("book", { seriesId: id });
        }
      }
    });
  }

  /**
   * Can this resting order still trade at `price` under its own rules? Order
   * expiry, session validity, epoch, and for session orders a valid mark with
   * the price on the safe side of the band. `close` says how to retire it; a
   * missing mark only skips a session order.
   */
  async counterCheck(
    r: Rec,
    price: bigint,
    mv: { status: string; band: { floor: number; cap: number } | null },
    opts: { freshSession?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; why: string; close?: { status: "cancelled" | "expired"; reason: string } }> {
    const now = this.now();
    if (Number(r.order.expiry) <= now) return { ok: false, why: "order_expired", close: { status: "expired", reason: "order_expired" } };
    if (r.session) {
      const st = await this.sessionOf(r.order.account, r.order.signer, opts.freshSession);
      if (!this.signerValid(r, st)) {
        const reason = st && st.expiry <= now && !st.revoked ? "session_expired" : "session_revoked";
        return { ok: false, why: reason, close: { status: "cancelled", reason } };
      }
    }
    const a = await this.accountState(r.order.account);
    if (!this.epochLive(r.order, a.epoch)) return { ok: false, why: "invalidated", close: { status: "cancelled", reason: "invalidated" } };
    if (r.session) {
      if (mv.status !== "ok" || !mv.band) return { ok: false, why: "mark_unavailable" };
      if (!withinBand(r.order.isBuy, Number(price), mv.band))
        return { ok: false, why: "price_band", close: { status: "cancelled", reason: "price_band" } };
    }
    return { ok: true };
  }

  /**
   * Pre-send check for a matched fill that has not been broadcast: re-run both
   * sides' conditions against the current mark, band and session state. Legs
   * that no longer qualify are dropped (`fill_amended`); if none is left the
   * caller gives the fill up locally. Nothing has reached the chain yet.
   */
  async preflight(fillId: string): Promise<{ action: "send"; amended: boolean } | { action: "skip" } | { action: "drop"; why: string }> {
    const f = this.fills.get(fillId);
    if (!f || f.status !== "matched") return { action: "skip" };
    const s = this.series.get(f.seriesId)!;
    if (this.now() >= s.expiry - CUTOFF_BEFORE - MATCH_STOP_BEFORE_CUTOFF) return { action: "drop", why: "trading_closed" };
    const mv = this.feeds.markFor(s.expiry, s.strike, s.isCall);
    const taker = this.orders.get(f.takerId)!;
    // The taker's own conditions, without its band (checked per leg price below).
    const tv = await this.counterCheck(taker, taker.order.limitPrice, { status: "ok", band: { floor: 0, cap: Number.MAX_SAFE_INTEGER } }, { freshSession: true });
    if (!tv.ok) {
      if (tv.close) await this.close(taker, tv.close.status, tv.close.reason);
      return { action: "drop", why: tv.why };
    }
    const keep: string[] = [];
    const closes: { r: Rec; status: "cancelled" | "expired"; reason: string }[] = [];
    let why = "";
    let takerOutOfBand = false;
    for (const l of f.legs) {
      const m = this.orders.get(l.makerId)!;
      const v = await this.counterCheck(m, l.price, mv, { freshSession: true });
      if (!v.ok) {
        why ||= v.why;
        if (v.close) closes.push({ r: m, ...v.close });
        continue;
      }
      if (taker.session && (mv.status !== "ok" || !mv.band || !withinBand(taker.order.isBuy, Number(l.price), mv.band))) {
        why ||= mv.status !== "ok" ? "mark_unavailable" : "price_band";
        // The taker's own limit is past the leg price, so it is out of band too: retire it.
        if (mv.status === "ok" && mv.band) takerOutOfBand = true;
        continue;
      }
      keep.push(l.makerId);
    }
    if (takerOutOfBand && taker.order.tif === TIF.GTC) closes.push({ r: taker, status: "cancelled", reason: "price_band" });
    if (keep.length === 0) {
      for (const c of closes) await this.close(c.r, c.status, c.reason);
      return { action: "drop", why: why || "presend_check" };
    }
    // Dropped legs stop being pending; an IOC taker's unfillable rest is cancelled
    // by the log entry itself (finishIoc runs when nothing is pending).
    const amended = keep.length < f.legs.length;
    if (amended) await this.record("fill_amended", { id: f.id, keep, why });
    for (const c of closes) await this.close(c.r, c.status, c.reason);
    return { action: "send", amended };
  }

  /** Resting counter orders a reduce-only exit could trade against right now, best first. */
  async executableLevels(seriesId: number, exitIsBuy: boolean, exclude: Address) {
    const s = this.series.get(seriesId)!;
    const mv = this.feeds.markFor(s.expiry, s.strike, s.isCall);
    const levels = new Map<number, number>();
    const team = new Map<number, number>();
    let skipped = 0;
    let blockedByOwnOrder: number | null = null;
    // Walk the counter side in matching priority: an exit stops at the user's own
    // order (self-match), so nothing behind it is reachable.
    const counter = [...this.open.values()]
      .filter((m) => m.seriesId === seriesId && m.order.tif === TIF.GTC && m.order.isBuy !== exitIsBuy && this.remaining(m) > 0n)
      .sort((x, y) => {
        const p = exitIsBuy ? Number(x.order.limitPrice - y.order.limitPrice) : Number(y.order.limitPrice - x.order.limitPrice);
        return p !== 0 ? p : x.seq - y.seq;
      });
    let legs = 0;
    let singleOrderLots = 0;
    for (const m of counter) {
      if (m.order.account.toLowerCase() === exclude.toLowerCase()) {
        blockedByOwnOrder = Number(m.order.limitPrice);
        break;
      }
      const rem = this.remaining(m);
      const v = await this.counterCheck(m, m.order.limitPrice, mv);
      // One order fills against at most LIMITS.maxLegs makers.
      if (v.ok && legs < LIMITS.maxLegs) {
        legs++;
        singleOrderLots += Number(rem);
      }
      if (!v.ok) {
        skipped += Number(rem);
        continue;
      }
      const p = Number(m.order.limitPrice);
      levels.set(p, (levels.get(p) ?? 0) + Number(rem));
      if (this.isTeam(m.order.account)) team.set(p, (team.get(p) ?? 0) + Number(rem));
    }
    const known = this.teamMaker !== null;
    const out = [...levels.entries()].map(([price, lots]) => ({ price, lots, team_lots: known ? (team.get(price) ?? 0) : null }));
    out.sort((a, b) => (exitIsBuy ? a.price - b.price : b.price - a.price));
    return {
      levels: out,
      mark: mv.mark,
      mark_status: mv.status,
      band: mv.band,
      not_executable_lots: skipped,
      blocked_by_own_order: blockedByOwnOrder,
      single_order_lots: singleOrderLots,
    };
  }

  async close(r: Rec, status: Exclude<Status, "open" | "filled" | "rejected">, reason: string) {
    if (r.status !== "open") return;
    await this.record("order_closed", { id: r.id, status, reason });
    this.emit("orders", { account: r.order.account.toLowerCase(), id: r.id });
    this.emit("book", { seriesId: r.seriesId });
  }

  async cancel(account: Address, nonce: bigint) {
    return this.serial(async () => {
      const r = this.orders.get(key(account, nonce));
      if (!r || r.order.account.toLowerCase() !== account.toLowerCase()) return { ok: false, reason: "unknown_order" };
      if (r.status !== "open") return { ok: false, reason: `already_${r.status}` };
      await this.close(r, "cancelled", "user");
      return { ok: true, remaining_cancelled: this.remaining(r).toString() };
    });
  }

  async cancelAll(account: Address, seriesId?: number) {
    return this.serial(async () => {
      let n = 0;
      for (const r of this.openOrdersOf(account)) {
        if (seriesId !== undefined && r.seriesId !== seriesId) continue;
        await this.close(r, "cancelled", "user");
        n++;
      }
      return { cancelled: n };
    });
  }

  // -------------------------------------------------------- chain events in

  async onSessionRevoked(account: Address, sessionKey: Address) {
    return this.serial(async () => {
      const k = `${account.toLowerCase()}:${sessionKey.toLowerCase()}`;
      this.sessions.set(k, { expiry: 0, revoked: true });
      if (!this.revokedKeys.has(k)) await this.record("key_revoked", { account, key: sessionKey });
      for (const r of [...this.open.values()]) {
        if (r.session && `${r.order.account}:${r.order.signer}`.toLowerCase() === k) {
          await this.close(r, "cancelled", "session_revoked");
        }
      }
    });
  }

  /**
   * A valid signed AccountRevoke, applied before (and whether or not) its
   * transaction is sent: the key's open orders are cancelled `session_revoked`
   * and the key is refused from now on (the same `key_revoked` entry a chain
   * revoke writes); with a bump (`chainEpoch`, the caller's fresh read of the
   * account's epoch), every open order of the account is cancelled
   * `invalidated` and orders below the next epoch are refused until the chain
   * catches up. Both are in the log, so they survive a restart. No chain read
   * runs here, inside the engine lock. Returns how many orders were cancelled.
   */
  async offchainRevoke(account: Address, sessionKey: Address | null, chainEpoch: bigint | null): Promise<number> {
    return this.serial(async () => {
      let n = 0;
      const acct = account.toLowerCase();
      if (sessionKey) {
        const k = `${acct}:${sessionKey.toLowerCase()}`;
        if (!this.revokedKeys.has(k)) await this.record("key_revoked", { account, key: sessionKey, source: "signed_revoke" });
        for (const r of this.openOrdersOf(account)) {
          if (r.session && r.order.signer.toLowerCase() === sessionKey.toLowerCase()) {
            await this.close(r, "cancelled", "session_revoked");
            n++;
          }
        }
      }
      if (chainEpoch !== null) {
        // The floor is the epoch the chain will have once this revoke lands. A
        // lagging RPC backend can return an older epoch than the indexer has
        // already seen, so the higher of the two is used.
        const cached = this.accounts.get(acct)?.epoch ?? 0n;
        const floor = (chainEpoch > cached ? chainEpoch : cached) + 1n;
        if ((this.epochFloor.get(acct) ?? 0n) < floor) await this.record("epoch_floor", { account, floor: floor.toString(), source: "signed_revoke" });
        for (const r of this.openOrdersOf(account)) {
          await this.close(r, "cancelled", "invalidated");
          n++;
        }
      }
      return n;
    });
  }

  /**
   * The account's epoch was bumped. `epoch` is the one the event carries: a
   * backend that has not seen that block yet still answers the old one.
   */
  async onEpoch(account: Address, epoch: bigint = 0n) {
    return this.serial(async () => {
      const a = await this.refreshAccount(account);
      if (a.epoch < epoch) a.epoch = epoch;
      for (const r of this.openOrdersOf(account)) {
        if (r.order.epoch < a.epoch) await this.close(r, "cancelled", "invalidated");
      }
    });
  }

  /**
   * Read the session of every open order whose key the engine does not know:
   * after a restart that is all of them, and sweepExpired can only retire an
   * order whose session end it knows. Not under the engine lock (chain reads).
   */
  async loadOpenSessions(): Promise<void> {
    const todo = new Map<string, Order>();
    for (const r of this.open.values()) {
      const k = `${r.order.account}:${r.order.signer}`.toLowerCase();
      if (r.session && !this.sessions.has(k)) todo.set(k, r.order);
    }
    for (const o of todo.values()) {
      const st = await this.sessionOf(o.account, o.signer);
      if (st.revoked) await this.onSessionRevoked(o.account, o.signer);
    }
  }

  async onOrderClosed(account: Address, nonce: bigint) {
    return this.serial(async () => {
      const id = key(account, nonce);
      const r = this.orders.get(id);
      if (r) await this.close(r, "cancelled", "onchain_cancel");
      else if (!this.seenNonces.has(id)) await this.record("nonce_seen", { id });
    });
  }

  /** Does this account have a fill whose outcome is not known yet? */
  hasPendingFill(account: Address): boolean {
    const a = account.toLowerCase();
    for (const f of this.pendingFills.values()) {
      if (this.orders.get(f.takerId)?.order.account.toLowerCase() === a) return true;
      for (const l of f.legs) if (this.orders.get(l.makerId)?.order.account.toLowerCase() === a) return true;
    }
    return false;
  }

  /**
   * After a withdrawal (or any balance drop), cancel the newest orders that hold
   * cash until the reserve fits. While a fill of this account is unresolved the
   * chain balance may already include it while its legs are still reserved, so
   * the check waits: the submitter runs it again when the fill has a verdict.
   */
  /**
   * Deferred reserve checks whose fills are resolved but whose check did not
   * run (an RPC error in the follow-up, for instance) are retried here; an
   * account leaves the set only once its check has run.
   */
  async retryDeferredReserve() {
    for (const a of [...this.deferredReserve]) {
      if (this.hasPendingFill(a as Address)) continue;
      await this.enforceReserve(a as Address).catch((err) => console.error("[reserve] retry:", (err as Error).message));
    }
  }

  async enforceReserve(account: Address) {
    return this.serial(async () => {
      const a = await this.refreshAccount(account);
      if (this.hasPendingFill(account)) {
        this.deferredReserve.add(account.toLowerCase());
        return;
      }
      this.deferredReserve.delete(account.toLowerCase());
      for (const r of this.openOrdersOf(account).sort((x, y) => y.seq - x.seq)) {
        const res = this.reserveOf(account);
        if (res.cash <= a.balance - a.locked) break;
        if (r.pending > 0n && this.remaining(r) === 0n) continue;
        // Orders that hold no cash (sells covered by long lots) do not help; leave them.
        const holds = res.lots.filter((l) => l.order === r.id).reduce((x, l) => x + l.cash, 0n);
        if (holds === 0n) continue;
        await this.close(r, "cancelled", "insufficient_balance");
      }
    });
  }

  /** Cut-off, order expiry and session expiry. */
  async sweepExpired() {
    return this.serial(async () => {
      const now = this.now();
      for (const r of [...this.open.values()]) {
        const s = this.series.get(r.seriesId);
        if (s && now >= s.expiry - CUTOFF_BEFORE) await this.close(r, "expired", "cutoff");
        else if (Number(r.order.expiry) <= now) await this.close(r, "expired", "order_expired");
        else if (r.session) {
          const st = this.sessions.get(`${r.order.account}:${r.order.signer}`.toLowerCase());
          if (st && !st.revoked && st.expiry <= now) await this.close(r, "cancelled", "session_expired");
        }
      }
    });
  }

  // ------------------------------------------------------------------ views

  /**
   * Aggregated resting depth. `team_lots` is the part of a level's lots that
   * belongs to the team maker, so the terminal can label it; null when no team
   * maker is set. No other account is identified.
   */
  book(seriesId: number) {
    const lv = (isBuy: boolean) => {
      const m = new Map<string, { lots: bigint; team: bigint }>();
      for (const r of this.open.values()) {
        if (r.seriesId !== seriesId || r.order.isBuy !== isBuy || r.order.tif !== TIF.GTC) continue;
        const rem = this.remaining(r);
        if (rem <= 0n) continue;
        const k = r.order.limitPrice.toString();
        const cur = m.get(k) ?? { lots: 0n, team: 0n };
        cur.lots += rem;
        if (this.isTeam(r.order.account)) cur.team += rem;
        m.set(k, cur);
      }
      const known = this.teamMaker !== null;
      const levels = [...m.entries()].map(([p, l]) => ({ price: Number(p), lots: Number(l.lots), team_lots: known ? Number(l.team) : null }));
      levels.sort((a, b) => (isBuy ? b.price - a.price : a.price - b.price));
      let cum = 0;
      return levels.map((x) => ({ price: x.price, lots: x.lots, cumulative: (cum += x.lots), team_lots: x.team_lots }));
    };
    return { bids: lv(true), asks: lv(false) };
  }

  orderView(r: Rec) {
    return {
      order_id: r.id,
      instrument_name: r.instrument,
      series_id: r.seriesId,
      direction: r.order.isBuy ? "buy" : "sell",
      amount_lots: Number(r.order.lots),
      amount_btc: (Number(r.order.lots) / 100).toFixed(2),
      limit_price: Number(r.order.limitPrice),
      time_in_force: Object.entries(TIF).find(([, v]) => v === r.order.tif)?.[0].toLowerCase(),
      reduce_only: r.order.reduceOnly,
      filled_lots: Number(r.filled),
      pending_lots: Number(r.pending),
      order_status: r.status,
      cancel_reason: r.reason ?? null,
      signed_by: r.session ? "session" : "account",
      nonce: r.order.nonce.toString(),
      creation_timestamp: r.createdAt,
      last_update_timestamp: r.updatedAt,
      client_order_id: r.clientOrderId ?? null,
    };
  }

  fillView(f: FillRec) {
    const t = this.orders.get(f.takerId);
    return {
      fill_id: f.id,
      status: f.status,
      tx_hash: f.txHash ?? null,
      reason: f.reason ?? null,
      instrument_name: t?.instrument,
      taker: t?.order.account,
      taker_order_id: f.takerId,
      taker_direction: t?.order.isBuy ? "buy" : "sell",
      legs: f.legs.map((l) => ({
        maker: this.orders.get(l.makerId)?.order.account,
        // The team maker is on this leg, as its maker or as the fill's taker; null when no team maker is set.
        team_maker: this.teamMaker === null ? null : !!(this.isTeam(this.orders.get(l.makerId)?.order.account) || this.isTeam(t?.order.account)),
        maker_order_id: l.makerId,
        lots: Number(l.filled ?? l.lots),
        planned_lots: Number(l.lots),
        price: Number(l.price),
      })),
      timestamp: f.at,
    };
  }
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

function rejectedRec(order: Order, json: OrderJson, sig: Hex, reason: string, instrument: string, seq: number, at: number): Rec {
  return {
    id: key(order.account, order.nonce),
    order,
    json,
    sig,
    instrument,
    seriesId: Number(order.seriesId),
    session: order.signer.toLowerCase() !== order.account.toLowerCase(),
    seq,
    status: "rejected",
    reason,
    filled: 0n,
    pending: 0n,
    createdAt: at,
    updatedAt: at,
  };
}

/** The loggable part of a log entry: ids, sides, sizes, prices, reasons, hashes; no signatures. */
function eventSummary(kind: string, d: any): Record<string, unknown> {
  const o = d?.order;
  const orderPart = o
    ? {
        order_id: key(o.account, o.nonce),
        instrument: d.instrument,
        side: o.isBuy ? "buy" : "sell",
        lots: o.lots,
        price: o.limitPrice,
        tif: Object.entries(TIF).find(([, v]) => v === Number(o.tif))?.[0].toLowerCase(),
        reduce_only: o.reduceOnly,
        signed_by: String(o.signer).toLowerCase() === String(o.account).toLowerCase() ? "account" : "session",
      }
    : {};
  switch (kind) {
    case "order_accepted":
      return orderPart;
    case "order_rejected":
      return { ...orderPart, reason: d.reason };
    case "order_closed":
      return { order_id: d.id, status: d.status, reason: d.reason ?? null };
    case "fill_matched":
      return { fill_id: d.id, taker: d.takerId, series_id: d.seriesId, legs: d.legs };
    case "fill_amended":
      return { fill_id: d.id, keep: d.keep, why: d.why };
    case "fill_confirmed":
      return { fill_id: d.id, tx: d.txHash, actual: d.actual ?? null };
    case "fill_reverted":
      return { fill_id: d.id, reason: d.reason, tx: d.txHash ?? null };
    case "key_revoked":
      return { account: d.account, key: d.key, source: d.source ?? "chain" };
    case "epoch_floor":
      return { account: d.account, floor: d.floor, source: d.source ?? null };
    default:
      return {};
  }
}
