import {
  localFixtureSmiles,
  bandFor,
  bsDelta,
  bsPrice,
  ivFor,
  markStatus,
  smilesFromDeribit,
  type MarkView,
  type Smile,
} from "../shared/pricing.ts";
import { safeError } from "./chain.ts";
import type { Config } from "./config.ts";

const FEED_ID = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

export interface IndexPoint {
  value: number;
  /** Source time, unix seconds (Pyth publish_time, or Deribit's own response time). */
  time: number;
  source: "pyth" | "deribit_index" | "coinbase_spot" | "manual";
}

/**
 * Index and implied-vol inputs with their source times. The mark is computed
 * here, independently of the maker. Locally without a Pyth key the index can
 * come from Deribit's BTC index; loadConfig refuses that outside a local chain.
 */
export class Feeds {
  index: IndexPoint | null = null;
  smiles: Smile[] | null = null;
  ivFetchedAt = 0;
  /** Last failure per source, cleared by the next success (so /health does not report a healed error). */
  indexError: string | null = null;
  ivError: string | null = null;
  get lastError(): string | null {
    return this.indexError ?? this.ivError;
  }
  private timers: NodeJS.Timeout[] = [];
  private nowFn: () => number;

  private cfg: Config;

  constructor(cfg: Config, nowFn: () => number = () => Math.floor(Date.now() / 1000)) {
    this.cfg = cfg;
    this.nowFn = nowFn;
  }

  now() {
    return this.nowFn();
  }

  start() {
    if (this.cfg.indexSource !== "manual") {
      const tick = () =>
        this.refreshIndex().then(
          () => (this.indexError = null),
          (e) => (this.indexError = `index: ${safeError(e)}`),
        );
      tick();
      this.timers.push(setInterval(tick, 2_000));
    }
    if (this.cfg.ivSource !== "manual") {
      const tick = () =>
        this.refreshIv().then(
          () => (this.ivError = null),
          (e) => (this.ivError = `iv: ${safeError(e)}`),
        );
      tick();
      this.timers.push(setInterval(tick, 60_000));
    }
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  setManualIndex(value: number, time: number) {
    this.index = { value, time, source: "manual" };
  }

  setManualSmiles(smiles: Smile[] | null) {
    this.smiles = smiles;
  }

  /** Manual mode only (tests): pin a mark per instrument with a stated IV source and time. */
  manualMarks = new Map<string, number>();
  manualIv: { source: string; time: number } = { source: "local_fixture_exact", time: 0 };

  setManualMark(expiry: number, strike: number, isCall: boolean, mark: number | null) {
    const k = `${expiry}:${strike}:${isCall}`;
    if (mark == null) this.manualMarks.delete(k);
    else this.manualMarks.set(k, mark);
  }

  async refreshIndex() {
    if (this.cfg.indexSource === "pyth") {
      const res = await fetch(`${this.cfg.hermesUrl}/v2/updates/price/latest?ids[]=${FEED_ID}&parsed=true`, {
        headers: { Authorization: `Bearer ${this.cfg.pythApiKey}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) throw new Error(`pyth ${res.status}`);
      const body = (await res.json()) as any;
      const p = body.parsed?.[0]?.price;
      if (!p) throw new Error("pyth: no price");
      this.index = { value: Number(p.price) * 10 ** Number(p.expo), time: Number(p.publish_time), source: "pyth" };
    } else if (this.cfg.indexSource === "coinbase") {
      // Local-only stand-in when Pyth has no key here; labelled as such.
      const res = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", { signal: AbortSignal.timeout(4_000) });
      if (!res.ok) throw new Error(`coinbase ${res.status}`);
      const body = (await res.json()) as any;
      this.index = { value: Number(body.data.amount), time: this.now(), source: "coinbase_spot" };
    } else if (this.cfg.indexSource === "deribit") {
      const res = await fetch(`${this.cfg.deribitUrl}/api/v2/public/get_index_price?index_name=btc_usd`, {
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) throw new Error(`deribit index ${res.status}`);
      const body = (await res.json()) as any;
      this.index = {
        value: Number(body.result.index_price),
        time: Math.floor(Number(body.usOut ?? body.usIn) / 1e6),
        source: "deribit_index",
      };
    }
  }

  async refreshIv() {
    if (this.cfg.ivSource === "local_fixture") {
      if (!this.index) await this.refreshIndex().catch(() => undefined);
      if (!this.index) throw new Error("local fixture needs an index");
      this.smiles = localFixtureSmiles(this.index.value, this.now());
      this.ivFetchedAt = this.now();
      return;
    }
    const res = await fetch(`${this.cfg.deribitUrl}/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`deribit iv ${res.status}`);
    const body = (await res.json()) as any;
    const smiles = smilesFromDeribit(body.result ?? []);
    if (smiles.length === 0) throw new Error("deribit returned no usable smiles");
    this.smiles = smiles;
    this.ivFetchedAt = this.now();
  }

  markFor(expiry: number, strike: number, isCall: boolean): MarkView & { delta: number | null } {
    const now = this.now();
    const idx = this.index;
    const pinned = this.cfg.indexSource === "manual" ? this.manualMarks.get(`${expiry}:${strike}:${isCall}`) : undefined;
    if (pinned !== undefined) {
      const iv = { iv: 0.5, source: this.manualIv.source as any, expiries: [], sourceTime: this.manualIv.time, strikeExtrapolated: false };
      const status = markStatus(now, idx?.time ?? 0, idx?.value ?? null, iv);
      const band = status === "ok" && pinned > 0 && idx ? bandFor(pinned, idx.value) : null;
      return { mark: pinned, status, index: idx?.value ?? null, indexTime: idx?.time ?? 0, iv, band, delta: null };
    }
    const iv = idx ? ivFor(this.smiles, expiry, strike, now) : null;
    const status = markStatus(now, idx?.time ?? 0, idx?.value ?? null, iv);
    const raw = idx && iv ? bsPrice(idx.value, strike, iv.iv, expiry - now, isCall) : null;
    const mark = raw == null ? null : Math.round(raw * 100) / 100;
    const band = status === "ok" && mark != null && mark > 0 && idx ? bandFor(mark, idx.value) : null;
    const delta = idx && iv ? bsDelta(idx.value, strike, iv.iv, expiry - now, isCall) : null;
    return { mark, status, index: idx?.value ?? null, indexTime: idx?.time ?? 0, iv, band, delta };
  }
}
