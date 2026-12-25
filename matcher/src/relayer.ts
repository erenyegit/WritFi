import { createHash, randomBytes } from "node:crypto";

import { encodeFunctionData, formatEther, getAddress, hashTypedData, isAddress, parseEventLogs, parseTransaction, recoverAddress } from "viem";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { ACCOUNT_REVOKE_TYPES, SESSION_GRANT_TYPES, eip712Domain, type Address, type Hex } from "../shared/orders.ts";
import { TransportError, safeError, type Chain, type Sender, type SignedTx } from "./chain.ts";
import type { Config, RelayerConfig } from "./config.ts";
import { RELAY_TERMINAL, type Db, type RelayRequestRow, type RelayTxRow } from "./db.ts";
import type { Engine } from "./engine.ts";

/** The clearing contract's MAX_SIG_DEADLINE and MAX_SESSION_TTL. */
export const MAX_SIG_DEADLINE_S = 3_600;
export const MAX_SESSION_TTL_S = 7 * 86_400;

const RECEIPT_POLL_MS = 200;
// Local tests may shorten the drop check (MATCHER_DROP_CHECK_MS), as for fills; 30 s otherwise.
const DROP_CHECK_AFTER_MS = Number(process.env.MATCHER_DROP_CHECK_MS || 30_000);
const RETRY_MS = 1_000;
/** How long a grant or revoke call waits for its transaction hash before it answers "queued". */
const REPLY_WAIT_MS = 1_500;
const REFRESH_MS = 10_000;
// A request that cannot even be checked or signed (a node error that does not go
// away) is given up after this many tries in a row, so it cannot hold its
// sender's queue until its deadline. Only tries while nothing of it is live
// count: while a transaction may land, only the chain decides.
const MAX_UNSIGNED_ATTEMPTS = Number(process.env.MATCHER_MAX_UNSIGNED_ATTEMPTS || 60);
// Requests checked one at a time per kind may wait at most this many deep; beyond
// it a call is answered "busy" at once, so a flood cannot queue without bound.
const MAX_LOCK_WAITERS = (() => {
  const n = Number(process.env.MATCHER_RELAY_MAX_WAITERS || 50);
  return Number.isInteger(n) && n > 0 ? n : 50;
})();
/** A transaction signed by an earlier key of a lane is given up this long after its deadline (it can only revert then). */
const FOREIGN_GRACE_S = 60;
/** How far back to look for the transaction that carried a superseded request. */
const LOOKBACK_BLOCKS = 20_000n;
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const U64 = 2n ** 64n - 1n;
const U256 = 2n ** 256n - 1n;
const ZERO = "0x0000000000000000000000000000000000000000";
const LIVE_TX = new Set(["signed", "broadcast", "refused"]);

/** JSON-RPC error codes of the relay methods. */
export const RELAY_ERR = {
  disabled: -32010,
  badSignature: -32011,
  badDeadline: -32012,
  nonceUsed: -32013,
  rateLimited: -32014,
  budget: -32015,
  wouldRevert: -32016,
  notSponsored: -32017,
  /** Temporary: too many requests being checked, or a revoke of this account still pending. Retry; not a daily limit. */
  busy: -32018,
  unavailable: -32603,
  invalidParams: -32602,
} as const;

export class RelayError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    this.data = data;
  }
}

type Kind = "grant" | "revoke";
type Why = { name: string; args: readonly unknown[] };

interface Grant {
  account: Address;
  sessionKey: Address;
  sessionExpiry: bigint;
  claimFaucet: boolean;
  deadline: bigint;
  nonce: bigint;
}

interface Revoke {
  account: Address;
  sessionKey: Address;
  bumpEpoch: boolean;
  deadline: bigint;
  nonce: bigint;
}

/** One sending key, its queue and its serial worker: one transaction in flight at a time. */
interface Lane {
  kind: Kind;
  sender: Sender;
  queue: string[];
  running: boolean;
  /** Local test hook: hold the queue (nothing new is signed while held). */
  hold: boolean;
  inFlight: string | null;
  /** When the worker took up the request in flight (kept across its retries). */
  inFlightSince: number | null;
  balance: bigint | null;
}

/** A request that is not finished: it holds its action nonce and a share of today's gas budget. */
interface Pending {
  kind: Kind;
  account: string;
  nonce: string;
  faucet: boolean;
  /** Worst-case cost held against the budget until the receipt says what it cost. */
  reserve: bigint;
  /** When it was accepted (ms). */
  since: number;
}

interface Pool {
  used: bigint;
  total: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const usd = (v: bigint) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")}`;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function dayStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addressParam(v: unknown, name: string): Address {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new RelayError(RELAY_ERR.invalidParams, `${name} is not an address`);
  return getAddress(v) as Address;
}

function uintParam(v: unknown, name: string, limit: bigint): bigint {
  if (typeof v !== "string" || !/^\d{1,78}$/.test(v)) throw new RelayError(RELAY_ERR.invalidParams, `${name} must be a decimal string`);
  const n = BigInt(v);
  if (n > limit) throw new RelayError(RELAY_ERR.invalidParams, `${name} is out of range`);
  return n;
}

function boolParam(v: unknown, name: string): boolean {
  if (typeof v !== "boolean") throw new RelayError(RELAY_ERR.invalidParams, `${name} must be true or false`);
  return v;
}

function signatureParam(v: unknown): Hex {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(v)) throw new RelayError(RELAY_ERR.invalidParams, "signature must be 65 bytes of hex");
  return v as Hex;
}

/**
 * The contract's rule (OpenZeppelin ECDSA.tryRecover): 65 bytes, v 27 or 28,
 * s in the lower half of the curve order, recovering to the account itself.
 */
async function checkSignature(digest: Hex, signature: Hex, account: Address) {
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = parseInt(signature.slice(130, 132), 16);
  if (s === 0n || s > HALF_N || (v !== 27 && v !== 28)) throw new RelayError(RELAY_ERR.badSignature, "bad signature: it must have a low s value and v 27 or 28");
  let rec: string;
  try {
    rec = await recoverAddress({ hash: digest, signature });
  } catch {
    throw new RelayError(RELAY_ERR.badSignature, "bad signature");
  }
  if (rec.toLowerCase() !== account.toLowerCase()) throw new RelayError(RELAY_ERR.badSignature, "bad signature: it was not signed by the account");
}

/** A decoded revert as a sentence the terminal can show as it is. */
export function revertText(why: Why): string {
  switch (why.name) {
    case "FaucetCooldown": {
      const at = Number(why.args[0] ?? 0);
      return `faucet already claimed in the last 24 h${at ? ` (available again at ${new Date(at * 1000).toISOString()})` : ""}`;
    }
    case "SessionLimit":
      return "too many session keys: the account already has 5 active ones";
    case "BadSession":
      return "bad session expiry or key: the expiry must be in the future and at most 7 days ahead, the key neither zero nor the account";
    case "KeyRevokedForever":
      return "this session key was revoked and can never be registered again";
    case "BadDeadline":
      return "bad deadline";
    case "ActionNonceUsed":
      return "action nonce already used";
    case "BadSignature":
      return "bad signature";
    default:
      return `the transaction would revert (${why.name})`;
  }
}

