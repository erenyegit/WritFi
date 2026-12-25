import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { BlockList, isIP } from "node:net";

import { recoverMessageAddress } from "viem";
import { WebSocketServer, type WebSocket } from "ws";

import { instrumentName, loginMessage, orderFromJson, type Address, type Hex, type OrderJson } from "../shared/orders.ts";
import { safeError } from "./chain.ts";
import { localReportAllowed, readTraderFunnel } from "./trader-funnel.ts";
import { DEFAULT_IP_LIMITS, type Config } from "./config.ts";
import type { Engine } from "./engine.ts";
import type { Indexer } from "./indexer.ts";
import type { Keeper } from "./keeper.ts";
import { RateLimiter } from "./ratelimit.ts";
import { RELAY_ERR, RelayError, type Relayer } from "./relayer.ts";
import type { Submitter } from "./submitter.ts";

interface Auth {
  account: Address;
  signer: Address;
  expiresAt: number;
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const usd = (v: bigint) => {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, "0")}`;
};

/**
 * JSON-RPC over HTTP (POST /) and WebSocket (/ws). Method names follow Derive v3
 * where the meaning is the same; this is Derive-shaped, not Derive-compatible.
 */
export class Api {
  server: Server;
  private wss: WebSocketServer;
  private tokens = new Map<string, Auth>();
  private subs = new Map<WebSocket, { channels: Set<string>; auth?: Auth; ip: string; alive: boolean }>();
  private publishIds = new Map<string, number>();
  private tickerTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;

  private cfg: Config;
  private engine: Engine;
  private submitter: Submitter;
  private indexer: Indexer;
  private keeper: Keeper | null;
  private relayer: Relayer | null;
  private trusted: BlockList;
  private socketsPerIp: number;
  /** Per client IP: a new account costs nothing to make, so an account's own limit does not hold one client. */
  private orderRate: RateLimiter;
  private loginRate: RateLimiter;
  private relayRate: RateLimiter;
  private revokeRate: RateLimiter;

  constructor(cfg: Config, engine: Engine, submitter: Submitter, indexer: Indexer, keeper: Keeper | null = null, relayer: Relayer | null = null) {
    this.cfg = cfg;
    this.engine = engine;
    this.submitter = submitter;
    this.indexer = indexer;
    this.keeper = keeper;
    this.relayer = relayer;
    this.trusted = trustedProxyList(cfg.trustedProxies ?? []);
    const lim = cfg.ipLimits ?? DEFAULT_IP_LIMITS;
    this.socketsPerIp = lim.sockets;
    this.orderRate = new RateLimiter(lim.ordersPerSecond, 1_000);
    this.loginRate = new RateLimiter(lim.loginsPerMinute, 60_000);
    this.relayRate = new RateLimiter(lim.relayPerMinute, 60_000);
    // Its own count, so that nothing else a client does can use up its emergency revokes.
    this.revokeRate = new RateLimiter(lim.relayPerMinute, 60_000);
    this.server = createServer((req, res) =>
      void this.http(req, res).catch((err) => {
        console.error("[api] http:", (err as Error).message);
        res.destroy();
      }),
    );
    this.wss = new WebSocketServer({ server: this.server, path: "/ws", maxPayload: MAX_BODY });
    this.wss.on("error", (err) => console.error("[api] ws server:", err.message));
    this.wss.on("connection", (ws, req) => this.ws(ws, isLoopback(req.socket.remoteAddress), clientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress, this.trusted)));
    engine.on((topic, data) => this.onEvent(topic, data as any));
  }

  listen(port: number, host = this.cfg.host): Promise<void> {
    this.tickerTimer = setInterval(() => this.publishTickers(), 1_000);
    this.pingTimer = setInterval(() => this.pingSockets(), PING_MS);
    return new Promise((res, rej) => {
      this.server.once("error", rej);
      this.server.listen(port, host, () => res());
    });
  }

  async close() {
    if (this.tickerTimer) clearInterval(this.tickerTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const ws of this.subs.keys()) ws.terminate();
    await new Promise<void>((res) => this.wss.close(() => res()));
    await new Promise<void>((res) => this.server.close(() => res()));
  }

  /** End the sockets whose peer is gone (no answer since the last ping): they would hold their account and channels for good. */
  pingSockets() {
    for (const [ws, st] of this.subs) {
      if (!st.alive) ws.terminate();
      else {
        st.alive = false;
        ws.ping();
      }
    }
  }

  /** Forget logins that ran out and accounts nobody uses. */
  dropIdle() {
    const now = Date.now();
    for (const [t, a] of this.tokens) if (a.expiresAt < now) this.tokens.delete(t);
    const connected = new Set<string>();
    for (const st of this.subs.values()) if (st.auth) connected.add(st.auth.account.toLowerCase());
    this.engine.evictIdle((a) => connected.has(a));
  }

  // ------------------------------------------------------------------ transport

  private async http(req: IncomingMessage, res: ServerResponse) {
    // Operator-only export: actual loopback socket, no browser Origin, custom
    // header. Handled before CORS; public proxies and browser preflights fail.
    if (req.url?.split("?")[0] === "/ops/trader-funnel") {
      res.setHeader("Cache-Control", "no-store");
      if (!localReportAllowed(req.method, req.socket.remoteAddress, req.headers)) return void res.writeHead(403).end();
      const report = await readTraderFunnel(this.engine.db);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ...report, team_maker: this.cfg.teamMaker }));
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, authorization");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(this.status()));
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    try {
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY) {
          res.writeHead(413).end();
          req.destroy();
          return;
        }
      }
    } catch {
      return void res.destroy(); // the client went away mid-request
    }
    let msg: any;
    try {
      msg = JSON.parse(body);
    } catch {
      return this.send(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const bearer = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const auth = bearer ? this.tokens.get(bearer) : undefined;
    this.send(res, await this.handle(msg, auth, isLoopback(req.socket.remoteAddress), clientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress, this.trusted)));
  }

  private send(res: ServerResponse, payload: unknown) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }

  private ws(ws: WebSocket, peerLocal: boolean, ip: string | null) {
    // loginGen: the last login sent on this socket is the one that counts, also
    // when an earlier one (another account, before a wallet switch) finishes later.
    const state = { channels: new Set<string>(), auth: undefined as Auth | undefined, loginGen: 0, ip: ip ?? NO_IP, alive: true };
    if (this.socketsPerIp > 0 && [...this.subs.values()].filter((s) => s.ip === state.ip).length >= this.socketsPerIp) {
      ws.on("error", () => ws.terminate());
      return ws.close(1013, "too many connections from this IP address");
    }
    this.subs.set(ws, state);
    ws.on("pong", () => (state.alive = true));
    ws.on("close", () => this.subs.delete(ws));
    // A broken frame or a reset socket ends this connection, never the process.
    ws.on("error", () => ws.terminate());
    ws.on("message", async (raw) => {
      try {
        let msg: any;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        const channelsOf = (): string[] =>
          Array.isArray(msg.params?.channels) ? msg.params.channels.filter((c: unknown): c is string => typeof c === "string") : [];
        if (msg.method === "public/subscribe" || msg.method === "private/subscribe") {
          const ok: string[] = [];
          for (const c of channelsOf()) {
            const lc = c.toLowerCase();
            const isPrivate = lc.startsWith("0x");
            // Account channels: only the logged-in account's own, and only while its login holds.
            if (isPrivate && (!/^0x[0-9a-f]{40}\./.test(lc) || !this.authValid(state.auth) || !lc.startsWith(state.auth.account.toLowerCase() + "."))) continue;
            // Past the limit a channel is left out of the answer, like any other that was not accepted.
            if (state.channels.size >= MAX_CHANNELS && !state.channels.has(isPrivate ? lc : c)) continue;
            state.channels.add(isPrivate ? lc : c);
            ok.push(c);
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: ok }));
          for (const c of ok) this.pushInitial(ws, c);
          return;
        }
        if (msg.method === "public/unsubscribe") {
          const chans = channelsOf();
          for (const c of chans) {
            state.channels.delete(c);
            state.channels.delete(c.toLowerCase());
          }
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: chans }));
          return;
        }
        const gen = msg.method === "private/login" ? ++state.loginGen : 0;
        const out = await this.handle(msg, state.auth, peerLocal, ip);
        // A refused login also ends the earlier one: the socket is not left on the previous account.
        if (msg.method === "private/login" && gen === state.loginGen) {
          const token = (out as any).result?.token;
          state.auth = token ? this.tokens.get(token) : undefined;
        }
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      } catch (err) {
        console.error("[api] ws message:", (err as Error).message);
      }
    });
  }

  private async handle(msg: any, auth: Auth | undefined, peerLocal: boolean, ip: string | null = null) {
    const id = msg?.id ?? null;
    const method = String(msg?.method ?? "");
    try {
      // Test hooks answer only on a local chain and only to this machine, even
      // when the matcher listens on every interface.
      if (method.startsWith("dev/") && method !== "dev/status" && !(this.cfg.local && peerLocal)) throw new RpcError(-32601, "local only");
      const result = await this.dispatch(method, msg?.params ?? {}, auth, ip);
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (err instanceof RpcError || err instanceof RelayError) return { jsonrpc: "2.0", id, error: { code: err.code, message: err.message, data: err.data } };
      // A relay call's error can carry its request (a database error's .params
      // holds the signed payload): only the one safe line, never the object.
      if (method.startsWith("public/relay_")) console.error(`[api] ${method}:`, safeError(err));
      else console.error("[api]", err);
      const viem = typeof (err as any)?.shortMessage === "string" || typeof (err as any)?.version === "string";
      return { jsonrpc: "2.0", id, error: { code: -32603, message: viem ? "chain RPC unavailable; try again" : (err as Error).message } };
    }
  }

  // ------------------------------------------------------------------- methods

  /**
   * A login holds while it has not run out and, for a session-key login, while
   * that key is neither revoked (on chain or off chain) nor expired.
   */
  private authValid(auth: Auth | undefined): auth is Auth {
    if (!auth || auth.expiresAt < Date.now()) return false;
    if (auth.signer.toLowerCase() === auth.account.toLowerCase()) return true;
    const k = `${auth.account}:${auth.signer}`.toLowerCase();
    if (this.engine.revokedKeys.has(k)) return false;
    const st = this.engine.sessions.get(k);
    return !st || (!st.revoked && st.expiry * 1000 > Date.now());
  }

  private need(auth?: Auth): Auth {
    if (!this.authValid(auth)) throw new RpcError(-32001, "login required");
    return auth;
  }

  private seriesByName(name: string) {
    for (const s of this.engine.series.values()) {
      if (instrumentName(s.expiry, s.strike, s.isCall) === name && !this.engine.hidden.has(s.id)) return s;
    }
    throw new RpcError(-32602, `unknown instrument ${name}`);
  }

  private relay(): Relayer {
    if (!this.relayer) throw new RelayError(-32010, "relay disabled: sponsored transactions are off on this matcher");
    return this.relayer;
  }

  private async dispatch(method: string, p: any, auth?: Auth, ip: string | null = null): Promise<unknown> {
    const e = this.engine;
    switch (method) {
      // Sponsored (zero-ETH) join and emergency revoke; see relayer.ts. Their daily
      // limits count recorded requests only; these bound the chain reads of the rest.
      case "public/relay_info":
        if (p?.account != null) this.limitRelay(this.relayRate, ip);
        return this.relayer ? this.relayer.info(p, ip) : RELAY_OFF;
      case "public/relay_session_grant":
        this.limitRelay(this.relayRate, ip);
        return this.relay().grant(p, ip);
      case "public/relay_revoke":
        this.limitRelay(this.revokeRate, ip, { offchain_applied: false });
        return this.relay().revoke(p, ip);
      case "public/relay_status":
        return this.relay().requestStatus(p);
      case "dev/hold_relayer": {
        if (!this.cfg.local) throw new RpcError(-32601, "local only");
        return this.relay().setHold(p ?? {});
      }
      case "public/get_time":
        return Date.now();
      case "public/get_all_instruments":
        return this.instruments();
      case "public/get_ticker":
        return this.ticker(this.seriesByName(p.instrument_name).id);
      case "public/get_order_book": {
        const s = this.seriesByName(p.instrument_name);
        return { instrument_name: p.instrument_name, ...e.book(s.id), publish_id: this.publishIds.get(`orderbook.${p.instrument_name}`) ?? 0 };
      }
      case "public/get_trade_history": {
        const s = this.seriesByName(p.instrument_name);
        return e.fillsIn(s.id)
          .filter((f) => f.status === "confirmed")
          .sort((a, b) => b.seq - a.seq)
          .slice(0, 50)
          .map((f) => {
            const v = e.fillView(f);
            return { ...v, legs: v.legs.filter((l) => l.lots > 0) };
          })
          .filter((v) => v.legs.length > 0);
      }
      case "private/login":
        return this.login(p, ip);
      case "private/order": {
        const a = this.need(auth);
        const order = orderFromJson(p.order as OrderJson);
        if (order.account.toLowerCase() !== a.account.toLowerCase()) throw new RpcError(-32003, "order account does not match login");
        const tag = p.client_order_id;
        if (tag != null && typeof tag !== "number" && (typeof tag !== "string" || tag.length > MAX_CLIENT_ORDER_ID))
          throw new RpcError(-32602, `client_order_id must be a string of at most ${MAX_CLIENT_ORDER_ID} characters`);
        const r = this.orderRate.take(ip ?? NO_IP) ? await e.submit(order, p.signature as Hex, tag) : e.refuse(order, p.signature as Hex, "rate_limited");
        // A refused order that was not recorded is shown as it was sent.
        const rec = e.orders.get(r.order_id) ?? r.rec;
        // An order's fills are all newer than the order, so an account's long history is not walked.
        const mine = e.fillsOf(a.account);
        let from = mine.length;
        while (from > 0 && !r.rec && rec && mine[from - 1].seq > rec.seq) from--;
        const fills = mine.slice(from).filter((f) => f.takerId === r.order_id).map((f) => e.fillView(f));
        return { order: rec ? e.orderView(rec) : null, status: r.status, reason: r.reason ?? null, fills };
      }
      case "private/cancel": {
        const a = this.need(auth);
        return e.cancel(a.account, BigInt(p.nonce));
      }
      case "private/cancel_all": {
        const a = this.need(auth);
        const sid = p.instrument_name ? this.seriesByName(p.instrument_name).id : undefined;
        return e.cancelAll(a.account, sid);
      }
      case "private/get_open_orders": {
        const a = this.need(auth);
        return e
          .openOrdersOf(a.account)
          .sort((x, y) => y.seq - x.seq)
          .map((r) => e.orderView(r));
      }
      case "private/get_orders": {
        const a = this.need(auth);
        return [...e.ordersOf(a.account)]
          .sort((x, y) => y.seq - x.seq)
          .slice(0, Number(p.limit ?? 100))
          .map((r) => e.orderView(r));
      }
      case "private/get_exit_quote": {
        // What a reduce-only exit could trade against right now: only counter
        // orders that pass their own rules (session band and mark, epoch, expiry).
        const a = this.need(auth);
        const sr = this.seriesByName(p.instrument_name);
        const exitIsBuy = p.direction === "buy";
        const q = await e.executableLevels(sr.id, exitIsBuy, a.account);
        // How much a reduce-only exit can close now: the position minus lots already
        // tied to the user's own resting orders or pending fills on the same side.
        await e.accountState(a.account);
        const probe = { account: a.account, signer: a.account, seriesId: BigInt(sr.id), isBuy: exitIsBuy, lots: 100n, limitPrice: 1n, tif: 2, reduceOnly: true, nonce: 0n, epoch: 0n, expiry: 0n };
        const closable = Number(e.reserveOf(a.account, probe as any).closable);
        return { instrument_name: p.instrument_name, direction: exitIsBuy ? "buy" : "sell", ...q, closable_lots: closable };
      }
      case "private/get_trades": {
        const a = this.need(auth);
        return this.tradesOf(a.account);
      }
      case "private/get_positions": {
        const a = this.need(auth);
        return this.positions(a.account);
      }
      case "private/get_balance": {
        const a = this.need(auth);
        return this.balance(a.account);
      }
      case "dev/fund_eth": {
        if (!this.cfg.local) throw new RpcError(-32601, "local only");
        await e.chain.client.request({ method: "anvil_setBalance", params: [p.address, "0xDE0B6B3A7640000"] } as any);
        return { ok: true };
      }
      case "dev/status":
        return this.status();
      case "dev/set_feed": {
        // Local + manual feeds only: tests pin the index, IV source/time and marks.
        if (!this.cfg.local || this.cfg.indexSource !== "manual") throw new RpcError(-32601, "manual local feeds only");
        const f = e.feeds;
        if (p.index != null) f.setManualIndex(Number(p.index), Number(p.index_time ?? e.now()));
        if (p.iv_source != null || p.iv_time != null)
          f.manualIv = { source: String(p.iv_source ?? f.manualIv.source), time: Number(p.iv_time ?? e.now()) };
        for (const m of p.marks ?? []) {
          const s = this.seriesByName(m.instrument_name);
          f.setManualMark(s.expiry, s.strike, s.isCall, m.mark);
        }
        return { ok: true };
      }
      case "dev/hold_keeper": {
        if (!this.cfg.local || !this.keeper) throw new RpcError(-32601, "local keeper only");
        if (p.settle !== undefined) this.keeper.holdSettle = Boolean(p.settle);
        if (Array.isArray(p.fail_kinds)) this.keeper.failKinds = new Set(p.fail_kinds.map(String));
        return this.keeper.status();
      }
      case "dev/proofs": {
        if (!this.cfg.local) throw new RpcError(-32601, "local only");
        const r = await e.db.pg.query("select series_id, kind, anchor, feed_id, publish_time, update_hash, requested_at, submitted_at, tx_hash from proofs order by id");
        return r.rows;
      }
      case "dev/hold_submitter": {
        if (!this.cfg.local) throw new RpcError(-32601, "local only");
        this.submitter.hold = Boolean(p.hold);
        if (!this.submitter.hold) this.submitter.kick();
        return { hold: this.submitter.hold, queue: e.queue.length };
      }
      case "dev/log": {
        // Local only: the time-ordered service log, for evidence of off-chain events.
        if (!this.cfg.local) throw new RpcError(-32601, "local only");
        const rows = await e.db.readLog();
        const acct = p.account ? String(p.account).toLowerCase() : null;
        return rows
          .filter((r) => !acct || JSON.stringify(r.data).toLowerCase().includes(acct))
          .slice(-Number(p.limit ?? 200))
          .map((r) => ({ seq: r.seq, at: r.at.toISOString(), kind: r.kind, data: r.data }));
      }
      default:
        throw new RpcError(-32601, `unknown method ${method}`);
    }
  }

  private limitRelay(rate: RateLimiter, ip: string | null, data?: unknown) {
    if (!rate.take(ip ?? NO_IP)) throw new RelayError(RELAY_ERR.busy, "too many requests from this IP address: try again in a minute", data);
  }

  private async login(p: { account: Address; signer: Address; timestamp: number; signature: Hex }, ip: string | null = null) {
    // Anyone can sign a login with a key made for it, and each one reads the chain.
    if (!this.loginRate.take(ip ?? NO_IP)) throw new RpcError(-32005, "too many logins from this IP address: try again in a minute");
    const ts = Number(p?.timestamp);
    if (!Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) throw new RpcError(-32002, "stale login timestamp");
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(p.account)) || !/^0x[0-9a-fA-F]{40}$/.test(String(p.signer))) throw new RpcError(-32602, "bad address");
    // A signature that is not one makes the recovery throw: that is the client's error, not the matcher's.
    const rec = await recoverMessageAddress({ message: loginMessage(p.account, p.signer, ts), signature: p.signature }).catch(() => "");
    if (rec.toLowerCase() !== p.signer.toLowerCase()) throw new RpcError(-32002, "bad login signature");
    let expiresAt = Date.now() + this.cfg.loginTtlMs;
    if (p.signer.toLowerCase() !== p.account.toLowerCase()) {
      const s = await this.engine.sessionOf(p.account, p.signer, true);
      const revokedOff = this.engine.revokedKeys.has(`${p.account}:${p.signer}`.toLowerCase());
      if (s.revoked || revokedOff || s.expiry * 1000 <= Date.now()) throw new RpcError(-32002, "session key not authorized");
      expiresAt = Math.min(expiresAt, s.expiry * 1000);
    }
    await this.engine.refreshAccount(p.account);
    await this.engine.db.recordTraderLogin(p.account);
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { account: p.account, signer: p.signer, expiresAt });
    return { token, account: p.account, expires_at: expiresAt };
  }

  // --------------------------------------------------------------------- views

  instruments() {
    return [...this.engine.series.values()]
      .filter((s) => !this.engine.hidden.has(s.id))
      .map((s) => ({
        instrument_name: instrumentName(s.expiry, s.strike, s.isCall),
        series_id: s.id,
        option_type: s.isCall ? "call" : "put",
        strike: s.strike,
        expiry: s.expiry,
        cutoff: s.expiry - 60,
        kind: new Date(s.expiry * 1000).getUTCHours() === 8 && s.expiry % 3600 === 0 ? "weekly" : "short_demo",
        tick_size: 1,
        minimum_amount: "0.01",
        collateral_per_lot: usd(s.collateralPerLot),
        state: ["open", "finalized", "cancelled"][s.state] ?? "unknown",
        settlement_price: s.state === 1 ? Number(s.price1e8) / 1e8 : null,
        fallback_recorded: s.hasFallback,
        payoff_per_lot: s.state === 1 ? usd(s.payoffPerLot) : null,
        test_deficit: s.state === 1 ? { deficit: usd(s.deficit), vault_draw: usd(s.vaultDraw), minted: usd(s.minted) } : null,
        settlement: "Single-tick test series: first Pyth BTC/USD tick in [T, T+60s]; fallback T+5min; cancel after T+7d",
        label: "Single-tick test series",
      }))
      .sort((a, b) => a.expiry - b.expiry || a.strike - b.strike || a.option_type.localeCompare(b.option_type));
  }

  ticker(seriesId: number) {
    const s = this.engine.series.get(seriesId)!;
    const name = instrumentName(s.expiry, s.strike, s.isCall);
    const mv = this.engine.feeds.markFor(s.expiry, s.strike, s.isCall);
    const book = this.engine.book(seriesId);
    return {
      instrument_name: name,
      timestamp: Date.now(),
      mark_price: mv.mark,
      mark_status: mv.status,
      index_price: mv.index,
      index_time: mv.indexTime,
      index_source: this.engine.feeds.index?.source ?? null,
      iv: mv.iv ? Math.round(mv.iv.iv * 10_000) / 10_000 : null,
      iv_source: mv.iv?.source ?? null,
      iv_expiries: mv.iv?.expiries ?? [],
      iv_source_time: mv.iv?.sourceTime ?? 0,
      strike_extrapolated: mv.iv?.strikeExtrapolated ?? false,
      delta: mv.delta == null ? null : Math.round(mv.delta * 1000) / 1000,
      band: mv.band,
      best_bid_price: book.bids[0]?.price ?? null,
      best_bid_amount: book.bids[0]?.lots ?? 0,
      best_ask_price: book.asks[0]?.price ?? null,
      best_ask_amount: book.asks[0]?.lots ?? 0,
    };
  }

  async balance(account: Address) {
    const a = await this.engine.accountState(account);
    const f = this.engine.freeOf(account);
    let pendingCredit = 0n;
    let pendingRelease = 0n;
    for (const s of this.engine.series.values()) {
      if (s.state === 0) continue;
      const pos = a.positions.get(s.id) ?? 0n;
      if (pos === 0n || a.settled.get(s.id)) continue;
      const payoff = s.state === 1 ? s.payoffPerLot : 0n;
      if (pos > 0n) pendingCredit += pos * payoff;
      else {
        const pays = payoff < s.collateralPerLot ? payoff : s.collateralPerLot;
        pendingRelease += -pos * (s.collateralPerLot - pays);
      }
    }
    return {
      currency: "tUSDC",
      balance: usd(f.balance),
      locked: usd(f.locked),
      reserve: usd(f.reserve),
      free: usd(f.free),
      pending_credit: usd(pendingCredit),
      pending_release: usd(pendingRelease),
      // False while the holder backfill runs or the indexer is behind: the pending
      // amounts may still miss a series this account traded (not a confirmed 0).
      pending_complete: this.indexer.holdersComplete,
    };
  }

  tradesOf(account: Address) {
    const acct = account.toLowerCase();
    const out: any[] = [];
    for (const f of [...this.engine.fillsOf(acct)].sort((a, b) => b.seq - a.seq)) {
      const t = this.engine.orders.get(f.takerId);
      if (!t) continue;
      for (const l of f.legs) {
        const m = this.engine.orders.get(l.makerId);
        if (!m) continue;
        const mine = t.order.account.toLowerCase() === acct ? t : m.order.account.toLowerCase() === acct ? m : null;
        if (!mine) continue;
        const other = mine === t ? m : t;
        // Confirmed legs report what the chain filled; a leg clipped to zero never traded.
        const lots = f.status === "confirmed" ? Number(l.filled ?? l.lots) : Number(l.lots);
        if (f.status === "confirmed" && lots === 0) continue;
        out.push({
          fill_id: f.id,
          status: f.status,
          tx_hash: f.txHash ?? null,
          instrument_name: t.instrument,
          direction: mine.order.isBuy ? "buy" : "sell",
          liquidity: mine === t ? "taker" : "maker",
          counterparty_team_maker: this.engine.isTeam(other.order.account),
          lots,
          price: Number(l.price),
          order_id: mine.id,
          timestamp: f.at,
        });
      }
    }
    return out;
  }

  async positions(account: Address) {
    const a = await this.engine.accountState(account);
    const trades = this.tradesOf(account).filter((t) => t.status === "confirmed").reverse();
    const out: any[] = [];
    for (const s of this.engine.series.values()) {
      const pos = a.positions.get(s.id) ?? 0n;
      const name = instrumentName(s.expiry, s.strike, s.isCall);
      const mine = trades.filter((t) => t.instrument_name === name);
      if (pos === 0n && mine.length === 0) continue;
      // Average entry of the open position and realized P&L, FIFO on lots.
      const lots: { side: 1 | -1; price: number }[] = [];
      let realized = 0;
      for (const t of mine) {
        const side = t.direction === "buy" ? 1 : -1;
        for (let i = 0; i < t.lots; i++) {
          if (lots.length && lots[0].side !== side) {
            const open = lots.shift()!;
            realized += (t.price - open.price) * open.side * 0.01;
          } else lots.push({ side: side as 1 | -1, price: t.price });
        }
      }
      const avg = lots.length ? lots.reduce((x, l) => x + l.price, 0) / lots.length : null;
      const mv = this.engine.feeds.markFor(s.expiry, s.strike, s.isCall);
      const unreal = avg != null && mv.mark != null ? (mv.mark - avg) * Number(pos) * 0.01 : null;
      out.push({
        instrument_name: name,
        series_id: s.id,
        amount_lots: Number(pos),
        direction: pos > 0n ? "long" : pos < 0n ? "short" : "flat",
        average_price: avg == null ? null : Math.round(avg * 100) / 100,
        mark_price: mv.mark,
        mark_status: mv.status,
        unrealized_pnl: unreal == null ? null : Math.round(unreal * 100) / 100,
        realized_pnl: Math.round(realized * 100) / 100,
        series_state: ["open", "finalized", "cancelled"][s.state],
        settled: a.settled.get(s.id) ?? false,
        collateral_locked: pos < 0n && !(a.settled.get(s.id) ?? false) ? usd(-pos * s.collateralPerLot) : "0.000000",
      });
    }
    return out;
  }

  /**
   * What does not work now: "feeds" (no index for a minute, or an IV older than
   * marks accept), "indexer" (no successful read for 2 minutes), "keeper" (nothing
   * done for 5 minutes, or a series still open 15 minutes past its expiry). A
   * pause, a retry or a catch-up is not down.
   */
  private down(): string[] {
    const { feeds } = this.engine;
    const now = feeds.now();
    const out: string[] = [];
    const indexDown = this.cfg.indexSource !== "manual" && (!feeds.index || now - feeds.index.time > 60);
    const ivDown = this.cfg.ivSource !== "manual" && now - feeds.ivFetchedAt > 300;
    if (indexDown || ivDown) out.push("feeds");
    if (Date.now() - this.indexer.lastReadAt > 120_000) out.push("indexer");
    const k = this.keeper?.status();
    if (k && (k.last_progress_age_s > 300 || Object.values(k.unfinalized).some((s) => s > 900))) out.push("keeper");
    return out;
  }

  status() {
    const down = this.down();
    const oldest = this.engine.oldestPendingFill();
    const since = this.submitter.inFlightSince;
    return {
      ok: down.length === 0,
      down,
      local: this.cfg.local,
      clearing: this.cfg.clearing,
      token: this.cfg.token,
      filler: this.engine.chain.filler.address,
      index_source: this.engine.feeds.index?.source ?? this.cfg.indexSource,
      index: this.engine.feeds.index,
      iv_fetched_at: this.engine.feeds.ivFetchedAt,
      feed_error: this.engine.feeds.lastError,
      queue: this.engine.queue.length,
      in_flight: this.submitter.inFlight,
      // Seconds since the submitter took up the fill it is on, and since the oldest
      // fill without a verdict was matched (one transaction at a time: all wait for it).
      in_flight_age_s: this.submitter.inFlight && since !== null ? Math.floor((Date.now() - since) / 1000) : null,
      oldest_fill_age_s: oldest ? Math.floor((Date.now() - oldest.at) / 1000) : null,
      recovering: this.submitter.recovering,
      keeper: this.keeper?.status() ?? null,
      relayer: this.relayer?.status() ?? { enabled: false },
      stuck: Object.fromEntries(this.submitter.stuck),
      indexer_cursor: this.indexer.cursor.toString(),
      indexer_head: this.indexer.head.toString(),
      indexer_backoff_ms: this.indexer.backoffMs,
      holders_complete: this.indexer.holdersComplete,
      holders_backfill: this.indexer.backfill
        ? { cursor: this.indexer.backfill.cursor.toString(), target: this.indexer.backfill.target.toString() }
        : "done",
      orders: this.engine.orders.size,
      fills: this.engine.fills.size,
    };
  }

  // ------------------------------------------------------------------- channels

  private publish(channel: string, data: unknown) {
    const msg = JSON.stringify({ jsonrpc: "2.0", method: "subscription", params: { channel, data } }, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    const isPrivate = channel.toLowerCase().startsWith("0x");
    for (const [ws, st] of this.subs) {
      if (!st.channels.has(isPrivate ? channel.toLowerCase() : channel)) continue;
      // A socket whose login ran out or whose session key was revoked stops getting account data,
      // and so does one that logged in as another account since it subscribed (a wallet switch).
      if (isPrivate && (!this.authValid(st.auth) || !channel.toLowerCase().startsWith(st.auth!.account.toLowerCase() + "."))) continue;
      if (ws.readyState !== ws.OPEN) continue;
      // It does not read what it is sent. Its unsent data sits in this process's
      // memory; every message is a full snapshot, so it can reconnect and go on.
      if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
      else ws.send(msg);
    }
  }

  private bookSnapshot(seriesId: number) {
    const s = this.engine.series.get(seriesId);
    if (!s) return null;
    const name = instrumentName(s.expiry, s.strike, s.isCall);
    const ch = `orderbook.${name}`;
    const pid = (this.publishIds.get(ch) ?? 0) + 1;
    this.publishIds.set(ch, pid);
    return { ch, data: { instrument_name: name, publish_id: pid, timestamp: Date.now(), ...this.engine.book(seriesId) } };
  }

  private pushInitial(ws: WebSocket, channel: string) {
    if (channel.startsWith("orderbook.")) {
      const s = this.seriesByNameSafe(channel.slice("orderbook.".length));
      if (s == null) return;
      const name = channel.slice("orderbook.".length);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "subscription",
          params: { channel, data: { instrument_name: name, publish_id: this.publishIds.get(channel) ?? 0, timestamp: Date.now(), ...this.engine.book(s) } },
        }),
      );
    }
  }

  private seriesByNameSafe(name: string): number | null {
    for (const s of this.engine.series.values()) if (instrumentName(s.expiry, s.strike, s.isCall) === name) return s.id;
    return null;
  }

  private onEvent(topic: string, d: any) {
    if (topic === "book") {
      const snap = this.bookSnapshot(d.seriesId);
      if (snap) this.publish(snap.ch, snap.data);
    } else if (topic === "orders") {
      const r = this.engine.orders.get(d.id);
      if (r) this.publish(`${d.account}.orders`, this.engine.orderView(r));
    } else if (topic === "balances") {
      void this.balance(d.account).then((b) => this.publish(`${d.account}.balances`, b)).catch(() => undefined);
    } else if (topic === "trade") {
      const f = this.engine.fills.get(d.fillId);
      if (!f) return;
      const v = this.engine.fillView(f);
      this.publish(`trades.${v.instrument_name}`, v);
      const accts = new Set<string>([String(v.taker).toLowerCase(), ...v.legs.map((l) => String(l.maker).toLowerCase())]);
      for (const a of accts) this.publish(`${a}.trades`, v);
    } else if (topic === "instruments") {
      this.publish("instruments", this.instruments());
    }
  }

  private publishTickers() {
    const wanted = new Set<string>();
    for (const st of this.subs.values()) for (const c of st.channels) if (c.startsWith("ticker.")) wanted.add(c.slice(7));
    for (const name of wanted) {
      const id = this.seriesByNameSafe(name);
      if (id != null) this.publish(`ticker.${name}`, this.ticker(id));
    }
  }
}

/** relay_info when no relayer was constructed (the server always builds one; this is a fallback). */
const RELAY_OFF = {
  enabled: false,
  join_sender: null,
  revoke_sender: null,
  faucet_amount: "25000.000000",
  max_session_ttl_s: 604_800,
  max_deadline_s: 3_600,
  budget: { join_ok: false, revoke_ok: false },
};

/** RELAY_TRUSTED_PROXIES (config, as address/bits) as a lookup. */
export function trustedProxyList(cidrs: string[]): BlockList {
  const list = new BlockList();
  for (const c of cidrs) {
    const [ip, bits] = c.split("/");
    list.addSubnet(ip, Number(bits), isIP(ip) === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

/**
 * The client for per-IP limits, as a bucket: an IPv4 address, or the /64 of an
 * IPv6 one (what one subscriber usually holds). X-Forwarded-For is believed
 * only when the socket peer is a trusted proxy, and then only its rightmost
 * hop: the one that proxy appended. Anything left of it is what the client
 * sent. Only a salted hash of the bucket is stored.
 */
export function clientIp(xff: string | string[] | undefined, peer: string | undefined, trusted: BlockList): string | null {
  let ip = plainIp(peer);
  if (ip && xff !== undefined && trusted.check(ip.addr, ip.family)) {
    const hops = (Array.isArray(xff) ? xff.join(",") : xff).split(",");
    ip = plainIp(hops[hops.length - 1]) ?? ip;
  }
  if (!ip) return null;
  return ip.family === "ipv6" ? prefix64(ip.addr) : ip.addr;
}

/** An address without port, brackets, zone or IPv4-mapped prefix; null when it is not one. */
function plainIp(raw: string | undefined): { addr: string; family: "ipv4" | "ipv6" } | null {
  let a = (raw ?? "").trim();
  const bracketed = a.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) a = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  a = a.split("%")[0];
  if (/^::ffff:[\d.]+$/i.test(a)) a = a.slice(7);
  const v = isIP(a);
  return v === 4 ? { addr: a, family: "ipv4" } : v === 6 ? { addr: a.toLowerCase(), family: "ipv6" } : null;
}

/** The /64 an IPv6 address is in, e.g. 2001:db8:1:2::/64. */
function prefix64(addr: string): string {
  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  // An embedded IPv4 tail counts as two groups; it sits in the low half, which is dropped.
  const size = (g: string[]) => g.reduce((n, x) => n + (x.includes(".") ? 2 : 1), 0);
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - size(h) - size(t)).fill("0"), ...t];
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

/** 127.0.0.0/8 and ::1, also as IPv4-mapped IPv6. */
function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || a.startsWith("127.");
}

/** The bucket of a request whose peer address is not known. */
const NO_IP = "unknown";
/** Channels one socket may hold (the terminal uses under ten). */
const MAX_CHANNELS = 500;
const MAX_CLIENT_ORDER_ID = 128;
/** Unsent bytes after which a socket is ended. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const PING_MS = 30_000;

/** Largest accepted HTTP body or WebSocket frame (an order is well under 2 KB). */
const MAX_BODY = 64 * 1024;
