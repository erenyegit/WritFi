import { createWalletClient, encodeAbiParameters, http, keccak256, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { clearingAbi } from "../shared/abi.ts";
import { CHAIN_ID, type Address } from "../shared/orders.ts";
import { decodeRevert, giwa, isRevertError, isTransportError, safeError, type Chain } from "./chain.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";
import type { Indexer } from "./indexer.ts";

const FEED_ID = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const FALLBACK_AFTER = 300;
const DEADLINE_AFTER = 7 * 86_400;
const PAGE = 100;
/** How long a fetched proof is reused by the other series of the same expiry, and a failed fetch is shared by them (ms). */
const PROOF_KEEP_MS = 10 * 60_000;
const PROOF_FAIL_KEEP_MS = 1_000;

export interface Proof {
  data: Hex;
  update: Hex;
  publishTime: number;
  requestedAt: number;
}

/**
 * Settlement keeper. For each series, by chain time:
 *   T <= now < D   fetch the first tick at T and call recordNormal (finalizes)
 *   F <= now < D   fetch the first tick at F and call recordFallback (stored only)
 *   now >= D       finalizeAfterDeadline (fallback if recorded, else cancel)
 *   finalized      settleAccounts in pages of 100 holders until none is left;
 *                  holders come from on-chain Trade events (series_holders), so a
 *                  series is not called done until the indexer has read past it
 * Every call is idempotent on chain (a repeat reverts harmlessly and is
 * simulated first, so it is not sent). Accepted proofs are archived with feed
 * id, anchor, publish time and hash. The keeper restarts from chain state.
 */
export class Keeper {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private account: PrivateKeyAccount;
  private wallet;
  /** Local test hook: pause the settleAccounts phase. */
  holdSettle = false;
  /** Local test hook: proofs of these kinds are "unavailable" (normal / fallback). */
  failKinds = new Set<string>();
  /** The chain could not be read this tick. */
  private tickError: string | null = null;
  /**
   * What each step of each series failed with last, until that step succeeds or
   * the series no longer needs it. Retries are up to a minute apart, so an error
   * kept for one tick only would be invisible most of the time.
   */
  private errors = new Map<string, string>();
  get lastError(): string | null {
    return this.tickError ?? this.errors.values().next().value ?? null;
  }
  /** Chain time at the last tick, and when the keeper last got anything done (ms). */
  private chainNow = 0;
  lastProgressAt = Date.now();
  private proofs = new Map<number, { until: number; proof: Promise<Proof> }>();
  attempts = new Map<string, number>();
  /** Next time (wall clock, ms) a failed proof fetch may be retried: 2, 4, 8 … 60 s. */
  private retryAt = new Map<string, number>();
  /** Series whose every holder has been processed (re-checked after a restart). */
  private done = new Set<number>();
  /** Per finalized series, holders already found settled or flat: not read again. */
  private checked = new Map<number, Set<string>>();
  /** Per finalized series, a block at or after its finalization (the head when first seen so). */
  private finalSeenAt = new Map<number, bigint>();
  /**
   * Whether the chain-derived holder list is complete up to a block (see
   * Indexer.holdersCover). Without an indexer (tests) it is taken as complete.
   */
  private holdersCover: (block: bigint) => boolean;
  /**
   * Finalized series not yet done: holders found still unsettled, and whether the
   * holder list is complete. While it is not, `pending` is only what is known so
   * far, never a confirmed remaining count (0 there does not mean all settled).
   */
  private progress = new Map<number, { pending: number; holdersComplete: boolean; since: number }>();

  private cfg: Config;
  private engine: Engine;
  private chain: Chain;
  private db: Db;

  constructor(cfg: Config, engine: Engine, chain: Chain, db: Db, key: Hex, indexer?: Pick<Indexer, "holdersCover">) {
    this.cfg = cfg;
    this.engine = engine;
    this.chain = chain;
    this.db = db;
    this.holdersCover = indexer ? (b) => indexer.holdersCover(b) : () => true;
    this.account = privateKeyToAccount(key);
    this.wallet = createWalletClient({ account: this.account, chain: { ...giwa, rpcUrls: { default: { http: [cfg.rpcUrl] } } } as any, transport: http(cfg.rpcUrl) });
  }

  static async ensureSchema(db: Db) {
    await db.pg.exec(`
      create table if not exists proofs (
        id bigserial primary key,
        series_id integer not null,
        kind text not null,
        anchor bigint not null,
        feed_id text not null,
        publish_time bigint not null,
        update_hex text not null,
        update_hash text not null,
        requested_at bigint not null,
        submitted_at bigint,
        tx_hash text,
        unique (series_id, kind)
      );
    `);
  }

  get address(): Address {
    return this.account.address;
  }

  start(intervalMs = 2_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const block = await this.chain.client.getBlock({ blockTag: "latest" });
      this.tickError = null;
      const now = (this.chainNow = Number(block.timestamp));
      for (const s of [...this.engine.series.values()]) {
        // No read while there is nothing to do: an open series far from its expiry,
        // or a finalized one whose accounts are all settled.
        if (s.state === 0 && now < s.expiry - 30) continue;
        if (s.state !== 0 && this.done.has(s.id)) continue;
        try {
          await this.serve(s, now, block.number!);
          this.errors.delete(`${s.id}:step`);
        } catch (err) {
          // The RPC is down: it is for the other series too. Anything else is this
          // series' own trouble and must not keep the later ones from settling.
          if (isTransportError(err)) throw err;
          this.fail(`${s.id}:step`, `series ${s.id}: ${safeError(err)}`);
        }
      }
      this.lastProgressAt = Date.now();
    } catch (err) {
      this.tickError = safeError(err);
      if (!isTransportError(err)) console.error("[keeper]", this.tickError);
    } finally {
      this.busy = false;
    }
  }

  private async serve(s: { id: number; state: number }, now: number, block: bigint) {
    // A finalized or cancelled series never changes again: it is not read again
    // while it waits (it may wait for the holder backfill, every tick).
    const fresh = s.state !== 0 ? (s as Awaited<ReturnType<Chain["getSeries"]>>) : await this.chain.getSeries(s.id);
    if (fresh !== s) this.engine.series.set(s.id, fresh);
    if (fresh.state === 0) return this.drive(fresh, now);
    // Finalized, here or by anyone else: how the record failed before no longer matters.
    for (const step of ["normal", "fallback", "deadline"]) this.errors.delete(`${s.id}:${step}`);
    if (!this.finalSeenAt.has(fresh.id)) this.finalSeenAt.set(fresh.id, block);
    if (!this.holdSettle && !this.done.has(fresh.id)) await this.settle(fresh.id);
  }

  private fail(step: string, message: string) {
    if (this.errors.get(step) !== message) console.error("[keeper]", message);
    this.errors.set(step, message);
  }

  private async drive(s: { id: number; expiry: number; hasFallback?: boolean }, now: number) {
    const T = s.expiry;
    const F = T + FALLBACK_AFTER;
    const D = T + DEADLINE_AFTER;
    if (now >= D) {
      await this.send("finalizeAfterDeadline", [BigInt(s.id)], `${s.id}:deadline`);
      return;
    }
    if (now >= T) {
      const done = await this.tryRecord(s.id, "normal", T);
      if (done) return;
    }
    if (s.hasFallback) this.errors.delete(`${s.id}:fallback`);
    if (now >= F && !s.hasFallback) await this.tryRecord(s.id, "fallback", F);
  }

  private async tryRecord(seriesId: number, kind: "normal" | "fallback", anchor: number): Promise<boolean> {
    const key = `${seriesId}:${kind}`;
    if (Date.now() < (this.retryAt.get(key) ?? 0)) return false;
    const n = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, n);
    this.retryAt.set(key, Date.now() + Math.min(60_000, 1_000 * 2 ** Math.min(n, 6)));
    const proof = await (this.failKinds.has(kind) ? Promise.reject(new Error(`${kind} proof unavailable (test hook)`)) : this.proofFor(anchor)).catch((e) => {
      this.fail(key, `${kind} proof for series ${seriesId}: ${safeError(e)}`);
      return null;
    });
    if (!proof) return false;
    const fn = kind === "normal" ? "recordNormal" : "recordFallback";
    // Archive first (write-ahead): if the transaction lands and the process dies or
    // the receipt is lost, the proof that was submitted is still on record.
    await this.db.pg.query(
      `insert into proofs (series_id, kind, anchor, feed_id, publish_time, update_hex, update_hash, requested_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (series_id, kind) do update set publish_time = excluded.publish_time, update_hex = excluded.update_hex,
         update_hash = excluded.update_hash, requested_at = excluded.requested_at where proofs.tx_hash is null`,
      [seriesId, kind, anchor, FEED_ID, proof.publishTime, proof.update, keccak256(proof.update), proof.requestedAt],
    );
    const hash = await this.send(fn, [BigInt(seriesId), proof.data], key);
    if (!hash) {
      // The contract may refuse this very proof: the next try asks for it again.
      this.proofs.delete(anchor);
      return false;
    }
    await this.db.pg.query("update proofs set submitted_at = $3, tx_hash = $4 where series_id = $1 and kind = $2", [
      seriesId,
      kind,
      Math.floor(Date.now() / 1000),
      hash,
    ]);
    return kind === "normal";
  }

  /** The proof for an anchor, asked for once: every series of an expiry needs the same one. */
  private proofFor(anchor: number): Promise<Proof> {
    const now = Date.now();
    for (const [a, p] of this.proofs) if (p.until <= now) this.proofs.delete(a);
    const have = this.proofs.get(anchor);
    if (have) return have.proof;
    const entry = { until: now + PROOF_KEEP_MS, proof: this.fetchProof(anchor) };
    entry.proof.catch(() => (entry.until = Date.now() + PROOF_FAIL_KEEP_MS));
    this.proofs.set(anchor, entry);
    return entry.proof;
  }

  /** The first BTC/USD tick at or after `anchor`, as the adapter's `data`. */
  async fetchProof(anchor: number): Promise<Proof> {
    const requestedAt = Math.floor(Date.now() / 1000);
    if (this.cfg.proofSource === "hermes") {
      const { update, publishTime } = await fetchHermesUpdate(this.cfg.hermesUrl, this.cfg.pythApiKey, anchor);
      return { data: encodeAbiParameters([{ type: "bytes[]" }], [[update]]), update, publishTime, requestedAt };
    }
    if (this.cfg.proofSource === "mock") {
      // Local only (MockTickAdapter): a tick at the anchor from the pinned index.
      const idx = this.engine.feeds.index?.value;
      if (!idx) throw new Error("mock proof needs an index");
      const price = BigInt(Math.round(idx * 1e8));
      const data = encodeAbiParameters(
        [{ type: "uint64" }, { type: "uint64" }, { type: "uint64" }, { type: "uint64" }],
        [BigInt(anchor), BigInt(anchor - 1), price, price / 1000n],
      );
      return { data, update: data, publishTime: anchor, requestedAt };
    }
    throw new Error("no proof source configured");
  }

  /**
   * Accounts that may hold a position in the series: both sides of every on-chain
   * Trade the indexer recorded (series_holders), plus both sides of every fill in
   * the log that has not reverted (a matched one may land before the indexer sees
   * it). The chain list does not depend on the log, so fills lost from it (as in the
   * 2026-12-06 data loss) still get settled. Lowercase, each account once.
   */
  async holders(seriesId: number): Promise<Address[]> {
    const set = new Set<string>(await this.db.holdersOf(seriesId));
    for (const f of this.engine.fills.values()) {
      if (f.seriesId !== seriesId || f.status === "reverted") continue; // matched ones may have landed
      const t = this.engine.orders.get(f.takerId);
      if (t) set.add(t.order.account.toLowerCase());
      for (const l of f.legs) {
        const m = this.engine.orders.get(l.makerId);
        if (m) set.add(m.order.account.toLowerCase());
      }
    }
    return [...set] as Address[];
  }

  private async settle(seriesId: number) {
    let checked = this.checked.get(seriesId);
    if (!checked) this.checked.set(seriesId, (checked = new Set()));
    const pending: Address[] = [];
    // Only holders not yet found settled or flat are read: while the holder list is
    // still being completed this runs every tick, and the RPC is shared.
    for (const a of await this.holders(seriesId)) {
      if (checked.has(a)) continue;
      const [pos, done] = await Promise.all([
        this.chain.client.readContract({ address: this.cfg.clearing, abi: clearingAbi, functionName: "position", args: [BigInt(seriesId), a] }),
        this.chain.client.readContract({ address: this.cfg.clearing, abi: clearingAbi, functionName: "accountSettled", args: [BigInt(seriesId), a] }),
      ]);
      if ((pos as bigint) !== 0n && !done) pending.push(a);
      else checked.add(a);
    }
    const seenAt = this.finalSeenAt.get(seriesId);
    const holdersComplete = seenAt !== undefined && this.holdersCover(seenAt);
    this.progress.set(seriesId, { pending: pending.length, holdersComplete, since: this.progress.get(seriesId)?.since ?? Date.now() });
    if (pending.length === 0) {
      this.errors.delete(`${seriesId}:settle`);
      // Not done while a fill of this series is unresolved (it may add holders), or
      // while the chain holder list may still be missing someone.
      const unresolved = [...this.engine.fills.values()].some((f) => f.seriesId === seriesId && f.status === "matched");
      if (!unresolved && holdersComplete) {
        this.done.add(seriesId);
        this.checked.delete(seriesId);
        this.progress.delete(seriesId);
      }
      return;
    }
    for (let i = 0; i < pending.length; i += PAGE) {
      const page = pending.slice(i, i + PAGE);
      const hash = await this.send("settleAccounts", [BigInt(seriesId), page], `${seriesId}:settle`);
      if (!hash) return;
      for (const a of page) {
        checked.add(a);
        await this.engine.refreshAccount(a);
      }
    }
  }

  /**
   * Simulate, send, wait. Returns the hash on success, null when the call would
   * revert or did. A step is only tried when its time has come, so a revert is a
   * failure to report (`step`), except when somebody else was first: the series
   * is then read as finalized on the next tick, which clears the error.
   */
  private async send(functionName: string, args: unknown[], step: string): Promise<Hex | null> {
    const label = `${functionName} for series ${args[0]}`;
    try {
      await this.chain.client.simulateContract({ address: this.cfg.clearing, abi: clearingAbi as any, functionName, args, account: this.account } as any);
    } catch (err: any) {
      if (isRevertError(err)) {
        this.fail(step, `${label}: the contract refuses it (${decodeRevert(err).name})`);
        return null;
      }
      if (isTransportError(err)) throw err;
      this.fail(step, `${label}: ${safeError(err)}`);
      return null;
    }
    const hash = await this.wallet.writeContract({ address: this.cfg.clearing, abi: clearingAbi as any, functionName, args, chain: undefined, account: this.account } as any);
    const r = await this.chain.client.waitForTransactionReceipt({ hash, pollingInterval: 250 });
    if (r.status !== "success") {
      this.fail(step, `${label}: transaction ${hash} reverted`);
      return null;
    }
    this.errors.delete(step);
    this.lastProgressAt = Date.now();
    return hash;
  }

  status() {
    return {
      address: this.address,
      proof_source: this.cfg.proofSource,
      hold_settle: this.holdSettle,
      last_error: this.lastError,
      // One line per series and step that is failing now.
      errors: Object.fromEntries(this.errors),
      // Series past their expiry and still open, with the seconds since it.
      unfinalized: Object.fromEntries(
        [...this.engine.series.values()].filter((s) => s.state === 0 && this.chainNow > s.expiry).map((s) => [s.id, this.chainNow - s.expiry]),
      ),
      last_progress_age_s: Math.floor((Date.now() - this.lastProgressAt) / 1000),
      attempts: Object.fromEntries(this.attempts),
      // Per finalized series still being settled. holders_complete false: the
      // pending number is a lower bound (the holder list is still being read).
      settling: Object.fromEntries([...this.progress].map(([id, p]) => [id, { pending_known: p.pending, holders_complete: p.holdersComplete }])),
      settling_age_s: Object.fromEntries([...this.progress].map(([id, p]) => [id, Math.floor((Date.now() - p.since) / 1000)])),
    };
  }
}

