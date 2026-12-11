import { decodeEventLog } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import type { Address } from "../shared/orders.ts";
import { isRetryableRead } from "./chain.ts";
import type { Chain } from "./chain.ts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";

/**
 * How fast the indexer reads. The public RPC limits requests per server IP, and
 * the Earn keeper on the same host shares that limit, so a restart that has to
 * catch up on hours of blocks must not read as fast as it can: on 2026-12-06 and
 * 2026-12-08 the catch-up at the head pace got the host rate limited and the
 * Earn keeper's settlement runs refused.
 */
export interface IndexerPace {
  /** Wait between reads once the cursor is at the head. */
  intervalMs: number;
  /** Wait between reads while more than one range behind the head. */
  catchupIntervalMs: number;
  /** Most blocks one eth_getLogs asks for (the public RPC answers up to 10,000). */
  rangeBlocks: bigint;
  /** First wait after a read refused for load; doubles on each refusal in a row. */
  backoffMs: number;
  /** The longest that wait grows to. */
  maxBackoffMs: number;
}

export const DEFAULT_PACE: IndexerPace = {
  intervalMs: 500,
  catchupIntervalMs: 2_000,
  rangeBlocks: 2_000n,
  backoffMs: 5_000,
  maxBackoffMs: 60_000,
};

/**
 * What one tick found: at the head (nothing new, or the last range read), still
 * behind, refused for load, failed for another reason, or skipped because a tick
 * was still running.
 */
export type TickResult = "at_head" | "behind" | "backfill" | "limited" | "failed" | "busy";

/** The wait before the next tick. `limitedInARow` counts refusals, this one included. */
export function nextDelay(result: TickResult, pace: IndexerPace, limitedInARow: number): number {
  if (result === "limited") return Math.min(pace.maxBackoffMs, pace.backoffMs * 2 ** Math.max(0, limitedInARow - 1));
  if (result === "behind" || result === "backfill") return pace.catchupIntervalMs;
  return pace.intervalMs;
}

/**
 * Where the one-time holder backfill stands. A matcher whose cursor was already
 * past old blocks when `series_holders` arrived never read their Trade events
 * into it, so blocks up to `target` (the cursor at that first start) are read
 * again for Trade events only, one range per tick while the live cursor is at the
 * head. `cursor` is saved after each range is stored, so a restart resumes there.
 */
export type HolderBackfill = { cursor: string; target: string } | "done";

const TRADE_EVENT = clearingAbi.find((x: any) => x.type === "event" && x.name === "Trade") as any;

/** A catch-up progress line at most this often. */
const PROGRESS_EVERY_MS = 60_000;

/**
 * Follows the clearing contract's events from a stored cursor. Each block range
 * is processed once; the cursor is saved after the range is applied, and every
 * handler is idempotent, so a replayed range changes nothing.
 */
