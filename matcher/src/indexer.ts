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
export type TickResult = "at_head" | "behind" | "limited" | "failed" | "busy";

/** The wait before the next tick. `limitedInARow` counts refusals, this one included. */
export function nextDelay(result: TickResult, pace: IndexerPace, limitedInARow: number): number {
  if (result === "limited") return Math.min(pace.maxBackoffMs, pace.backoffMs * 2 ** Math.max(0, limitedInARow - 1));
  if (result === "behind") return pace.catchupIntervalMs;
  return pace.intervalMs;
}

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
    this.cursor = saved ? BigInt(saved) : this.startBlock > 0n ? this.startBlock - 1n : 0n;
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
  }

  /** Reads and applies the next range; throws what the RPC threw. */
  private async read(): Promise<TickResult> {
    const head = await this.chain.client.getBlockNumber();
    this.head = head;
    if (head <= this.cursor) return "at_head";
    const to = head - this.cursor > this.pace.rangeBlocks ? this.cursor + this.pace.rangeBlocks : head;
    const logs = await this.chain.client.getLogs({ address: this.chain.clearing, fromBlock: this.cursor + 1n, toBlock: to });
    const dirty = new Set<string>();
    const withdrawn = new Set<string>();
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
    for (const acct of dirty) if (!withdrawn.has(acct)) await this.engine.refreshAccount(acct as Address);
    for (const acct of withdrawn) await this.engine.enforceReserve(acct as Address);
    this.cursor = to;
    await this.db.setMeta("indexer_cursor", to.toString());
    return to >= head ? "at_head" : "behind";
  }
}