export const KEEPER_CHAIN_ID = CHAIN_ID;

/**
 * The signed Hermes update for the first BTC/USD tick at or after `anchor`
 * (hex), and that tick's publish time. Shared by the keeper and the preview
 * preflight check, so both exercise the same request.
 */
export async function fetchHermesUpdate(
  hermesUrl: string,
  apiKey: string,
  anchor: number,
): Promise<{ update: Hex; publishTime: number; price1e8: bigint | null }> {
  const res = await fetch(`${hermesUrl}/v2/updates/price/${anchor}?ids[]=${FEED_ID}&encoding=hex&parsed=true`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`hermes ${res.status}: access refused`);
  if (res.status === 404) throw new Error("hermes 404: no update for that time");
  if (!res.ok) throw new Error(`hermes ${res.status}`);
  const body = (await res.json()) as any;
  const raw = String(body?.binary?.data?.[0] ?? "");
  if (!/^(0x)?[0-9a-fA-F]+$/.test(raw)) throw new Error("hermes: no update in the answer");
  const update = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  const pp = body.parsed?.[0]?.price;
  const publishTime = Number(pp?.publish_time ?? 0);
  // The tick price in 1e8 units, scaled the way the adapter scales it.
  let price1e8: bigint | null = null;
  if (pp?.price != null && pp?.expo != null) {
    const raw = BigInt(pp.price);
    const e = Number(pp.expo);
    price1e8 = e >= -8 ? raw * 10n ** BigInt(e + 8) : raw / 10n ** BigInt(-8 - e);
  }
  return { update, publishTime, price1e8 };
}
