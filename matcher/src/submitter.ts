import { hashTypedData, parseEventLogs } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import { ORDER_TYPES, eip712Domain, type Address, type Hex } from "../shared/orders.ts";
import { TransportError, type Chain, safeError } from "./chain.ts";
import type { Db } from "./db.ts";
import type { Engine, FillRec, Rec } from "./engine.ts";

const RECEIPT_POLL_MS = 200;
// Local tests may shorten the drop check (MATCHER_DROP_CHECK_MS); 30 s otherwise.
const DROP_CHECK_AFTER_MS = Number(process.env.MATCHER_DROP_CHECK_MS || 30_000);
const RETRY_MS = 1_000;
// An unsigned fill that cannot even be checked or simulated (a node error that
// does not go away) is given up after this many tries, so it cannot block the
// queue. Nothing was signed, so nothing can land.
const MAX_UNSIGNED_ATTEMPTS = Number(process.env.MATCHER_MAX_UNSIGNED_ATTEMPTS || 60);
// How long a fill waits before it is tried again while the filler has no gas money.
const FUNDS_RETRY_MS = Number(process.env.MATCHER_FUNDS_RETRY_MS || 15_000);
// A transaction the node refuses as invalid for another reason (its fee, its gas
// limit) is signed afresh this many times before the fill is given up.
const MAX_REFUSED_SENDS = 5;
const ZERO_HASH = `0x${"00".repeat(32)}`;

type Why = { name: string; args: readonly unknown[] };
/** What became of one try: finished; nothing sent yet, try again; or refused for lack of gas money. */
type Tried = "done" | "retry" | "unfunded";
type Sub = { id: string; fill_id: string; raw: string; hash: string; nonce: number; status: string };

/**
 * One fill transaction in flight at a time.
 *
 * Before signing, both sides are checked again against the current mark, band
 * and session state (`Engine.preflight`). The signed raw transaction and its
 * hash are written before broadcast. From that point the outcome is decided
 * only by the chain: a lost RPC response, a timeout or a crash never turns a
 * fill into `reverted`; the hash is tracked until a receipt shows up, or the
 * filler's nonce is provably used by another transaction. After a restart every
 * fill still `matched` is reconciled from its submissions, whatever their
 * recorded status.
 */
export class Submitter {
  private running = false;
  private stopped = false;
  inFlight: string | null = null;
  /** When the submitter took up the fill in flight (ms). */
  inFlightSince: number | null = null;
  /** Fills whose transaction the node refuses for a reason only the owner can fix (e.g. filler funds). */
  stuck = new Map<string, string>();
  /** Local test hook: hold matched fills before submission to stage races. */
  hold = false;
  /** While in-flight transactions from before a restart are resolved, nothing new is sent. */
  recovering = false;
  /** Local fault injection for crash tests ("exit_after_submission_outcome"). */
  private fault: string;

  private engine: Engine;
  private chain: Chain;
  private db: Db;

  constructor(engine: Engine, chain: Chain, db: Db, opts: { fault?: string } = {}) {
    this.engine = engine;
    this.chain = chain;
    this.db = db;
    this.fault = opts.fault ?? "";
  }

  stop() {
    this.stopped = true;
  }

  kick() {
    if (this.running || this.stopped || this.hold || this.recovering) return;
    this.running = true;
    void this.loop().finally(() => {
      this.running = false;
      if (this.engine.queue.length > 0 && !this.stopped) setTimeout(() => this.kick(), 50);
    });
  }

  private failures = new Map<string, number>();
  /** Per fill, transactions refused as invalid in a row, before any was accepted. */
  private refusals = new Map<string, number>();

  private async loop() {
    while (!this.stopped && !this.hold && this.engine.queue.length > 0) {
      const id = this.engine.queue[0];
      this.inFlight = id;
      this.inFlightSince ??= Date.now();
      try {
        const tried = await this.process(id);
        if (tried === "done") {
          this.engine.queue.shift();
          this.forget(id);
        } else if (tried === "unfunded") {
          // It stays at the head of the queue: every fill needs the same gas money.
          // Giving it up would only have the crossed pair matched again at once.
          this.inFlight = null;
          await sleep(FUNDS_RETRY_MS);
        } else await this.retryOrGiveUp(id); // nothing reached the chain; try the same fill again
      } catch (err) {
        // If a transaction was signed, the next attempt follows it by hash; if not,
        // it is built again from a fresh nonce (safe: the next fill is only signed
        // after this one has a verdict).
        console.error(`[submitter] ${id}:`, (err as Error).message);
        this.chain.resetNonce();
        await this.retryOrGiveUp(id);
      } finally {
        this.inFlight = null;
      }
    }
  }