/**
 * Sponsored (zero-ETH) participation: the relayer sends an account's signed
 * SessionGrant or AccountRevoke and pays the gas. The relayer has no role on
 * chain and never sees a user key; the signature is the authority.
 *
 * Two sending keys, each with its own nonce sequence and serial worker: one
 * for grants, one for revokes only, so a pending grant never delays a revoke.
 * Every request is written (id = the signed struct's EIP-712 digest) before
 * the call returns; every signed transaction is written before it is
 * broadcast. From then on only the chain decides: a crash, a lost response or
 * a timeout never makes a second transaction for a request whose first one
 * may still land. A new transaction is signed only after the old one is shown
 * dropped (the sender's nonce used by another transaction, none of ours known,
 * over three polls) and the account's action nonce is still unused.
 *
 * A valid revoke that has something to stop (open orders, or a key or bump
 * the chain would still honour) stops the key's (or the account's) orders off
 * chain at once, before any limit is checked; sponsoring the transaction is a
 * separate decision, made from chain state, with its own limits and budget.
 */
export class Relayer {
  readonly enabled: boolean;
  lastError: string | null = null;

  private cfg: Config;
  private rc: RelayerConfig | null;
  private engine: Engine;
  private chain: Chain;
  private db: Db;
  private fault: string;
  private join: Lane | null = null;
  private revokeLane: Lane | null = null;
  private pending = new Map<string, Pending>();
  /** Requests found unfinished at start; recovering until each has a verdict. */
  private recovered = new Set<string>();
  /** Cost of the last landed transaction per kind; a floor for the next reservation (it includes the L1 data fee). */
  private lastSpent: Record<Kind, bigint> = { grant: 0n, revoke: 0n };
  /** Last reservation estimate per kind, for relay_info's budget flags. */
  private lastEstimate: Record<Kind, bigint> = { grant: 0n, revoke: 0n };
  private locks: Record<Kind, Promise<unknown>> = { grant: Promise.resolve(), revoke: Promise.resolve() };
  private waiters: Record<Kind, number> = { grant: 0, revoke: 0 };
  private salt = "";
  private faucetAmount = 25_000_000_000n;
  private budgetCache: { day: string; join: Pool; revoke: Pool } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(cfg: Config, engine: Engine, chain: Chain, db: Db, opts: { fault?: string } = {}) {
    this.cfg = cfg;
    this.rc = cfg.relayer;
    this.enabled = !!cfg.relayer;
    this.engine = engine;
    this.chain = chain;
    this.db = db;
    this.fault = opts.fault ?? "";
    if (this.rc) {
      const lane = (kind: Kind, key: Hex): Lane => ({ kind, sender: chain.sender(key), queue: [], running: false, hold: false, inFlight: null, inFlightSince: null, balance: null });
      this.join = lane("grant", this.rc.joinKey);
      this.revokeLane = lane("revoke", this.rc.revokeKey);
      this.lastEstimate = { grant: this.rc.minReserveWei, revoke: this.rc.minReserveWei };
    }
  }

  /** Load the IP salt and, when enabled, every unfinished request into its sender's queue (oldest first). */
  async init() {
    this.salt = (await this.db.getMeta<string>("relay_ip_salt")) ?? "";
    if (!this.salt) {
      this.salt = randomBytes(32).toString("hex");
      await this.db.setMeta("relay_ip_salt", this.salt);
    }
    try {
      this.faucetAmount = BigInt(await this.chain.client.readContract({ address: this.cfg.token, abi: tokenAbi, functionName: "FAUCET_AMOUNT" }));
    } catch {
      /* the constant is 25,000; keep it */
    }
    if (!this.enabled) return;
    for (const k of ["grant", "revoke"] as const) this.lastSpent[k] = (await this.db.lastRelaySpent(k)) ?? 0n;
    for (const r of await this.db.openRelayRequests()) {
      const lane = this.laneOf(r.kind);
      let reserve = BigInt(r.reserve_wei);
      for (const t of await this.db.relayTxs(r.id)) {
        if (!LIVE_TX.has(t.status)) continue;
        reserve = max(reserve, BigInt(t.reserved_wei));
        if (!sameAddress(t.sender, lane.sender.address))
          console.error(`[relayer] ${r.id}: its transaction ${t.hash} is from an earlier ${r.kind} key (${t.sender}); following its receipt only`);
      }
      this.pending.set(r.id, { kind: r.kind, account: r.account, nonce: r.action_nonce, faucet: r.kind === "grant" && !!r.payload?.struct?.claimFaucet, reserve, since: r.created_at.getTime() });
      this.recovered.add(r.id);
      lane.queue.push(r.id);
    }
    if (this.recovered.size) console.error(`[relayer] resuming ${this.recovered.size} unfinished request(s)`);
  }

