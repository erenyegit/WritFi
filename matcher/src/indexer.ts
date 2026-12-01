import { decodeEventLog } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import type { Address } from "../shared/orders.ts";
import type { Chain } from "./chain.ts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";

/**
 * Follows the clearing contract's events from a stored cursor. Each block range
 * is processed once; the cursor is saved after the range is applied, and every
 * handler is idempotent, so a replayed range changes nothing.
 */
export class Indexer {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  cursor = 0n;

  private engine: Engine;
  private chain: Chain;
  private db: Db;
  private startBlock: bigint;

  constructor(engine: Engine, chain: Chain, db: Db, startBlock: bigint) {
    this.engine = engine;
    this.chain = chain;
    this.db = db;
    this.startBlock = startBlock;
  }

  async init() {
    const saved = await this.db.getMeta<string>("indexer_cursor");
    this.cursor = saved ? BigInt(saved) : this.startBlock > 0n ? this.startBlock - 1n : 0n;
  }

  start(intervalMs = 500) {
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
      const head = await this.chain.client.getBlockNumber();
      if (head <= this.cursor) return;
      const to = head - this.cursor > 2_000n ? this.cursor + 2_000n : head;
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
    } catch (err) {
      console.error("[indexer]", (err as Error).message);
    } finally {
      this.busy = false;
    }
  }
}