  private async retryOrGiveUp(id: string) {
    const n = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, n);
    const f = this.engine.fills.get(id);
    const signed = f ? (await this.db.submissionsForFill(id).catch(() => [{ status: "unknown" }])).some((s) => s.status !== "rejected") : true;
    if (f && f.status === "matched" && !signed && n >= MAX_UNSIGNED_ATTEMPTS) {
      console.error(`[submitter] ${id}: giving up after ${n} failed pre-send attempts (nothing was signed)`);
      await this.revert(f, { name: "presend_unavailable", args: [] }, undefined);
      this.engine.queue.shift();
      this.forget(id);
      return;
    }
    await sleep(RETRY_MS);
  }

  /** The fill left the queue: drop what was kept about trying it. */
  private forget(id: string) {
    this.failures.delete(id);
    this.refusals.delete(id);
    this.stuck.delete(id);
    this.inFlightSince = null;
  }

  private calldata(f: FillRec): Hex {
    const t = this.engine.orders.get(f.takerId)!;
    const legs = f.legs.map((l) => {
      const m = this.engine.orders.get(l.makerId)!;
      return { maker: m.order, sig: m.sig, lots: l.lots };
    });
    return this.chain.fillCalldata(t.order, t.sig, legs);
  }

  /**
   * "done" when the fill left the queue for good (sent and resolved, or given
   * up before anything was sent). Otherwise, or when it throws, no transaction
   * of it is out, so the same fill is tried again from the start.
   */
  private async process(id: string): Promise<Tried> {
    const f = this.engine.fills.get(id);
    if (!f || f.status !== "matched") return "done";
    const subs = await this.db.submissionsForFill(id);
    if (subs.some((s) => s.status !== "rejected")) {
      // Signed before (e.g. a retry after an error): never sign again, follow what exists.
      // "rejected" ones were refused at the first send, so no node holds them.
      await this.reconcile(f);
      return "done";
    }

    const pre = await this.engine.serial(() => this.engine.preflight(id));
    if (pre.action === "skip") return "done";
    if (pre.action === "drop") {
      await this.revert(f, { name: `presend_${pre.why}`, args: [] }, undefined);
      return "done";
    }

    const data = this.calldata(f);
    let sim: Why | null;
    try {
      sim = await this.chain.simulate(data);
    } catch (err) {
      if (err instanceof TransportError) return "retry";
      throw err;
    }
    if (sim) {
      await this.revert(f, sim, undefined);
      return "done";
    }

    let signed: { raw: Hex; hash: Hex; nonce: number };
    try {
      signed = await this.chain.signFill(data);
    } catch {
      this.chain.resetNonce();
      return "retry";
    }
    await this.db.putSubmission({ id: signed.hash, fillId: id, raw: signed.raw, hash: signed.hash, nonce: signed.nonce, status: "signed" });
    this.crashPoint("exit_after_persist");

    // From here on the transaction may exist: only the chain decides the outcome.
    const b = await this.chain.broadcast(signed.raw);
    if (b.outcome === "rejected") {
      await this.db.setSubmissionStatus(signed.hash, "rejected", b.message);
      this.chain.resetNonce();
      if (isUnfunded(b.message)) {
        this.stuck.set(id, safeError(b.message));
        console.error(`[submitter] ${id}: the filler cannot pay for gas (${safeError(b.message)}); trying again in ${Math.round(FUNDS_RETRY_MS / 1000)}s`);
        return "unfunded";
      }
      const n = (this.refusals.get(id) ?? 0) + 1;
      this.refusals.set(id, n);
      if (n < MAX_REFUSED_SENDS) return "retry";
      await this.revert(f, { name: "broadcast_rejected", args: [] }, signed.hash);
      return "done";
    }
    this.stuck.delete(id);
    if (b.outcome === "unknown") console.error(`[submitter] ${id}: broadcast outcome unknown (${b.message}); tracking ${signed.hash}`);
    await this.db.setSubmissionStatus(signed.hash, b.outcome === "unknown" ? "signed" : "broadcast", b.outcome === "unknown" ? b.message : undefined);
    await this.track(f, { hash: signed.hash, raw: signed.raw, nonce: signed.nonce, data });
    return "done";
  }

  /**
   * Follow a signed fill until the chain decides. Every hash signed for it
   * (the original and fee-bumped replacements with the same nonce) is watched.
   * RPC failures only delay. "Dropped" needs the filler's nonce used, no receipt
   * for any of our hashes, the node not knowing any of them, and the contract's
   * own order record showing that this fill did not land, observed three times
   * a second apart (load-balanced RPC backends can lag each other).
   */
  private async track(f: FillRec, tx: { hash: Hex; raw: Hex; nonce: number; data: Hex }) {
    const started = Date.now();
    let lastRebroadcast = 0;
    let strikes = 0;
    for (;;) {
      if (this.stopped) return;
      try {
        const subs = await this.db.submissionsForFill(f.id);
        const hashes = subs.length ? subs.map((x) => x.hash as Hex) : [tx.hash];
        for (const h of hashes) {
          const r = await this.chain.receipt(h);
          if (r) {
            this.stuck.delete(f.id);
            await this.settle(f, h, r.status, tx.data, r.logs);
            return;
          }
        }
        if (Date.now() - started > DROP_CHECK_AFTER_MS) {
          const confirmed = await this.chain.confirmedNonce();
          if (confirmed > tx.nonce) {
            let known = false;
            for (const h of hashes) if (await this.chain.txKnown(h)) known = true;
            const landed = await this.takerShowsFill(f);
            strikes = known || landed ? 0 : strikes + 1;
            if (strikes >= 3) {
              for (const h of hashes) await this.db.setSubmissionStatus(h, "dropped");
              this.chain.resetNonce();
              this.stuck.delete(f.id);
              await this.revert(f, { name: "dropped", args: [] }, tx.hash);
              return;
            }
            await sleep(1_000);
            continue;
          }
          if (Date.now() - lastRebroadcast > DROP_CHECK_AFTER_MS) {
            lastRebroadcast = Date.now();
            await this.rebroadcastOrReplace(f, subs.length ? subs : [{ id: tx.hash, raw: tx.raw, hash: tx.hash, nonce: tx.nonce, status: "signed" } as any], tx);
          }
        }
      } catch (err) {
        if (!(err instanceof TransportError)) console.error(`[submitter] tracking ${f.id}:`, (err as Error).message);
      }
      await sleep(RECEIPT_POLL_MS);
    }
  }

  /** Does the contract's record of the taker order show this pending fill as done? */
  private async takerShowsFill(f: FillRec): Promise<boolean> {
    const t = this.engine.orders.get(f.takerId);
    if (!t) return false;
    const st = await this.chain.orderStateOf(t.order.account, t.order.nonce);
    return st.filled > t.filled || (t.order.tif !== 0 && st.closed);
  }

  /**
   * The nonce is still unused and nothing landed: send the newest signed bytes
   * again. If the node refuses them for their fee, sign the same calldata with
   * the same nonce at a higher fee (written before it is sent) and watch both.
   * If the filler cannot pay at all, report the fill as stuck.
   */
  private async rebroadcastOrReplace(f: FillRec, subs: Sub[], tx: { nonce: number; data: Hex }) {
    const latest = subs[subs.length - 1];
    const b = await this.chain.broadcast(latest.raw as Hex);
    if (b.outcome === "sent" || b.outcome === "known") {
      await this.db.setSubmissionStatus(latest.id, "broadcast");
      this.stuck.delete(f.id);
      return;
    }
    if (b.outcome !== "rejected") return;
    await this.db.setSubmissionStatus(latest.id, "refused", b.message);
    console.error(`[submitter] ${f.id}: rebroadcast refused (${b.message})`);
    if (/underpriced|fee cap|max fee|replacement|fee too low/i.test(b.message ?? "")) {
      const bump = 2n ** BigInt(Math.min(subs.length, 6));
      const r = await this.chain.signFill(tx.data, { nonce: tx.nonce, feeBump: bump });
      await this.db.putSubmission({ id: r.hash, fillId: f.id, raw: r.raw, hash: r.hash, nonce: r.nonce, status: "signed" });
      const rb = await this.chain.broadcast(r.raw);
      if (rb.outcome === "sent" || rb.outcome === "known") await this.db.setSubmissionStatus(r.hash, "broadcast");
      console.error(`[submitter] ${f.id}: replacement ${r.hash} at ${bump}x fees (${rb.outcome})`);
    } else {
      this.stuck.set(f.id, b.message ? safeError(b.message) : "refused");
    }
  }

  /** Write the chain's verdict: submission status first, then the fill's outcome in the log. */
  private async settle(f: FillRec, hash: Hex, status: "success" | "reverted", data: Hex, logs?: any[]) {
    if (status === "success") {
      await this.db.setSubmissionStatus(hash, "confirmed");
      this.crashPoint("exit_after_submission_outcome");
      await this.confirm(f, hash, logs);
    } else {
      await this.db.setSubmissionStatus(hash, "reverted");
      this.crashPoint("exit_after_submission_outcome");
      await this.revert(f, await this.revertReason(data), hash);
    }
  }

  private crashPoint(name: string) {
    if (this.fault === name) process.kill(process.pid, "SIGKILL");
  }

  private participants(f: FillRec): Rec[] {
    const list = [this.engine.orders.get(f.takerId)!];
    for (const l of f.legs) list.push(this.engine.orders.get(l.makerId)!);
    return list.filter(Boolean);
  }

  /**
   * Record a landed fill with what the chain actually traded: the Trade events
   * of this receipt for this taker, per maker order. A reduce-only taker can be
   * clipped on chain; planned lots that did not trade return to their makers.
   */
  private async confirm(f: FillRec, hash: Hex, logs?: any[]) {
    if (f.status !== "matched") return;
    if (!logs) logs = (await this.retrying(() => this.chain.receipt(hash)))?.logs;
    const taker = this.engine.orders.get(f.takerId)!;
    // Without the receipt (a node that no longer has it) the recorded verdict stands
    // with the planned lots; with it, only what traded is credited.
    const trades = logs ? (parseEventLogs({ abi: clearingAbi, logs, eventName: "Trade" }) as any[]) : null;
    const actual = new Map<string, bigint>();
    for (const e of trades ?? []) {
      if (e.args.taker.toLowerCase() !== taker.order.account.toLowerCase() || e.args.takerNonce !== taker.order.nonce) continue;
      const id = `${e.args.maker.toLowerCase()}:${e.args.makerNonce.toString()}`;
      actual.set(id, (actual.get(id) ?? 0n) + BigInt(e.args.lots));
    }
    const accounts = new Set(this.participants(f).map((r) => r.order.account));
    for (const a of accounts) await this.retrying(() => this.engine.refreshAccount(a as Address), true);
    await this.engine.serial(() =>
      this.engine.record("fill_confirmed", {
        id: f.id,
        txHash: hash,
        actual: trades ? f.legs.map((l) => ({ makerId: l.makerId, lots: (actual.get(l.makerId) ?? 0n).toString() })) : undefined,
      }),
    );
    for (const r of this.participants(f)) this.engine.emit("orders", { account: r.order.account.toLowerCase(), id: r.id });
    this.engine.emit("trade", { fillId: f.id });
    this.engine.emit("book", { seriesId: f.seriesId });
    await this.afterVerdict(f);
  }

  /**
   * Reserve checks deferred while a fill was open run now: for every side of
   * this fill, and for every account whose check was put off earlier (e.g. a
   * maker whose leg was dropped from an amended fill).
   */
  private async afterVerdict(f: FillRec) {
    const accounts = new Set<string>([...this.participants(f).map((r) => r.order.account), ...this.engine.deferredReserve]);
    for (const a of accounts) {
      if (this.engine.hasPendingFill(a as Address)) continue;
      await this.engine.enforceReserve(a as Address).catch((err) => console.error("[submitter] reserve check:", (err as Error).message));
    }
  }

  /** Handle a fill that did not (or will not) happen: retire whoever made it fail, return the rest. */
  async revert(f: FillRec, why: Why, hash: Hex | undefined) {
    if (!f || f.status !== "matched") return;
    const parts = this.participants(f);
    // The verdict first: it also cancels an IOC taker's rest (finishIoc), so the
    // cleanup below can fail or be cut short by a crash without leaving it open.
    await this.engine.serial(() => this.engine.record("fill_reverted", { id: f.id, reason: why.name, txHash: hash }));
    try {
      await this.cleanup(f, why, parts);
    } catch (err) {
      console.error(`[submitter] cleanup after ${f.id} (${why.name}):`, (err as Error).message);
    }
    for (const r of parts) this.engine.emit("orders", { account: r.order.account.toLowerCase(), id: r.id });
    this.engine.emit("book", { seriesId: f.seriesId });
    await this.afterVerdict(f);
  }

  /** Retire whoever made the fill fail. Best effort: each step can be retried by later events. */
  private async cleanup(f: FillRec, why: Why, parts: Rec[]) {
    const taker = parts[0];
    const now = this.engine.now();
    switch (why.name) {
      case "InsufficientBalance": {
        const who = String(why.args[0] ?? "").toLowerCase();
        for (const r of parts) if (r.order.account.toLowerCase() === who) await this.serialClose(r, "insufficient_balance");
        break;
      }
      case "SignerNotAuthorized": {
        for (const r of parts) {
          if (!r.session) continue;
          const st = await this.engine.sessionOf(r.order.account, r.order.signer, true).catch(() => null);
          if (st?.revoked) await this.engine.onSessionRevoked(r.order.account, r.order.signer);
          else if (st && st.expiry <= now) await this.serialClose(r, "session_expired");
        }
        break;
      }
      case "StaleEpoch":
        for (const a of new Set(parts.map((r) => r.order.account))) await this.engine.onEpoch(a);
        break;
      case "OrderClosedErr":
      case "NonceBoundToOtherOrder":
      case "Overfill":
        await this.closeUnmatchable(f, parts);
        break;
      case "TradingClosed":
      case "SeriesNotOpen":
      case "OrderExpired":
      case "presend_trading_closed":
        await this.engine.sweepExpired();
        break;
      case "dropped":
      case "reverted_unknown":
        break;
      case "broadcast_rejected":
        // Nobody's order is at fault, but the same pair would be matched and
        // refused again every second: the order that asked for the trade ends.
        await this.serialClose(taker, "fill_failed");
        break;
      default:
        // presend_* reasons already retired the orders that failed their checks.
        if (!why.name.startsWith("presend_")) await this.serialClose(taker, "fill_failed");
    }
  }

  /**
   * The contract refuses one of these orders for good: it is closed there, its
   * nonce belongs to another order, or it has filled more than the engine knows
   * (a lost database). Left open it would be matched and refused every second.
   * A backend can lag the one that refused, so the reads are repeated; if none
   * of them shows which order it is, the taker ends, so the loop does too.
   */
  private async closeUnmatchable(f: FillRec, parts: Rec[]) {
    const planned = (r: Rec) => f.legs.filter((l) => r.id === f.takerId || l.makerId === r.id).reduce((n, l) => n + l.lots, 0n);
    for (let i = 0; i < 3; i++) {
      let found = false;
      for (const r of parts) {
        const st = await this.chain.orderStateOf(r.order.account, r.order.nonce).catch(() => null);
        if (!st) continue;
        const digest = hashTypedData({ domain: eip712Domain(this.engine.clearing), types: ORDER_TYPES, primaryType: "Order", message: r.order as any });
        const other = st.hash !== ZERO_HASH && st.hash.toLowerCase() !== digest.toLowerCase();
        if (!st.closed && !other && st.filled + planned(r) <= r.order.lots) continue;
        await this.serialClose(r, st.closed ? "onchain_cancel" : "onchain_mismatch");
        found = true;
      }
      if (found) return;
      await sleep(RETRY_MS);
    }
    await this.serialClose(parts[0], "fill_failed");
  }

  private async serialClose(r: Rec, reason: string) {
    await this.engine.serial(() => this.engine.close(r, "cancelled", reason));
  }

  /**
   * Bring one matched fill to a verdict from whatever it left behind. The
   * submission status recorded in the database is authoritative for confirmed
   * and reverted (it is written only after the receipt was read); otherwise
   * look the hashes up on chain, and keep tracking what may still land.
   */
  private async reconcile(f: FillRec) {
    const subs = (await this.db.submissionsForFill(f.id)) as Sub[];
    const data = this.calldata(f);
    const done = subs.find((s) => s.status === "confirmed" || s.status === "reverted");
    if (done) {
      await this.settleRecorded(f, done, data);
      return;
    }
    for (const s of subs) {
      const r = await this.retrying(() => this.chain.receipt(s.hash as Hex));
      if (r) {
        await this.settle(f, s.hash as Hex, r.status, data, r.logs);
        return;
      }
    }
    // "refused" is a transaction the node once took and later would not take again:
    // it may still sit in another mempool, so only the chain can give it up.
    const live = subs.filter((s) => s.status === "signed" || s.status === "broadcast" || s.status === "refused");
    if (live.length === 0) {
      // Every attempt was rejected or dropped and never landed: nothing happened on chain.
      await this.revert(f, { name: "dropped", args: [] }, subs[0]?.hash as Hex);
      return;
    }
    const s = live[live.length - 1];
    const b = await this.chain.broadcast(s.raw as Hex);
    if (b.outcome === "sent" || b.outcome === "known") await this.db.setSubmissionStatus(s.id, "broadcast");
    await this.track(f, { hash: s.hash as Hex, raw: s.raw as Hex, nonce: s.nonce, data });
  }

  private async settleRecorded(f: FillRec, s: Sub, data: Hex) {
    if (s.status === "confirmed") await this.confirm(f, s.hash as Hex);
    else await this.revert(f, await this.revertReason(data), s.hash as Hex);
  }

  /**
   * Why a landed transaction reverted, by simulating it again (retried through
   * RPC errors). If no reason can be found, a neutral reason retires no one.
   */
  private async revertReason(data: Hex): Promise<Why> {
    for (let i = 0; i < 10; i++) {
      try {
        return (await this.chain.simulate(data)) ?? { name: "reverted_unknown", args: [] };
      } catch {
        await sleep(RETRY_MS);
      }
    }
    return { name: "reverted_unknown", args: [] };
  }

  private async retrying<T>(fn: () => Promise<T>, anyError = false): Promise<T> {
    for (;;) {
      try {
        return await fn();
      } catch (err) {
        if (!anyError && !(err instanceof TransportError)) throw err;
        if (this.stopped) throw err;
        await sleep(RETRY_MS);
      }
    }
  }

  /** After a restart: reconcile every fill still `matched`, oldest first, before sending anything new. */
  async recover() {
    this.recovering = true;
    const unsent: string[] = [];
    try {
      const matched = [...this.engine.fills.values()].filter((f) => f.status === "matched").sort((a, b) => a.seq - b.seq);
      let todo = matched;
      // An RPC failure on one fill must not stop the others: retry until each has a verdict.
      while (todo.length > 0 && !this.stopped) {
        const again: FillRec[] = [];
        for (const f of todo) {
          try {
            const subs = await this.db.submissionsForFill(f.id);
            if (subs.every((s) => s.status === "rejected")) unsent.push(f.id);
            else await this.reconcile(f);
          } catch (err) {
            console.error(`[recover] ${f.id}:`, (err as Error).message);
            again.push(f);
          }
        }
        todo = again.filter((f) => f.status === "matched");
        if (todo.length) await sleep(RETRY_MS);
      }
      // Submissions left open for fills that already have a verdict in the log.
      for (const s of await this.db.openSubmissions()) {
        const f = this.engine.fills.get(s.fill_id);
        if (!f || f.status !== "matched") await this.db.setSubmissionStatus(s.id, f?.status === "confirmed" ? "confirmed" : "stale");
      }
    } finally {
      this.chain.resetNonce();
      // Matched but never signed: nothing reached the chain, so these are sent as usual.
      const queued = new Set(this.engine.queue);
      for (const id of unsent) if (!queued.has(id)) this.engine.queue.push(id);
      this.recovering = false;
      this.kick();
    }
    // Checks that a crash may have cut short (cleanup after a verdict, deferred
    // reserve checks): run the reserve check once for every account with open orders.
    const accounts = new Set(this.engine.openOrders().map((r) => r.order.account));
    for (const a of accounts) {
      if (this.engine.hasPendingFill(a)) continue;
      await this.engine.enforceReserve(a).catch((err) => console.error("[recover] reserve check:", (err as Error).message));
    }
  }
}

/** Did the node refuse the transaction because its sender cannot pay for it? */
const isUnfunded = (message: string | undefined) => /insufficient funds/i.test(message ?? "");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