  start() {
    if (!this.enabled) return;
    this.kick(this.revokeLane!);
    this.kick(this.join!);
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private laneOf(kind: Kind): Lane {
    return kind === "grant" ? this.join! : this.revokeLane!;
  }

  private needEnabled() {
    if (!this.enabled) throw new RelayError(RELAY_ERR.disabled, "relay disabled: sponsored transactions are off on this matcher");
  }

  /**
   * Requests of one kind are accepted one at a time, so limits, budget and
   * duplicates are checked against settled state. At most MAX_LOCK_WAITERS
   * wait; beyond that the call is refused at once and nothing is recorded.
   */
  private serialFor<T>(kind: Kind, fn: () => Promise<T>): Promise<T> {
    if (this.waiters[kind] >= MAX_LOCK_WAITERS)
      return Promise.reject(new RelayError(RELAY_ERR.busy, "busy, retry: too many sponsored requests are being checked right now; nothing was recorded"));
    this.waiters[kind]++;
    const job = () => fn().finally(() => this.waiters[kind]--);
    const run = this.locks[kind].then(job, job);
    this.locks[kind] = run.catch(() => undefined);
    return run;
  }

  ipHash(ip: string | null): string | null {
    if (!ip) return null;
    return createHash("sha256").update(this.salt).update(ip).digest("hex").slice(0, 32);
  }

  // --------------------------------------------------------------- API

  async info(p: { account?: unknown } = {}, ip: string | null = null) {
    const out: any = {
      enabled: this.enabled,
      join_sender: this.join?.sender.address ?? null,
      revoke_sender: this.revokeLane?.sender.address ?? null,
      faucet_amount: usd(this.faucetAmount),
      max_session_ttl_s: MAX_SESSION_TTL_S,
      max_deadline_s: MAX_SIG_DEADLINE_S,
      budget: { join_ok: false, revoke_ok: false },
    };
    if (this.enabled) {
      const b = await this.budget();
      out.budget = {
        join_ok: b.join.used + this.lastEstimate.grant <= b.join.total && b.join.used < b.join.total,
        revoke_ok: b.revoke.used + this.lastEstimate.revoke <= b.revoke.total && b.revoke.used < b.revoke.total,
      };
    }
    if (p?.account !== undefined && p.account !== null) {
      const account = addressParam(p.account, "account");
      const lower = account.toLowerCase();
      let cooldown: number;
      try {
        cooldown = await this.chain.faucetCooldown(account);
      } catch {
        throw new RelayError(RELAY_ERR.unavailable, "chain RPC unavailable; try again");
      }
      const faucetPending = [...this.pending.values()].some((x) => x.kind === "grant" && x.faucet && x.account === lower);
      let joinsLeft = 0;
      let revokesLeft = 0;
      if (this.rc) {
        const since = dayStart();
        joinsLeft = Math.max(0, this.rc.joinsPerAccountDay - (await this.db.countRelayRequests("grant", { account: lower }, since)));
        const h = this.ipHash(ip);
        if (h) joinsLeft = Math.min(joinsLeft, Math.max(0, this.rc.joinsPerIpDay - (await this.db.countRelayRequests("grant", { ipHash: h }, since))));
        revokesLeft = Math.max(0, this.rc.revokesPerAccountDay - (await this.db.countRelayRequests("revoke", { account: lower }, since)));
        if (h) revokesLeft = Math.min(revokesLeft, Math.max(0, this.rc.revokesPerIpDay - (await this.db.countRelayRequests("revoke", { ipHash: h }, since))));
      }
      out.account = {
        faucet_ready: cooldown === 0 && !faucetPending,
        faucet_cooldown_s: cooldown,
        joins_left_today: joinsLeft,
        revokes_left_today: revokesLeft,
        has_active_session: this.engine.hasActiveSession(account),
        open_orders: this.engine.openOrdersOf(account).length,
      };
    }
    return out;
  }

  /** public/relay_session_grant: check a signed SessionGrant, record it and queue it on the join sender. */
  async grant(p: any, ip: string | null) {
    this.needEnabled();
    const raw = p?.grant;
    if (!raw || typeof raw !== "object") throw new RelayError(RELAY_ERR.invalidParams, "grant is required");
    const g: Grant = {
      account: addressParam(raw.account, "grant.account"),
      sessionKey: addressParam(raw.sessionKey, "grant.sessionKey"),
      sessionExpiry: uintParam(raw.sessionExpiry, "grant.sessionExpiry", U64),
      claimFaucet: boolParam(raw.claimFaucet, "grant.claimFaucet"),
      deadline: uintParam(raw.deadline, "grant.deadline", U64),
      nonce: uintParam(raw.nonce, "grant.nonce", U256),
    };
    const signature = signatureParam(p?.signature);
    const id = hashTypedData({ domain: eip712Domain(this.cfg.clearing), types: SESSION_GRANT_TYPES, primaryType: "SessionGrant", message: g });
    await checkSignature(id, signature, g.account);
    const lane = this.join!;
    const res = await this.serialFor("grant", async () => {
      // Database and memory checks first, chain reads only after them: a client
      // that is already refused never holds the lock for an RPC round trip.
      if (await this.db.relayRequest(id)) return { duplicate: true };
      const now = Math.floor(Date.now() / 1000);
      this.checkDeadline(g.deadline, now);
      if (g.sessionKey === ZERO) throw new RelayError(RELAY_ERR.wouldRevert, "bad session key: the zero address");
      if (g.sessionKey.toLowerCase() === g.account.toLowerCase()) throw new RelayError(RELAY_ERR.wouldRevert, "bad session key: it is the account itself");
      if (g.sessionExpiry <= BigInt(now) || g.sessionExpiry > BigInt(now + MAX_SESSION_TTL_S))
        throw new RelayError(RELAY_ERR.wouldRevert, "bad session expiry: it must be in the future and at most 7 days ahead");
      const lower = g.account.toLowerCase();
      const since = dayStart();
      const rc = this.rc!;
      if ((await this.db.countRelayRequests("grant", { account: lower }, since)) >= rc.joinsPerAccountDay)
        throw new RelayError(RELAY_ERR.rateLimited, `rate limited: this account has used its ${rc.joinsPerAccountDay} sponsored joins for today (UTC)`);
      const ipHash = this.ipHash(ip);
      if (ipHash && (await this.db.countRelayRequests("grant", { ipHash }, since)) >= rc.joinsPerIpDay)
        throw new RelayError(RELAY_ERR.rateLimited, `rate limited: this IP address has used its ${rc.joinsPerIpDay} sponsored joins for today (UTC)`);
      if (g.claimFaucet && [...this.pending.values()].some((x) => x.kind === "grant" && x.faucet && x.account === lower))
        throw new RelayError(RELAY_ERR.wouldRevert, "a sponsored faucet claim for this account is already pending");
      await this.checkNonce(g.account, g.nonce, id);
      if (g.claimFaucet) {
        let cooldown: number;
        try {
          cooldown = await this.chain.faucetCooldown(g.account);
        } catch {
          throw new RelayError(RELAY_ERR.unavailable, "chain RPC unavailable; nothing was sent, try again");
        }
        if (cooldown > 0) throw new RelayError(RELAY_ERR.wouldRevert, `faucet already claimed in the last 24 h (available again in ${cooldown} s)`);
      }
      const data = grantCalldata(g, signature);
      const reserve = await this.simulateAndEstimate(lane, data);
      await this.checkBudget("grant", reserve);
      const payload = { struct: grantJson(g), signature };
      await this.persist({ id, kind: "grant", account: lower, nonce: g.nonce.toString(), deadline: Number(g.deadline), payload, ipHash, reserve, faucet: g.claimFaucet });
      return { duplicate: false };
    });
    const row = res.duplicate ? await this.db.relayRequest(id) : await this.reply(id, lane);
    return { request_id: id, status: row!.status, tx_hash: row!.tx_hash, duplicate: res.duplicate };
  }

  /**
   * public/relay_revoke: a valid signed AccountRevoke that has something to
   * stop stops orders off chain at once (persisted), outside the revoke lock,
   * then may be sponsored on the revoke sender. Whether it is sponsored is
   * decided from chain state, never from the matcher's own off-chain revoke,
   * so a refused attempt never makes a later one unsponsorable.
   */
  async revoke(p: any, ip: string | null) {
    this.needEnabled();
    const raw = p?.revoke;
    if (!raw || typeof raw !== "object") throw new RelayError(RELAY_ERR.invalidParams, "revoke is required");
    const r: Revoke = {
      account: addressParam(raw.account, "revoke.account"),
      sessionKey: addressParam(raw.sessionKey, "revoke.sessionKey"),
      bumpEpoch: boolParam(raw.bumpEpoch, "revoke.bumpEpoch"),
      deadline: uintParam(raw.deadline, "revoke.deadline", U64),
      nonce: uintParam(raw.nonce, "revoke.nonce", U256),
    };
    const signature = signatureParam(p?.signature);
    if (r.sessionKey === ZERO && !r.bumpEpoch) throw new RelayError(RELAY_ERR.invalidParams, "nothing to revoke: give a sessionKey, bumpEpoch or both");
    const id = hashTypedData({ domain: eip712Domain(this.cfg.clearing), types: ACCOUNT_REVOKE_TYPES, primaryType: "AccountRevoke", message: r });
    await checkSignature(id, signature, r.account);
    const lane = this.revokeLane!;
    const reply = async (res: { duplicate: boolean; cancelled: number }) => {
      const row = res.duplicate ? await this.db.relayRequest(id) : await this.reply(id, lane);
      return { request_id: id, status: row!.status, tx_hash: row!.tx_hash, duplicate: res.duplicate, sponsored: true, offchain_cancelled: res.cancelled };
    };
    const existing = await this.db.relayRequest(id);
    if (existing) return reply({ duplicate: true, cancelled: Number(existing.payload?.offchain_cancelled ?? 0) });
    this.checkDeadline(r.deadline, Math.floor(Date.now() / 1000));
    const key = r.sessionKey === ZERO ? null : r.sessionKey;
    const lower = r.account.toLowerCase();
    // Refusals before the off-chain step say so explicitly: nothing was applied.
    const none = { request_id: id, offchain_applied: false };

    // Chain state, read outside every lock. keyLive: the key is registered,
    // unrevoked and unexpired on chain (null: the read failed). chainEpoch: for
    // a bump, the account's epoch, read only once its action nonce is shown
    // unused, so a landed revoke cannot be replayed to cancel the account's
    // orders again (null: a read failed; the bump then fails closed).
    const [keyLive, chainEpoch] = await Promise.all([
      key ? this.chain.session(r.account, key).then((s) => !s.revoked && s.expiry > this.engine.now(), () => null) : Promise.resolve(false),
      r.bumpEpoch ? this.bumpEpochOf(r, id) : Promise.resolve(null),
    ]).catch((err) => {
      throw err instanceof RelayError ? new RelayError(err.code, err.message, none) : err;
    });
    const open = this.engine.openOrdersOf(r.account);
    const keyOrders = key ? open.filter((o) => o.session && sameAddress(o.order.signer, key)).length : 0;
    const bumpOk = r.bumpEpoch && chainEpoch !== null;
    // Something to stop: the key's open orders or the key itself; for a bump, the
    // account's open orders, an active key, or an earlier bump still owed on chain.
    const keyPart = !!key && (keyOrders > 0 || keyLive === true);
    const bumpPart =
      bumpOk && (open.length > 0 || this.engine.hasActiveSession(r.account, true) || (this.engine.epochFloor.get(lower) ?? 0n) > chainEpoch!);
    if (!keyPart && !bumpPart) {
      if ((key && keyLive === null) || (r.bumpEpoch && chainEpoch === null))
        throw new RelayError(RELAY_ERR.unavailable, "chain RPC unavailable; nothing was recorded or sent, try again", none);
      throw new RelayError(
        RELAY_ERR.notSponsored,
        "not sponsored: nothing to revoke (no open orders, and no session key or epoch bump the chain would still honour); nothing was recorded",
        none,
      );
    }

    // The account's own signature: stop its orders now, before any limit, without waiting for the chain.
    // The key part only when it has something to stop (a bump alone must not log a random key as revoked).
    const cancelled = await this.engine.offchainRevoke(r.account, keyPart ? key : null, bumpOk ? chainEpoch : null);
    this.event("relay_offchain_revoke", { request_id: id, account: r.account, key, bump_epoch: bumpOk, cancelled });
    const data = { offchain_cancelled: cancelled, offchain_applied: true, request_id: id };
    const applied = "the off-chain revoke is applied";
    const direct = `${applied}; for the on-chain one use the direct path (it needs gas)`;
    if (r.bumpEpoch && !bumpOk) throw new RelayError(RELAY_ERR.unavailable, `chain RPC unavailable: the key's off-chain revoke is applied, the epoch bump is not; nothing was sent, try again`, data);
    // Sponsored only when the transaction changes chain state: the key is active
    // there, or the epoch bump is owed (the floor just set is above the chain's epoch).
    if (keyLive !== true && !bumpOk) {
      if (keyLive === null) throw new RelayError(RELAY_ERR.unavailable, `chain RPC unavailable; ${applied}, nothing was sent, try again`, data);
      throw new RelayError(RELAY_ERR.notSponsored, `not sponsored: the key is not active on chain, so revoking it there changes nothing; ${applied}`, data);
    }

    let res: { duplicate: boolean; cancelled: number };
    try {
      res = await this.serialFor("revoke", async () => {
        const dup = await this.db.relayRequest(id);
        if (dup) return { duplicate: true, cancelled: Number(dup.payload?.offchain_cancelled ?? 0) };
        this.checkDeadline(r.deadline, Math.floor(Date.now() / 1000));
        // Database and memory checks first, chain reads only after them.
        const rc = this.rc!;
        const since = dayStart();
        const ipHash = this.ipHash(ip);
        if ((await this.db.countRelayRequests("revoke", { account: lower }, since)) >= rc.revokesPerAccountDay)
          throw new RelayError(RELAY_ERR.rateLimited, `rate limited: this account has used its ${rc.revokesPerAccountDay} sponsored revokes for today (UTC); ${direct}`);
        if (ipHash && (await this.db.countRelayRequests("revoke", { ipHash }, since)) >= rc.revokesPerIpDay)
          throw new RelayError(RELAY_ERR.rateLimited, `rate limited: this IP address has used its ${rc.revokesPerIpDay} sponsored revokes for today (UTC); ${direct}`);
        if ([...this.pending.values()].some((x) => x.kind === "revoke" && x.account === lower))
          throw new RelayError(RELAY_ERR.busy, `busy, retry: a sponsored revoke for this account is still pending; try again once it has landed; ${applied}`);
        await this.checkNonce(r.account, r.nonce, id);
        const calldata = revokeCalldata(r, signature);
        const reserve = await this.simulateAndEstimate(lane, calldata);
        await this.checkBudget("revoke", reserve, `; ${direct}`);
        const payload = { struct: revokeJson(r), signature, offchain_cancelled: cancelled };
        await this.persist({ id, kind: "revoke", account: lower, nonce: r.nonce.toString(), deadline: Number(r.deadline), payload, ipHash, reserve, faucet: false });
        return { duplicate: false, cancelled };
      });
    } catch (err) {
      if (err instanceof RelayError) throw new RelayError(err.code, err.message, { ...((err.data as object) ?? {}), ...data });
      throw err;
    }
    return reply(res);
  }

  /**
   * A bump's chain reads: its action nonce must be unused (refused -32013 when
   * it is used or held by another pending request of ours), then the account's
   * epoch. Null when a read fails.
   */
  private async bumpEpochOf(r: Revoke, id: string): Promise<bigint | null> {
    if (this.nonceHeld(r.account, r.nonce, id)) throw new RelayError(RELAY_ERR.nonceUsed, "action nonce already used by another pending request");
    try {
      if (await this.chain.actionNonceUsed(r.account, r.nonce)) throw new RelayError(RELAY_ERR.nonceUsed, "action nonce already used on chain");
      return await this.chain.epoch(r.account);
    } catch (err) {
      if (err instanceof RelayError) throw err;
      return null;
    }
  }

  async requestStatus(p: any) {
    this.needEnabled();
    const id = p?.request_id;
    if (typeof id !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(id)) throw new RelayError(RELAY_ERR.invalidParams, "request_id must be 32 bytes of hex");
    const row = await this.db.relayRequest(id.toLowerCase());
    if (!row) throw new RelayError(RELAY_ERR.invalidParams, "unknown request_id");
    const txs = await this.db.relayTxs(row.id);
    return {
      request_id: row.id,
      kind: row.kind,
      account: getAddress(row.account),
      status: row.status,
      tx_hash: row.tx_hash,
      txs: txs.map((t) => ({ hash: t.hash, status: t.status })),
      error: row.error,
      created_at: row.created_at.getTime(),
      updated_at: row.updated_at.getTime(),
    };
  }

  /** Local test hook: hold or release a sender's queue. */
  setHold(p: { join?: unknown; revoke?: unknown }) {
    this.needEnabled();
    if (p.join !== undefined) this.join!.hold = Boolean(p.join);
    if (p.revoke !== undefined) this.revokeLane!.hold = Boolean(p.revoke);
    for (const l of [this.revokeLane!, this.join!]) if (!l.hold) this.kick(l);
    return { join: { hold: this.join!.hold, queue: this.join!.queue.length }, revoke: { hold: this.revokeLane!.hold, queue: this.revokeLane!.queue.length } };
  }

  status() {
    const lane = (l: Lane | null) => l?.sender.address ?? null;
    const eth = (v: bigint | null | undefined) => (v == null ? null : formatEther(v));
    const age = (since: number | null | undefined) => (since == null ? null : Math.floor((Date.now() - since) / 1000));
    // The oldest unfinished request on a lane, in flight or waiting behind it.
    const oldest = (l: Lane | null) => {
      const times = (l?.queue ?? []).map((id) => this.pending.get(id)?.since).filter((t): t is number => t !== undefined);
      return times.length ? age(Math.min(...times)) : null;
    };
    const b = this.budgetCache;
    return {
      enabled: this.enabled,
      join_sender: lane(this.join),
      revoke_sender: lane(this.revokeLane),
      join_balance_eth: eth(this.join?.balance),
      revoke_balance_eth: eth(this.revokeLane?.balance),
      queue: { join: this.join?.queue.length ?? 0, revoke: this.revokeLane?.queue.length ?? 0 },
      in_flight: { join: this.join?.inFlight ?? null, revoke: this.revokeLane?.inFlight ?? null },
      in_flight_age_s: { join: age(this.join?.inFlightSince), revoke: age(this.revokeLane?.inFlightSince) },
      oldest_queued_age_s: { join: oldest(this.join), revoke: oldest(this.revokeLane) },
      recovering: this.recovered.size > 0,
      last_error: this.lastError,
      budget: b
        ? {
            day: b.day,
            used_eth: formatEther(b.join.used + b.revoke.used),
            total_eth: formatEther(b.join.total + b.revoke.total),
            join: { used_eth: formatEther(b.join.used), total_eth: formatEther(b.join.total) },
            revoke: { used_eth: formatEther(b.revoke.used), total_eth: formatEther(b.revoke.total) },
          }
        : null,
    };
  }

  // ------------------------------------------------------------ checks

  private checkDeadline(deadline: bigint, now: number) {
    if (deadline < BigInt(now) || deadline > BigInt(now + MAX_SIG_DEADLINE_S))
      throw new RelayError(RELAY_ERR.badDeadline, `bad deadline: it must be between now and ${MAX_SIG_DEADLINE_S} s from now`);
  }

  /** The action nonce must be unused on chain and not held by another unfinished request of ours. */
  private async checkNonce(account: Address, nonce: bigint, id: string) {
    if (this.nonceHeld(account, nonce, id)) throw new RelayError(RELAY_ERR.nonceUsed, "action nonce already used by another pending request");
    let used: boolean;
    try {
      used = await this.chain.actionNonceUsed(account, nonce);
    } catch {
      throw new RelayError(RELAY_ERR.unavailable, "chain RPC unavailable; nothing was sent, try again");
    }
    if (used) throw new RelayError(RELAY_ERR.nonceUsed, "action nonce already used on chain");
  }

  private nonceHeld(account: Address, nonce: bigint, id: string): boolean {
    const a = account.toLowerCase();
    const n = nonce.toString();
    for (const [pid, x] of this.pending) if (pid !== id && x.account === a && x.nonce === n) return true;
    return false;
  }

  /**
   * Dry-run from the sender that will send it (a revert answers -32016 and
   * nothing is sent), then the worst-case cost to hold against the budget:
   * gas x fee cap plus the L1 data fee estimate, 1.5 x what the last one of
   * its kind cost, or RELAY_MIN_RESERVE_ETH, whichever is most (on a chain
   * without a fee oracle the estimate has no L1 part; the minimum covers it
   * until receipts say what a transaction costs).
   */
  private async simulateAndEstimate(lane: Lane, data: Hex): Promise<bigint> {
    let sim: Why | null;
    let cost: bigint;
    try {
      sim = await lane.sender.simulate(data);
      if (sim) throw new RelayError(RELAY_ERR.wouldRevert, revertText(sim), { reason: sim.name });
      const [g, f, l1] = await Promise.all([
        this.chain.client.estimateGas({ account: lane.sender.address, to: this.cfg.clearing, data }),
        this.chain.client.estimateFeesPerGas().catch(() => null),
        this.chain.l1Fee(data),
      ]);
      cost = ((g * 13n) / 10n) * (f?.maxFeePerGas ?? 2_000_000_000n) + l1;
    } catch (err) {
      if (err instanceof RelayError) throw err;
      throw new RelayError(RELAY_ERR.unavailable, "chain RPC unavailable; nothing was sent, try again");
    }
    const est = max(max(cost, (this.lastSpent[lane.kind] * 3n) / 2n), this.rc!.minReserveWei);
    this.lastEstimate[lane.kind] = est;
    return est;
  }

  private async checkBudget(kind: Kind, reserve: bigint, suffix = "") {
    const b = await this.budget();
    const pool = kind === "grant" ? b.join : b.revoke;
    if (pool.used + reserve > pool.total)
      throw new RelayError(
        RELAY_ERR.budget,
        `sponsored gas budget for ${kind === "grant" ? "joins" : "revokes"} is used up for today (UTC)${kind === "grant" ? "; the direct path needs ETH for gas" : ""}${suffix}`,
      );
  }

  /**
   * Today's budget (UTC day): gas paid by landed relayer transactions (gas used
   * x effective price + L1 data fee) plus what unfinished requests hold.
   * Revokes have their own share; grants may spend the rest.
   */
  async budget(): Promise<{ day: string; join: Pool; revoke: Pool }> {
    const since = dayStart();
    const used: Record<Kind, bigint> = { grant: 0n, revoke: 0n };
    for (const r of await this.db.relaySpentSince(since)) used[r.kind as Kind] += BigInt(r.spent_wei);
    for (const x of this.pending.values()) used[x.kind] += x.reserve;
    const total = this.rc?.dailyGasBudgetWei ?? 0n;
    const revokeTotal = (total * BigInt(Math.round((this.rc?.revokeBudgetShare ?? 0) * 10_000))) / 10_000n;
    const b = { day: since.toISOString().slice(0, 10), join: { used: used.grant, total: total - revokeTotal }, revoke: { used: used.revoke, total: revokeTotal } };
    this.budgetCache = b;
    return b;
  }

  /** Write the request, claim its action nonce and queue it. The row exists before the call returns. */
  private async persist(r: { id: string; kind: Kind; account: string; nonce: string; deadline: number; payload: any; ipHash: string | null; reserve: bigint; faucet: boolean }) {
    // Claimed synchronously with the last check, so a grant and a revoke with the
    // same action nonce cannot both get through.
    if (this.nonceHeld(r.account as Address, BigInt(r.nonce), r.id)) throw new RelayError(RELAY_ERR.nonceUsed, "action nonce already used by another pending request");
    this.pending.set(r.id, { kind: r.kind, account: r.account, nonce: r.nonce, faucet: r.faucet, reserve: r.reserve, since: Date.now() });
    try {
      await this.db.putRelayRequest({
        id: r.id,
        kind: r.kind,
        account: r.account,
        action_nonce: r.nonce,
        deadline: r.deadline,
        payload: r.payload,
        ip_hash: r.ipHash,
        status: "queued",
        reserve_wei: r.reserve.toString(),
      });
    } catch (err) {
      this.pending.delete(r.id);
      throw err;
    }
    this.event("relay_accepted", { request_id: r.id, request_kind: r.kind, account: r.account, action_nonce: r.nonce, deadline: r.deadline, reserve_wei: r.reserve.toString() });
    const lane = this.laneOf(r.kind);
    lane.queue.push(r.id);
    this.kick(lane);
  }

  /** Wait briefly for the transaction hash, unless the request waits behind others or its sender is held. */
  private async reply(id: string, lane: Lane): Promise<RelayRequestRow> {
    const t0 = Date.now();
    for (;;) {
      const row = (await this.db.relayRequest(id))!;
      const done = row.tx_hash || (RELAY_TERMINAL as readonly string[]).includes(row.status);
      const waiting = lane.hold || (lane.queue.indexOf(id) > 0 && lane.inFlight !== id);
      if (done || waiting || Date.now() - t0 > REPLY_WAIT_MS || this.stopped) return row;
      await sleep(100);
    }
  }

  // ------------------------------------------------------------ workers

  private kick(lane: Lane) {
    if (lane.running || this.stopped || lane.hold) return;
    lane.running = true;
    void this.loop(lane).finally(() => {
      lane.running = false;
      if (lane.queue.length > 0 && !this.stopped && !lane.hold) setTimeout(() => this.kick(lane), 50);
    });
  }

  private failures = new Map<string, number>();

  private async loop(lane: Lane) {
    while (!this.stopped && !lane.hold && lane.queue.length > 0) {
      const id = lane.queue[0];
      // Retries of the same request keep its start time: /health shows how long it has been in flight.
      if (lane.inFlight !== id) {
        lane.inFlight = id;
        lane.inFlightSince = Date.now();
      }
      try {
        const done = await this.process(lane, id);
        if (done) {
          lane.queue.shift();
          this.failures.delete(id);
        } else await this.retryOrGiveUp(lane, id); // nothing new reached the chain; try the same request again
      } catch (err) {
        // A signed transaction is followed by hash on the next attempt; an unsigned
        // request is checked and signed again from a fresh nonce.
        this.lastError = `${lane.kind}: ${safeError(err)}`;
        console.error(`[relayer] ${lane.kind} ${id}:`, safeError(err));
        lane.sender.resetNonce();
        await this.retryOrGiveUp(lane, id).catch(() => sleep(RETRY_MS));
      }
    }
    lane.inFlight = null;
    lane.inFlightSince = null;
  }

  /**
   * Count a failed try, and give the request up after MAX_UNSIGNED_ATTEMPTS in
   * a row while nothing of it is live. A try while a transaction of it is live
   * is not a failure (the chain decides) and starts the count again.
   */
  private async retryOrGiveUp(lane: Lane, id: string) {
    const txs = await this.db.relayTxs(id);
    if (txs.some((t) => LIVE_TX.has(t.status))) this.failures.delete(id);
    else {
      const n = (this.failures.get(id) ?? 0) + 1;
      this.failures.set(id, n);
      const req = n >= MAX_UNSIGNED_ATTEMPTS ? await this.db.relayRequest(id) : null;
      if (req) {
        console.error(`[relayer] ${id}: giving up after ${n} failed attempts in a row (nothing is in flight)`);
        const sent = txs.length > 0 ? "its earlier transaction did not land and none of it is in flight" : "nothing was sent";
        await this.finish(req, "failed", `could not be checked or sent after ${n} attempts in a row (chain RPC unavailable); ${sent}`);
        lane.queue.shift();
        this.failures.delete(id);
        return;
      }
    }
    await sleep(RETRY_MS);
  }

  /** True when the request has a verdict (it leaves the queue). False only while nothing new was signed. */
  private async process(lane: Lane, id: string): Promise<boolean> {
    const req = await this.db.relayRequest(id);
    if (!req || (RELAY_TERMINAL as readonly string[]).includes(req.status)) {
      this.release(id);
      return true;
    }
    const txs = await this.db.relayTxs(id);
    if (txs.length === 0) return this.sendNew(lane, req);
    return this.reconcile(lane, req, txs);
  }

  private calldata(req: RelayRequestRow): Hex {
    const s = req.payload.struct;
    if (req.kind === "grant")
      return grantCalldata(
        { account: s.account, sessionKey: s.sessionKey, sessionExpiry: BigInt(s.sessionExpiry), claimFaucet: !!s.claimFaucet, deadline: BigInt(s.deadline), nonce: BigInt(s.nonce) },
        req.payload.signature,
      );
    return revokeCalldata({ account: s.account, sessionKey: s.sessionKey, bumpEpoch: !!s.bumpEpoch, deadline: BigInt(s.deadline), nonce: BigInt(s.nonce) }, req.payload.signature);
  }

  /** The latest block's time: what the contract compares the deadline with. Throws TransportError. */
  private async chainNow(): Promise<number> {
    try {
      return Number((await this.chain.client.getBlock({ blockTag: "latest" })).timestamp);
    } catch (err) {
      throw new TransportError("getBlock", err);
    }
  }

  /**
   * Nothing of this request is in flight: check it again (it may have waited
   * in the queue or been dropped), sign, write, then send and follow it.
   */
  private async sendNew(lane: Lane, req: RelayRequestRow): Promise<boolean> {
    const data = this.calldata(req);
    let sim: Why | null;
    try {
      // A deadline at the next block's time or earlier would only revert.
      if (req.deadline < (await this.chainNow()) + 2) {
        await this.finish(req, "expired", "the deadline passed before it could be sent");
        return true;
      }
      if (await this.chain.actionNonceUsed(req.account as Address, BigInt(req.action_nonce))) {
        await this.superseded(req);
        return true;
      }
      sim = await lane.sender.simulate(data);
    } catch (err) {
      if (err instanceof TransportError) return false;
      throw err;
    }
    if (sim) {
      await this.finish(req, "failed", revertText(sim));
      return true;
    }
    const l1 = await this.chain.l1Fee(data);
    let signed: SignedTx;
    try {
      signed = await lane.sender.sign(data);
    } catch (err) {
      lane.sender.resetNonce();
      this.lastError = `${lane.kind}: signing failed: ${safeError(err)}`;
      return false;
    }
    const reserved = max(signed.gas * signed.maxFeePerGas + l1, this.rc!.minReserveWei);
    // The budget again, with this transaction's own worst case, before its bytes
    // are stored or sent: if it no longer fits, they are thrown away unsent.
    const extra = reserved - (this.pending.get(req.id)?.reserve ?? 0n);
    if (extra > 0n) {
      const b = await this.budget();
      const pool = req.kind === "grant" ? b.join : b.revoke;
      if (pool.used + extra > pool.total) {
        lane.sender.resetNonce();
        await this.finish(req, "failed", `the sponsored gas budget for ${req.kind === "grant" ? "joins" : "revokes"} is used up for today (UTC); the transaction was not sent`);
        return true;
      }
    }
    await this.db.putRelayTx({ hash: signed.hash, relayId: req.id, sender: lane.sender.address, nonce: signed.nonce, raw: signed.raw, status: "signed", reservedWei: reserved });
    await this.db.setRelayStatus(req.id, "signed", { txHash: signed.hash });
    this.reserve(req.id, reserved);
    this.event("relay_signed", { request_id: req.id, request_kind: req.kind, account: req.account, tx: signed.hash, sender: lane.sender.address, sender_nonce: signed.nonce });
    this.crashPoint("relay_exit_after_persist");

    // From here on the transaction may exist: only the chain decides the outcome.
    const b = await this.chain.broadcast(signed.raw);
    if (b.outcome === "rejected") {
      const why = safeError(b.message ?? "refused");
      await this.db.setRelayTxStatus(signed.hash, "rejected", { reason: why });
      lane.sender.resetNonce();
      this.lastError = `${lane.kind}: the node refused the transaction (${why})`;
      await this.finish(req, "failed", `the node refused the transaction: ${why}`);
      return true;
    }
    if (b.outcome === "unknown") console.error(`[relayer] ${req.id}: broadcast outcome unknown (${safeError(b.message ?? "")}); tracking ${signed.hash}`);
    else await this.db.setRelayTxStatus(signed.hash, "broadcast");
    await this.db.setRelayStatus(req.id, "broadcast");
    this.event("relay_broadcast", { request_id: req.id, tx: signed.hash, outcome: b.outcome });
    this.crashPoint("relay_exit_after_broadcast");
    return this.track(lane, req);
  }

  /**
   * After a restart (or an error mid-flight): bring the request to a verdict
   * from what it left behind. A recorded verdict stands; a receipt for any of
   * its hashes decides; otherwise the newest signed bytes are sent again (the
   * same hash, never a new signature) and followed.
   */
  private async reconcile(lane: Lane, req: RelayRequestRow, txs: RelayTxRow[]): Promise<boolean> {
    const done = txs.find((t) => t.status === "confirmed" || t.status === "reverted");
    if (done) {
      await this.finish(req, done.status === "confirmed" ? "confirmed" : "reverted", done.status === "confirmed" ? null : (done.reason ?? "reverted on chain"), done.hash);
      return true;
    }
    try {
      for (const t of txs) {
        const r = await this.chain.receipt(t.hash as Hex);
        if (r) {
          await this.settle(lane, req, t, r);
          return true;
        }
      }
    } catch (err) {
      if (err instanceof TransportError) return false;
      throw err;
    }
    const live = txs.filter((t) => LIVE_TX.has(t.status));
    if (live.length === 0) return this.afterDrop(lane, req);
    const latest = live[live.length - 1];
    const b = await this.chain.broadcast(latest.raw as Hex);
    if (b.outcome === "sent" || b.outcome === "known") {
      await this.db.setRelayTxStatus(latest.hash, "broadcast");
      await this.db.setRelayStatus(req.id, "broadcast");
    }
    this.event("relay_rebroadcast", { request_id: req.id, tx: latest.hash, outcome: b.outcome });
    return this.track(lane, req);
  }

  /**
   * Follow the request's live transactions (the original and same-nonce
   * replacements) until one has a receipt. RPC failures only delay. "Dropped"
   * needs the sender's nonce used, no receipt and the node knowing none of our
   * hashes, three times a second apart (load-balanced RPC backends lag).
   *
   * A transaction signed by an earlier key of this lane (the key was rotated
   * while the request was unfinished) is only followed and its stored bytes
   * sent again: the current key's nonce says nothing about it, and the current
   * key cannot replace it. Past its deadline it can only revert, so then it is
   * given up and the lane moves on.
   */
  private async track(lane: Lane, req: RelayRequestRow): Promise<boolean> {
    const started = Date.now();
    let lastRebroadcast = Date.now();
    let strikes = 0;
    for (;;) {
      if (this.stopped) return false;
      try {
        const txs = (await this.db.relayTxs(req.id)).filter((t) => t.status !== "dropped" && t.status !== "replaced");
        if (txs.length === 0) return this.afterDrop(lane, req);
        const foreign = txs.some((t) => !sameAddress(t.sender, lane.sender.address));
        // The chain's clock is read before the receipts, so a receipt in any block up to it is seen.
        const pastDeadline = foreign && (await this.chainNow()) > req.deadline + FOREIGN_GRACE_S;
        for (const t of txs) {
          const r = await this.chain.receipt(t.hash as Hex);
          if (r) {
            await this.settle(lane, req, t, r);
            return true;
          }
        }
        const cur = txs[txs.length - 1];
        const group = txs.filter((t) => t.nonce === cur.nonce);
        if (foreign) {
          if (pastDeadline) {
            await this.finish(req, "expired", "the deadline passed while its transaction from an earlier relayer key was pending; it can no longer take effect");
            return true;
          }
          if (Date.now() - lastRebroadcast > DROP_CHECK_AFTER_MS) {
            lastRebroadcast = Date.now();
            const b = await this.chain.broadcast(cur.raw as Hex);
            if (b.outcome === "sent" || b.outcome === "known") await this.db.setRelayTxStatus(cur.hash, "broadcast");
            else if (b.outcome === "rejected") this.lastError = `${lane.kind}: rebroadcast of a transaction from an earlier key refused (${safeError(b.message ?? "refused")})`;
          }
        } else if (Date.now() - started > DROP_CHECK_AFTER_MS) {
          const confirmed = await lane.sender.confirmedNonce();
          if (confirmed > cur.nonce) {
            let known = false;
            for (const t of group) if (await this.chain.txKnown(t.hash as Hex)) known = true;
            strikes = known ? 0 : strikes + 1;
            if (strikes >= 3) {
              for (const t of txs) await this.db.setRelayTxStatus(t.hash, "dropped");
              lane.sender.resetNonce();
              this.event("relay_dropped", { request_id: req.id, txs: txs.map((t) => t.hash), sender_nonce: cur.nonce });
              return this.afterDrop(lane, req);
            }
            await sleep(1_000);
            continue;
          }
          if (Date.now() - lastRebroadcast > DROP_CHECK_AFTER_MS) {
            lastRebroadcast = Date.now();
            await this.rebroadcastOrReplace(lane, req, group);
          }
        }
      } catch (err) {
        if (!(err instanceof TransportError)) {
          this.lastError = `${lane.kind}: ${safeError(err)}`;
          console.error(`[relayer] tracking ${req.id}:`, safeError(err));
        }
      }
      await sleep(RECEIPT_POLL_MS);
    }
  }

  /**
   * Every transaction of the request is gone and none landed. If the action
   * nonce is used, someone else carried the signature (superseded); if not and
   * the deadline allows, a new transaction is written first and then sent.
   */
  private async afterDrop(lane: Lane, req: RelayRequestRow): Promise<boolean> {
    try {
      for (const t of await this.db.relayTxs(req.id)) {
        const r = await this.chain.receipt(t.hash as Hex);
        if (r) {
          await this.settle(lane, req, t, r);
          return true;
        }
      }
      await this.db.setRelayStatus(req.id, "dropped");
      if (await this.chain.actionNonceUsed(req.account as Address, BigInt(req.action_nonce))) {
        await this.superseded(req);
        return true;
      }
    } catch (err) {
      if (err instanceof TransportError) return false;
      throw err;
    }
    return this.sendNew(lane, req);
  }

  /**
   * The node refuses the newest bytes: if for their fee, sign the same calldata
   * with the same nonce at a higher fee (written before it is sent) and follow
   * both; otherwise report it (e.g. the sender is out of gas).
   */
  private async rebroadcastOrReplace(lane: Lane, req: RelayRequestRow, group: RelayTxRow[]) {
    const latest = group[group.length - 1];
    const b = await this.chain.broadcast(latest.raw as Hex);
    if (b.outcome === "sent" || b.outcome === "known") {
      await this.db.setRelayTxStatus(latest.hash, "broadcast");
      return;
    }
    if (b.outcome !== "rejected") return;
    const why = safeError(b.message ?? "refused");
    await this.db.setRelayTxStatus(latest.hash, "refused", { reason: why });
    console.error(`[relayer] ${req.id}: rebroadcast refused (${why})`);
    if (/underpriced|fee cap|max fee|replacement|fee too low/i.test(b.message ?? "")) {
      const bump = 2n ** BigInt(Math.min(group.length, 6));
      // The old gas limit when the estimate fails (the call would now revert, say
      // past its deadline): a replacement can always be signed, and even a revert
      // uses the nonce and gives a verdict, so the lane never waits behind an
      // evicted transaction.
      const r = await lane.sender.sign(this.calldata(req), { replace: { nonce: latest.nonce, feeBump: bump }, gasFallback: parseTransaction(latest.raw as Hex).gas });
      const reserved = r.gas * r.maxFeePerGas;
      await this.db.putRelayTx({ hash: r.hash, relayId: req.id, sender: lane.sender.address, nonce: r.nonce, raw: r.raw, status: "signed", reservedWei: reserved });
      this.reserve(req.id, reserved);
      const rb = await this.chain.broadcast(r.raw);
      if (rb.outcome === "sent" || rb.outcome === "known") await this.db.setRelayTxStatus(r.hash, "broadcast");
      this.event("relay_replaced", { request_id: req.id, tx: r.hash, replaces: latest.hash, fee_bump: bump.toString(), outcome: rb.outcome });
    } else {
      this.lastError = `${lane.kind}: rebroadcast refused (${why})`;
    }
  }

  /** Write the chain's verdict: the transaction first, then the request. */
  private async settle(lane: Lane, req: RelayRequestRow, tx: RelayTxRow, r: NonNullable<Awaited<ReturnType<Chain["receipt"]>>>) {
    const ok = r.status === "success";
    const spent = r.gasUsed * r.effectiveGasPrice + r.l1Fee;
    const reason = ok ? undefined : await this.revertReason(lane, req);
    await this.db.setRelayTxStatus(tx.hash, ok ? "confirmed" : "reverted", { spentWei: spent, reason });
    // Other signed versions of the same nonce can no longer land.
    for (const t of await this.db.relayTxs(req.id)) if (t.hash !== tx.hash && LIVE_TX.has(t.status)) await this.db.setRelayTxStatus(t.hash, "replaced");
    this.lastSpent[req.kind] = spent;
    // A transaction of this sender landed: an older error of its lane no longer describes it.
    if (this.lastError?.startsWith(`${lane.kind}:`)) this.lastError = null;
    if (ok) this.applyReceipt(r.logs);
    await this.finish(req, ok ? "confirmed" : "reverted", ok ? null : (reason ?? "reverted on chain"), tx.hash, { spent_wei: spent.toString(), block: r.blockNumber.toString() });
    void this.refresh();
  }

  /** Bring the engine up to date at once from the receipt (the indexer sees the same events later; both are idempotent). */
  private applyReceipt(logs: any[]) {
    let events: any[];
    try {
      events = parseEventLogs({ abi: clearingAbi, logs: logs.filter((l) => String(l.address).toLowerCase() === this.cfg.clearing.toLowerCase()) }) as any[];
    } catch {
      return;
    }
    for (const e of events) {
      const a = e.args;
      if (e.eventName === "SessionAuthorized") this.engine.sessions.set(`${a.account}:${a.key}`.toLowerCase(), { expiry: Number(a.expiry), revoked: false });
      else if (e.eventName === "SessionRevoked") void this.engine.onSessionRevoked(a.account, a.key).catch(() => undefined);
      else if (e.eventName === "EpochBumped") void this.engine.onEpoch(a.account, BigInt(a.epoch)).catch(() => undefined);
      else if (e.eventName === "FaucetCredited") void this.engine.refreshAccount(a.account).catch(() => undefined);
    }
  }

  private async revertReason(lane: Lane, req: RelayRequestRow): Promise<string> {
    try {
      const why = await lane.sender.simulate(this.calldata(req));
      return why ? `reverted on chain: ${revertText(why)}` : "reverted on chain";
    } catch {
      return "reverted on chain";
    }
  }

  /** The action nonce was used, not by a transaction of ours: report the one that carried it. */
  private async superseded(req: RelayRequestRow) {
    const by = await this.carriedBy(req).catch(() => null);
    await this.finish(req, "superseded", `the action nonce was used by another transaction${by ? ` (${by})` : ""}`, by);
  }

  private async carriedBy(req: RelayRequestRow): Promise<Hex | null> {
    const s = req.payload.struct;
    const head = await this.chain.client.getBlockNumber();
    const from = head > LOOKBACK_BLOCKS ? head - LOOKBACK_BLOCKS : 0n;
    const fromBlock = from > this.cfg.deployBlock ? from : this.cfg.deployBlock;
    const name = req.kind === "grant" ? "SessionAuthorized" : s.sessionKey !== ZERO ? "SessionRevoked" : "EpochBumped";
    const event = clearingAbi.find((x) => x.type === "event" && x.name === name) as any;
    const args = name === "EpochBumped" ? { account: s.account } : { account: s.account, key: s.sessionKey };
    const logs = await this.chain.client.getLogs({ address: this.cfg.clearing, event, args, fromBlock, toBlock: "latest" } as any);
    return ((logs.at(-1) as any)?.transactionHash as Hex) ?? null;
  }

  private async finish(req: RelayRequestRow, status: string, error: string | null, txHash?: string | null, extra: Record<string, unknown> = {}) {
    await this.db.setRelayStatus(req.id, status, { error, ...(txHash !== undefined ? { txHash } : {}) });
    this.release(req.id);
    this.event(`relay_${status}`, { request_id: req.id, request_kind: req.kind, account: req.account, tx: txHash ?? null, error, ...extra });
  }

  private release(id: string) {
    this.pending.delete(id);
    this.recovered.delete(id);
  }

  private reserve(id: string, wei: bigint) {
    const p = this.pending.get(id);
    if (p && wei > p.reserve) p.reserve = wei;
  }

  private crashPoint(name: string) {
    if (this.fault === name) process.kill(process.pid, "SIGKILL");
  }

  /** One `[event]` JSON line per relay step (LOG_EVENTS=0 turns it off). Never signatures or raw bytes. */
  private event(kind: string, data: Record<string, unknown>) {
    if (!this.engine.logEvents) return;
    try {
      console.log(`[event] ${JSON.stringify({ at: new Date().toISOString(), ...data, kind })}`);
    } catch {
      /* logging never stops the relayer */
    }
  }

  /** Sender balances and the budget for /health; read in the background so /health never waits on the RPC. */
  private async refresh() {
    for (const l of [this.join, this.revokeLane]) {
      if (!l) continue;
      try {
        l.balance = await l.sender.balance();
      } catch {
        /* keep the last value */
      }
    }
    await this.budget().catch(() => undefined);
  }
}

function grantJson(g: Grant) {
  return { account: g.account, sessionKey: g.sessionKey, sessionExpiry: g.sessionExpiry.toString(), claimFaucet: g.claimFaucet, deadline: g.deadline.toString(), nonce: g.nonce.toString() };
}

function revokeJson(r: Revoke) {
  return { account: r.account, sessionKey: r.sessionKey, bumpEpoch: r.bumpEpoch, deadline: r.deadline.toString(), nonce: r.nonce.toString() };
}

function grantCalldata(g: Grant, sig: Hex): Hex {
  return encodeFunctionData({ abi: clearingAbi, functionName: "authorizeSessionBySig", args: [g, sig] });
}

function revokeCalldata(r: Revoke, sig: Hex): Hex {
  return encodeFunctionData({ abi: clearingAbi, functionName: "revokeBySig", args: [r, sig] });
}