export class Indexer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private busy = false;
  private limitedInARow = 0;
  private lastProgressAt = 0;
  private wasBehind = false;
  cursor = 0n;
  /** The head block at the last read; 0 before the first. */
  head = 0n;
  /** The wait before the next tick, when the last one was refused for load; 0 otherwise. */
  backoffMs = 0;
  /** Holder backfill: last block read and the block it ends at; null once done. */
  backfill: { cursor: bigint; target: bigint } | null = null;
  private lastBackfillLogAt = 0;
  /** Accounts whose cached balance missed a series the backfill found. */
  private toRefresh = new Set<string>();

  private engine: Engine;
  private chain: Chain;
  private db: Db;
  private startBlock: bigint;
  private pace: IndexerPace;

  constructor(engine: Engine, chain: Chain, db: Db, startBlock: bigint, pace: IndexerPace = DEFAULT_PACE) {
    this.engine = engine;
    this.chain = chain;
    this.db = db;
    this.startBlock = startBlock;
    this.pace = pace;
  }

  async init() {
    const saved = await this.db.getMeta<string>("indexer_cursor");
    const first = this.startBlock > 0n ? this.startBlock - 1n : 0n;
    this.cursor = saved ? BigInt(saved) : first;
    let bf = await this.db.getMeta<HolderBackfill>("holders_backfill");
    if (bf == null) {
      // A fresh database reads every block from the start, Trade events included:
      // nothing to backfill. An existing one backfills up to where it had read.
      bf = this.cursor > first ? { cursor: first.toString(), target: this.cursor.toString() } : "done";
      await this.db.setMeta("holders_backfill", bf);
    }
    this.backfill = bf === "done" ? null : { cursor: BigInt(bf.cursor), target: BigInt(bf.target) };
    // The engine's in-memory list of who traded which series was lost on every
    // restart (only Trade events after the saved cursor refilled it); load it back,
    // so an account's balance reads the series it holds.
    for (const h of await this.db.allHolders()) this.engine.noteTrade(h.seriesId, h.account);
  }

  /** Whether every Trade up to the head is in `series_holders` (backfill done, cursor at the head). */
  get holdersComplete(): boolean {
    return this.backfill === null && this.head > 0n && this.cursor >= this.head;
  }

  /**
   * Whether `series_holders` holds every Trade up to `block`: the backfill is done
   * and the live cursor has passed it. The keeper waits for this before it calls a
   * series fully settled.
   */
  holdersCover(block: bigint): boolean {
    return this.backfill === null && this.cursor >= block;
  }

  /** Reads on its own from now on: each tick schedules the next, so reads never overlap. */
  start() {
    if (this.running) return;
    this.running = true;
    this.schedule(this.pace.intervalMs);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number) {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      const result = await this.tick();
      this.schedule(nextDelay(result, this.pace, this.limitedInARow));
    }, ms);
  }

  async tick(): Promise<TickResult> {
    if (this.busy) return "busy";
    this.busy = true;
    try {
      const result = await this.read();
      this.limitedInARow = 0;
      this.backoffMs = 0;
      this.logProgress(result);
      return result;
    } catch (err) {
      if (isRetryableRead(err)) {
        this.limitedInARow++;
        this.backoffMs = nextDelay("limited", this.pace, this.limitedInARow);
        // One short line: viem's message carries the whole request body.
        console.error(`[indexer] the RPC refused a read for load; next read in ${Math.round(this.backoffMs / 1000)}s (cursor ${this.cursor})`);
        return "limited";
      }
      console.error("[indexer]", (err as Error).message);
      return "failed";
    } finally {
      this.busy = false;
    }
  }

  private logProgress(result: TickResult) {
    if (result === "behind") {
      const now = Date.now();
      if (!this.wasBehind || now - this.lastProgressAt >= PROGRESS_EVERY_MS) {
        console.log(`[indexer] catching up: block ${this.cursor} of ${this.head}, ${this.head - this.cursor} to go`);
        this.lastProgressAt = now;
      }
      this.wasBehind = true;
    } else if (result === "at_head" && this.wasBehind) {
      console.log(`[indexer] caught up at block ${this.cursor}`);
      this.wasBehind = false;
    }
    if (result === "backfill" && this.backfill) {
      const now = Date.now();
      if (now - this.lastBackfillLogAt >= PROGRESS_EVERY_MS) {
        console.log(`[indexer] holder backfill: block ${this.backfill.cursor} of ${this.backfill.target}`);
        this.lastBackfillLogAt = now;
      }
    }
  }

  /** Reads the next backfill range (Trade events only) and stores its holders. */
  private async backfillStep(): Promise<void> {
    const bf = this.backfill!;
    const to = bf.target - bf.cursor > this.pace.rangeBlocks ? bf.cursor + this.pace.rangeBlocks : bf.target;
    const logs = await this.chain.client.getLogs({ address: this.chain.clearing, event: TRADE_EVENT, fromBlock: bf.cursor + 1n, toBlock: to } as any);
    const rows: { seriesId: number; account: string }[] = [];
    const stale = new Set<string>();
    for (const log of logs as any[]) {
      const a = log.args ?? (decodeEventLog({ abi: clearingAbi, data: log.data, topics: log.topics }) as any).args;
      const seriesId = Number(a.seriesId);
      for (const acct of [a.maker, a.taker] as string[]) {
        const k = acct.toLowerCase();
        // An account already read without this series has a balance that misses it.
        if (this.engine.accounts?.has(k) && !this.engine.tradedSeries?.get(k)?.has(seriesId)) stale.add(k);
      }
      this.engine.noteTrade(seriesId, a.maker, a.taker);
      rows.push({ seriesId, account: a.maker }, { seriesId, account: a.taker });
    }
    if (rows.length) await this.db.addHolders(rows);
    // Only accounts already read are refreshed (few: those in use since the start);
    // others read the full list when first asked. Queued, not done here: a replayed
    // range would no longer see them as stale, so the queue survives a refused read.
    for (const k of stale) this.toRefresh.add(k);
    if (to >= bf.target) {
      await this.db.setMeta("holders_backfill", "done");
      this.backfill = null;
      console.log(`[indexer] holder backfill done at block ${to}`);
    } else {
      await this.db.setMeta("holders_backfill", { cursor: to.toString(), target: bf.target.toString() });
      this.backfill = { cursor: to, target: bf.target };
    }
    await this.refreshQueued();
  }

  /** Refreshes queued accounts; one that fails stays queued for the next tick. */
  private async refreshQueued() {
    for (const k of [...this.toRefresh]) {
      await this.engine.refreshAccount(k as Address);
      this.toRefresh.delete(k);
    }
  }

  /** Reads and applies the next range; throws what the RPC threw. */
  private async read(): Promise<TickResult> {
    if (this.toRefresh.size) await this.refreshQueued();
    const head = await this.chain.client.getBlockNumber();
    this.head = head;
    if (head <= this.cursor) {
      // Live reads come first; the backfill uses only ticks with nothing new to read.
      if (this.backfill) {
        await this.backfillStep();
        return this.backfill ? "backfill" : "at_head";
      }
      return "at_head";
    }
    const to = head - this.cursor > this.pace.rangeBlocks ? this.cursor + this.pace.rangeBlocks : head;
    const logs = await this.chain.client.getLogs({ address: this.chain.clearing, fromBlock: this.cursor + 1n, toBlock: to });
    const dirty = new Set<string>();
    const withdrawn = new Set<string>();
    const holders: { seriesId: number; account: string }[] = [];
    for (const log of logs) {
      let ev: { eventName: string; args: any };
      try {
        ev = decodeEventLog({ abi: clearingAbi, data: log.data, topics: log.topics }) as any;
      } catch {
        continue;
      }
      const a = ev.args;
      switch (ev.eventName) {
        case "SeriesListed":
          await this.engine.admitSeries(await this.chain.getSeries(Number(a.seriesId)));
          this.engine.emit("instruments", {});
          break;
        case "SeriesFinalized":
          this.engine.series.set(Number(a.seriesId), await this.chain.getSeries(Number(a.seriesId)));
          break;
        case "Deposited":
        case "FaucetCredited":
        case "AccountSettled":
          dirty.add(a.account);
          break;
        case "Withdrawn":
          withdrawn.add(a.account);
          break;
        case "Trade":
          this.engine.noteTrade(Number(a.seriesId), a.maker, a.taker);
          holders.push({ seriesId: Number(a.seriesId), account: a.maker }, { seriesId: Number(a.seriesId), account: a.taker });
          dirty.add(a.maker);
          dirty.add(a.taker);
          break;
        case "SessionAuthorized":
          this.engine.sessions.set(`${a.account}:${a.key}`.toLowerCase(), { expiry: Number(a.expiry), revoked: false });
          break;
        case "SessionRevoked":
          await this.engine.onSessionRevoked(a.account, a.key);
          break;
        case "EpochBumped":
          await this.engine.onEpoch(a.account);
          break;
        case "OrderClosed":
          await this.engine.onOrderClosed(a.account, BigInt(a.nonce));
          break;
      }
    }
    // Stored before the cursor moves: a range cut short is read again, and a pair
    // already stored is not stored twice, so no holder is skipped or duplicated.
    if (holders.length) await this.db.addHolders(holders);
    for (const acct of dirty) if (!withdrawn.has(acct)) await this.engine.refreshAccount(acct as Address);
    for (const acct of withdrawn) await this.engine.enforceReserve(acct as Address);
    this.cursor = to;
    await this.db.setMeta("indexer_cursor", to.toString());
    return to >= head ? "at_head" : "behind";
  }
}
