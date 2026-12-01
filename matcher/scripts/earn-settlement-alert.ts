/**
 * Earn late-settlement alert. Read-only on chain: it never signs or sends a
 * transaction, and needs no key.
 *
 *   node matcher/scripts/earn-settlement-alert.ts [--once] [--dry-run] [--send-test]
 *
 * Each run is one check (--once is the default), for a scheduled task every
 * minute. It counts the Earn positions (WritOptions v2, the desk's core) that
 * are still Open at least ALERT_AFTER_MIN minutes after their expiry, grouped
 * by expiry, and tells the team through a webhook:
 *   - when an expiry first has positions waiting that long;
 *   - again when its count changes, or about every ALERT_REPEAT_MIN while it
 *     stays the same;
 *   - once more ("resolved") when none of its positions is left Open;
 *   - when the chain cannot be read for ALERT_AFTER_MIN minutes in a row (then
 *     nothing is being watched), and once when it can be read again.
 *
 * The count comes from the chain alone. https://writ.fi/api/health only adds
 * the keeper's ETH and the Pyth status to a message, when it answers; it is
 * not called on runs that send nothing.
 *
 * State (ALERT_STATE_FILE) remembers what was sent, so a minute schedule does
 * not repeat itself. A failed send exits 1 and leaves the state as it was, so
 * the next run sends it again. --dry-run reads the state but never writes it,
 * and prints the message instead of sending it. --send-test sends one example
 * message, to check the webhook, and touches no state.
 *
 * Env (see docs/orderbook/DEPLOY.md, "Earn late-settlement alert"):
 *   ALERT_WEBHOOK_KIND        discord | slack | telegram (not needed for --dry-run)
 *   ALERT_WEBHOOK_URL         discord and slack: the incoming webhook URL (a secret)
 *   ALERT_TELEGRAM_BOT_TOKEN  telegram: the bot token (a secret)
 *   ALERT_TELEGRAM_CHAT_ID    telegram: the chat to post to
 *   ALERT_AFTER_MIN           default 10
 *   ALERT_REPEAT_MIN          default 15
 *   ALERT_STATE_FILE          default /data/earn-alert-state.json
 *   ALERT_RPC_URL             default RPC_URL, else the public GIWA Sepolia RPC
 *   ALERT_HEALTH_URL          default https://writ.fi/api/health; "off" to skip it
 *   EARN_CORE_ADDRESS         default the deployment's core (web/lib/deployments.ts)
 *
 * No webhook URL, token or chat id is ever printed: every line of output goes
 * through the same redaction, and a URL is printed as its origin only.
 */
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, http, isAddress, parseAbi, type Address } from "viem";

import { isRetryableRead } from "../src/chain.ts";

// ------------------------------------------------------------------ constants

/** WritOptions v2 on GIWA Sepolia (web/lib/deployments.ts, giwaSepoliaDeployment.core). */
export const EARN_CORE: Address = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
export const PUBLIC_RPC = "https://sepolia-rpc.giwa.io";
export const HEALTH_URL = "https://writ.fi/api/health";
export const TELEGRAM_API = "https://api.telegram.org";
export const DEFAULT_STATE_FILE = "/data/earn-alert-state.json";

/** The two reads this needs, as in web/lib/abi.generated.ts (a test keeps them equal). */
export const earnAbi = parseAbi([
  "struct Position { address writer; address maker; bool isPut; uint64 strike; uint64 qty; uint64 expiry; uint128 collateral; uint128 premium; uint64 settlementPrice; bool assigned; uint8 state; }",
  "function nextPositionId() view returns (uint256)",
  "function getPositions(uint256 fromId, uint256 count) view returns (Position[] page)",
]);

/** PositionState.Open in WritOptions. Settled (2) is final: a settled position never reopens. */
export const OPEN = 1;
/** Positions per getPositions call, as the keeper pages (web/lib/desk/keeper.ts). */
export const PAGE = 200n;
/** A schedule fires about every minute; a repeat or a failure notice due within this many seconds counts as due. */
const SLACK_SEC = 30;
/** At most this many fixings get a line of their own in one message. */
const MAX_LINES = 8;

// ---------------------------------------------------------------------- types

export interface PositionRow {
  id: bigint;
  expiry: number;
  state: number;
}

export interface Group {
  expiry: number;
  count: number;
}

export interface ExpiryState {
  /** When the first alert for this expiry was sent (unix seconds). */
  firstAt: number;
  firstCount: number;
  lastCount: number;
  lastSentAt: number;
  /** The count the last message gave (older state files: lastCount). */
  sentCount?: number;
}

export interface FailureState {
  since: number;
  checks: number;
  lastError: string;
  lastSentAt: number | null;
}

export interface AlertState {
  version: 1;
  /** Lowercased core address the state belongs to. */
  core: string;
  /**
   * The lowest position id that was still Open at the last check (or
   * nextPositionId when none was). Every id below it is Settled, which is
   * final, so a check reads from here on.
   */
  scanFrom: string | null;
  /** Expiries alerted and not yet resolved, by unix seconds. */
  expiries: Record<string, ExpiryState>;
  failure: FailureState | null;
}

export type Observation =
  | { ok: true; core: string; groups: Group[]; scanFrom: bigint; block: bigint; next: bigint; from: bigint; scanned: number }
  | { ok: false; core: string; error: string };

export type AlertEvent =
  | { kind: "first"; expiry: number; count: number; age: number }
  | { kind: "changed"; expiry: number; count: number; was: number; age: number }
  | { kind: "repeat"; expiry: number; count: number; age: number }
  | { kind: "resolved"; expiry: number; firstCount: number; age: number }
  | { kind: "check_failing"; since: number; checks: number; error: string; age: number }
  | { kind: "check_restored"; since: number; checks: number; age: number };

export type Target =
  | { kind: "discord"; url: string }
  | { kind: "slack"; url: string }
  | { kind: "telegram"; token: string; chatId: string; api: string };

export interface Config {
  target: Target | null;
  afterSec: number;
  repeatSec: number;
  stateFile: string;
  rpcUrl: string;
  healthUrl: string | null;
  core: Address;
  /** Values never to print. */
  secrets: string[];
  /** Pinged after each check that read the chain; null when unset. */
  heartbeatUrl?: string | null;
}

export class ConfigError extends Error {}

// ----------------------------------------------------------------- pure logic

export const emptyState = (core: string): AlertState => ({ version: 1, core: core.toLowerCase(), scanFrom: null, expiries: {}, failure: null });

/** Open positions whose expiry is at least afterSec in the past, counted by expiry (oldest first). */
export function overdueGroups(rows: PositionRow[], now: number, afterSec: number): Group[] {
  const byExpiry = new Map<number, number>();
  for (const r of rows) {
    if (r.state === OPEN && r.expiry + afterSec <= now) byExpiry.set(r.expiry, (byExpiry.get(r.expiry) ?? 0) + 1);
  }
  return [...byExpiry.entries()].sort(([a], [b]) => a - b).map(([expiry, count]) => ({ expiry, count }));
}

/** Where the next check starts: the lowest Open id read, else `next` (nothing below it can be Open). */
export function nextScanFrom(rows: PositionRow[], next: bigint): bigint {
  let low = next;
  for (const r of rows) if (r.state === OPEN && r.id < low) low = r.id;
  return low;
}

/** The id a check starts reading at, from the saved state; 1 when the state is for another core or does not fit. */
export function scanStart(state: AlertState, core: string, next: bigint): bigint {
  if (state.core !== core.toLowerCase() || state.scanFrom == null) return 1n;
  let from: bigint;
  try {
    from = BigInt(state.scanFrom);
  } catch {
    return 1n;
  }
  return from >= 1n && from <= next ? from : 1n;
}

/**
 * What to send for one observation, and the state to keep once it is sent.
 * `next` is only written after a successful send (or when nothing is sent).
 */
export function decide(prev: AlertState, obs: Observation, now: number, cfg: { afterSec: number; repeatSec: number }): { events: AlertEvent[]; next: AlertState } {
  // A state kept for another contract says nothing about this one.
  const base = prev.core === obs.core.toLowerCase() ? prev : emptyState(obs.core);
  const events: AlertEvent[] = [];

  if (!obs.ok) {
    // Nothing is known about the positions: keep their state, count the failure.
    const f: FailureState = base.failure
      ? { ...base.failure, checks: base.failure.checks + 1, lastError: obs.error }
      : { since: now, checks: 1, lastError: obs.error, lastSentAt: null };
    const long = now - f.since >= cfg.afterSec - SLACK_SEC;
    const due = f.lastSentAt == null || now - f.lastSentAt >= cfg.repeatSec - SLACK_SEC;
    if (long && due) {
      events.push({ kind: "check_failing", since: f.since, checks: f.checks, error: obs.error, age: now - f.since });
      f.lastSentAt = now;
    }
    return { events, next: { ...base, failure: f } };
  }

  const expiries: Record<string, ExpiryState> = {};
  for (const g of obs.groups) {
    const key = String(g.expiry);
    const p = base.expiries[key];
    const age = now - g.expiry;
    const sent = p?.sentCount ?? p?.lastCount;
    // A count can only fall while the keeper works through it: say so at once only
    // when it rises or has fallen by a quarter since the last message, so a slow
    // drain does not post every minute; smaller falls go out with the repeat.
    const notable = p != null && sent != null && (g.count > sent || g.count <= sent * 0.75);
    const repeatDue = p != null && now - p.lastSentAt >= cfg.repeatSec - SLACK_SEC;
    if (!p) {
      events.push({ kind: "first", expiry: g.expiry, count: g.count, age });
      expiries[key] = { firstAt: now, firstCount: g.count, lastCount: g.count, lastSentAt: now, sentCount: g.count };
    } else if (g.count !== sent && (notable || repeatDue)) {
      events.push({ kind: "changed", expiry: g.expiry, count: g.count, was: sent!, age });
      expiries[key] = { ...p, lastCount: g.count, lastSentAt: now, sentCount: g.count };
    } else if (p.lastCount !== g.count) {
      expiries[key] = { ...p, lastCount: g.count };
    } else if (repeatDue) {
      events.push({ kind: "repeat", expiry: g.expiry, count: g.count, age });
      expiries[key] = { ...p, lastSentAt: now };
    } else {
      expiries[key] = p;
    }
  }
  // Alerted before and no longer in the list: every position of it is settled.
  for (const [key, p] of Object.entries(base.expiries)) {
    if (!(key in expiries)) events.push({ kind: "resolved", expiry: Number(key), firstCount: p.firstCount, age: now - Number(key) });
  }
  if (base.failure?.lastSentAt != null) {
    events.push({ kind: "check_restored", since: base.failure.since, checks: base.failure.checks, age: now - base.failure.since });
  }
  const order = (e: AlertEvent) => ("expiry" in e ? e.expiry : Number.MAX_SAFE_INTEGER);
  events.sort((a, b) => order(a) - order(b));
  return {
    events,
    next: { version: 1, core: obs.core.toLowerCase(), scanFrom: String(obs.scanFrom), expiries, failure: null },
  };
}

// ----------------------------------------------------------------- formatting

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-12-04 08:00 UTC" */
export function fmtExpiry(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "12 min", "1 h 05 min", "3 d 4 h" (rounded down). */
export function fmtAge(sec: number): string {
  const min = Math.max(0, Math.floor(sec / 60));
  if (min < 120) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${pad(min % 60)} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const positions = (n: number) => `${n} position${n === 1 ? "" : "s"}`;
const are = (n: number) => (n === 1 ? "is" : "are");

export function eventLine(e: AlertEvent): string {
  switch (e.kind) {
    case "first":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry.`;
    case "changed":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry (was ${e.was}).`;
    case "repeat":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry (unchanged).`;
    case "resolved":
      return `Writ Earn: resolved. Every position of the ${fmtExpiry(e.expiry)} fixing is settled, ${fmtAge(e.age)} after expiry (${e.firstCount} were unsettled at the first alert).`;
    case "check_failing":
      return `Writ Earn alert: the Earn positions on GIWA Sepolia could not be read for ${fmtAge(e.age)} (${e.checks} failed checks; last error: ${clip(e.error, 120)}). Late settlement is not being watched.`;
    case "check_restored":
      return `Writ Earn alert: the chain can be read again after ${fmtAge(e.age)}; late settlement is watched again.`;
  }
}

/** Events that need the keeper and Pyth context next to them. */
const wantsContext = (e: AlertEvent) => e.kind === "first" || e.kind === "changed" || e.kind === "repeat" || e.kind === "check_failing";

/**
 * One message for every event of a run. One event is one line, context
 * appended; several get a line each and the context on a line of its own.
 */
export function formatMessage(events: AlertEvent[], context: string | null): string {
  const shown = events.slice(0, MAX_LINES).map(eventLine);
  const rest = events.slice(MAX_LINES);
  if (rest.length) {
    const left = rest.reduce((n, e) => n + ("count" in e ? e.count : 0), 0);
    shown.push(`Writ Earn: and ${rest.length} more fixing${rest.length === 1 ? "" : "s"}${left ? ` with ${positions(left)} unsettled` : ""}.`);
  }
  const ctx = context && events.some(wantsContext) ? context : null;
  if (!ctx) return shown.join("\n");
  return shown.length === 1 ? `${shown[0]} ${ctx}` : `${shown.join("\n")}\n${ctx}`;
}

export function clip(s: string, n = 80): string {
  const one = String(s).split("\n")[0].trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Every URL in a text becomes its origin: no path, query or credentials. */
export function hideUrls(t: string): string {
  return t.replace(/\b(https?|wss?):\/\/[^\s"'<>)\]]+/g, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return "(url)";
    }
  });
}

/**
 * Reduces every URL in a text to its origin, unless `keepUrls` (for a message
 * body, whose only URL is the health page's), then removes every secret value
 * and its URL-encoded form.
 */
export function redact(text: string, secrets: string[], opts: { keepUrls?: boolean } = {}): string {
  // URLs first: a secret replaced inside a URL would cut the URL short.
  let out = opts.keepUrls ? String(text) : hideUrls(String(text));
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (!s || s.length < 4) continue;
    for (const v of new Set([s, encodeURIComponent(s)])) out = out.split(v).join("[redacted]");
  }
  return out;
}

/** The keeper and Pyth part of a message, from /api/health's JSON; null when it says nothing usable. */
export function healthContext(json: any, opts: { withOverdue?: boolean } = {}): string | null {
  const s = json?.checks?.settlement;
  const p = json?.checks?.pyth;
  if (!s && !p) return null;
  const parts: string[] = [];
  if (s) {
    if (s.keeper) {
      const eth = s.keeperEth != null && Number.isFinite(Number(s.keeperEth)) ? `${Number(s.keeperEth).toFixed(4)} ETH` : "balance unknown";
      parts.push(`Keeper ${String(s.keeper).slice(0, 6)}… ${eth}${s.lowEth ? " (low)" : ""}`);
    } else parts.push("No keeper on the desk");
    if (s.lastRun?.error) parts.push(`last keeper error: ${clip(hideUrls(String(s.lastRun.error)))}`);
    else if (Number(s.lastRun?.failed) > 0) parts.push(`last keeper run: ${s.lastRun.failed} failed`);
    if (opts.withOverdue && typeof s.overdue === "number") parts.push(`the desk sees ${s.overdue} overdue (after ${s.overdueAfterMin ?? "?"} min)`);
  }
  if (p) parts.push(p.ok === true ? "Pyth ok" : `Pyth error: ${clip(hideUrls(String(p.error ?? "unknown")))}`);
  return parts.join(" · ");
}

// -------------------------------------------------------------------- config

const number = (env: Record<string, string | undefined>, name: string, def: number, min: number, max: number) => {
  const raw = env[name];
  if (raw == null || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(`${name} must be a number from ${min} to ${max}`);
  return n;
};

const httpUrl = (name: string, raw: string) => {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError(`${name} must be an http(s) URL`);
  return raw;
};

/**
 * Every value that must never be printed: the webhook URL, its path and the
 * path parts that identify or authorize it (a webhook's id and token, Slack's
 * team and channel ids), the bot token and its secret half, and the chat id.
 * A server can echo a request path in its error, so the URL alone is not enough.
 */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  const url = env.ALERT_WEBHOOK_URL;
  if (url) {
    out.push(url);
    try {
      const u = new URL(url);
      out.push(u.pathname + u.search, u.pathname);
      for (const part of u.pathname.split("/")) if ((part.length >= 6 && /\d/.test(part)) || part.length >= 16) out.push(part);
      for (const v of u.searchParams.values()) out.push(v);
    } catch {
      /* not a URL: refused by readConfig */
    }
  }
  const token = env.ALERT_TELEGRAM_BOT_TOKEN;
  if (token) out.push(token, ...token.split(":").filter((x) => x.length >= 6));
  if (env.ALERT_TELEGRAM_CHAT_ID) out.push(env.ALERT_TELEGRAM_CHAT_ID);
  if (env.ALERT_HEARTBEAT_URL) {
    out.push(env.ALERT_HEARTBEAT_URL);
    try {
      out.push(new URL(env.ALERT_HEARTBEAT_URL).pathname);
    } catch {
      /* refused by readConfig */
    }
  }
  // Longest first, so a part never leaves a piece of a longer value behind.
  return [...new Set(out.filter((v) => v && v.length >= 4))].sort((a, b) => b.length - a.length);
}

export function readConfig(env: Record<string, string | undefined>, opts: { needTarget: boolean }): Config {
  const secrets = secretValues(env);
  const kind = (env.ALERT_WEBHOOK_KIND ?? "").trim().toLowerCase();
  let target: Target | null = null;
  if (kind === "discord" || kind === "slack") {
    if (!env.ALERT_WEBHOOK_URL) throw new ConfigError(`ALERT_WEBHOOK_URL is required for ALERT_WEBHOOK_KIND=${kind}`);
    target = { kind, url: httpUrl("ALERT_WEBHOOK_URL", env.ALERT_WEBHOOK_URL) };
  } else if (kind === "telegram") {
    if (!env.ALERT_TELEGRAM_BOT_TOKEN || !env.ALERT_TELEGRAM_CHAT_ID)
      throw new ConfigError("ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID are required for ALERT_WEBHOOK_KIND=telegram");
    // ALERT_TELEGRAM_API_URL is for tests against a local stand-in.
    const api = httpUrl("ALERT_TELEGRAM_API_URL", env.ALERT_TELEGRAM_API_URL || TELEGRAM_API).replace(/\/$/, "");
    target = { kind, token: env.ALERT_TELEGRAM_BOT_TOKEN, chatId: env.ALERT_TELEGRAM_CHAT_ID, api };
  } else if (kind) {
    throw new ConfigError("ALERT_WEBHOOK_KIND must be discord, slack or telegram");
  } else if (opts.needTarget) {
    throw new ConfigError("ALERT_WEBHOOK_KIND is not set (discord, slack or telegram); --dry-run works without it");
  }

  const core = (env.EARN_CORE_ADDRESS || EARN_CORE) as Address;
  if (!isAddress(core, { strict: false })) throw new ConfigError("EARN_CORE_ADDRESS is not an address");
  const health = env.ALERT_HEALTH_URL ?? HEALTH_URL;
  return {
    target,
    afterSec: number(env, "ALERT_AFTER_MIN", 10, 1, 24 * 60) * 60,
    repeatSec: number(env, "ALERT_REPEAT_MIN", 15, 1, 7 * 24 * 60) * 60,
    stateFile: resolve(env.ALERT_STATE_FILE || DEFAULT_STATE_FILE),
    rpcUrl: httpUrl("ALERT_RPC_URL", env.ALERT_RPC_URL || env.RPC_URL || PUBLIC_RPC),
    healthUrl: health === "" || health.toLowerCase() === "off" ? null : httpUrl("ALERT_HEALTH_URL", health),
    core,
    secrets,
    heartbeatUrl: env.ALERT_HEARTBEAT_URL ? httpUrl("ALERT_HEARTBEAT_URL", env.ALERT_HEARTBEAT_URL) : null,
  };
}

/**
 * Dead-man switch: after every check that read the chain, ping ALERT_HEARTBEAT_URL
 * (healthchecks.io or similar pages the team when the pings stop, e.g. if this
 * scheduler or the server is down). Best effort: a failed ping is only logged.
 */
async function heartbeat(cfg: Config) {
  if (!cfg.heartbeatUrl) return;
  try {
    const r = await fetch(cfg.heartbeatUrl, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) console.error(`earn-alert: heartbeat answered HTTP ${r.status}`);
  } catch (err) {
    console.error(`earn-alert: heartbeat failed: ${redact(why(err), cfg.secrets)}`);
  }
}

// --------------------------------------------------------------------- state

export function readState(file: string, core: string): { state: AlertState; warning: string | null } {
  if (!existsSync(file)) return { state: emptyState(core), warning: null };
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    if (s?.version !== 1 || typeof s.core !== "string" || typeof s.expiries !== "object" || s.expiries == null) throw new Error("unknown shape");
    return { state: { version: 1, core: s.core, scanFrom: s.scanFrom ?? null, expiries: s.expiries, failure: s.failure ?? null }, warning: null };
  } catch (err) {
    return { state: emptyState(core), warning: `state file unreadable (${(err as Error).message}); starting from an empty state` };
  }
}

/** Written whole or not at all: a temporary file renamed over the old one. */
export function writeState(file: string, state: AlertState) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

/**
 * One sending run at a time: a slow run (RPC retries) must not overlap the
 * next minute's and send twice. Taking the lock is also the check that the
 * state's directory exists and is writable, before anything is sent.
 * Returns null when another run holds a fresh lock.
 */
export function takeLock(stateFile: string, staleMs = 3 * 60_000): (() => void) | null {
  const lock = `${stateFile}.lock`;
  if (!existsSync(dirname(stateFile))) {
    throw new ConfigError(`the state directory ${dirname(stateFile)} does not exist: mount the volume or set ALERT_STATE_FILE`);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return () => rmSync(lock, { force: true });
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw new ConfigError(`cannot write next to the state file (${err?.code ?? "error"}): ${dirname(stateFile)}`);
      let age = Infinity;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        /* removed meanwhile: try again */
      }
      if (age < staleMs) return null;
      rmSync(lock, { force: true }); // left by a run that was killed
    }
  }
  return null;
}

// ---------------------------------------------------------------------- chain

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A read, retried with backoff while the RPC rate-limits (-32016) or the transport fails, within a time budget. */
export async function withRetry<T>(fn: () => Promise<T>, opts: { deadline: number; tries?: number; baseMs?: number }): Promise<T> {
  const tries = opts.tries ?? 6;
  const base = opts.baseMs ?? 500;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const wait = Math.min(8_000, base * 2 ** (i - 1)) + Math.floor(Math.random() * 100);
      if (i >= tries || !isRetryableRead(err) || Date.now() + wait > opts.deadline) throw err;
      await sleep(wait);
    }
  }
}

/** A short reason, with an RPC error code when there is one; URLs reduced to their origin. */
export function why(err: unknown): string {
  const e = err as any;
  for (let c = e, i = 0; c && i < 8; c = c.cause, i++) {
    // viem's HTTP error message carries the URL and the request body: only its status is shown.
    if (c?.name === "HttpRequestError") return c.status ? `HTTP ${c.status}` : "HTTP request failed";
    const code = Number(c?.code);
    if (Number.isFinite(code) && code < 0 && code !== -1) {
      const detail = c?.details ?? c?.shortMessage ?? c?.message ?? "";
      return hideUrls(`RPC error ${code}${detail ? `: ${clip(detail, 120)}` : ""}`);
    }
  }
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError") return "timed out";
  if (typeof code === "string" && code) return `network error ${code}`;
  return hideUrls(clip(String(e?.shortMessage ?? e?.message ?? e), 160));
}

/** Reads every position from the saved watermark on, at one block, and counts the overdue ones. */
export async function observe(cfg: Config, prev: AlertState, now: number, budgetMs = 40_000): Promise<Observation> {
  const core = cfg.core.toLowerCase();
  const deadline = Date.now() + budgetMs;
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const read = <T>(fn: () => Promise<T>) => withRetry(fn, { deadline });
  try {
    const block = await read(() => client.getBlock({ blockTag: "latest" }));
    const at = { address: cfg.core, abi: earnAbi, blockNumber: block.number! } as const;
    const next = await read(() => client.readContract({ ...at, functionName: "nextPositionId" }));
    const from = scanStart(prev, core, next);
    const rows: PositionRow[] = [];
    for (let id = from; id < next; id += PAGE) {
      const page = await read(() => client.readContract({ ...at, functionName: "getPositions", args: [id, PAGE] }));
      page.forEach((p, i) => rows.push({ id: id + BigInt(i), expiry: Number(p.expiry), state: Number(p.state) }));
    }
    return {
      ok: true,
      core,
      groups: overdueGroups(rows, now, cfg.afterSec),
      scanFrom: nextScanFrom(rows, next),
      block: block.number!,
      next,
      from,
      scanned: rows.length,
    };
  } catch (err) {
    return { ok: false, core, error: why(err) };
  }
}

/** /api/health's JSON, which it also sends with a 503; a short reason when it cannot be had. */
export async function fetchHealth(url: string): Promise<{ json: any } | { error: string }> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" } });
    if (r.status === 429) return { error: "rate limited" };
    const json = await r.json().catch(() => null);
    if (!json?.checks) return { error: `HTTP ${r.status}` };
    return { json };
  } catch (err) {
    return { error: why(err) };
  }
}

// ------------------------------------------------------------------ delivery

export class DeliveryError extends Error {}

/** Discord's content limit; Slack and Telegram allow more. */
const DISCORD_MAX = 2000;
const TELEGRAM_MAX = 4096;

/** The values of a target never to print, as secretValues finds them in the env. */
export function targetSecrets(target: Target): string[] {
  return target.kind === "telegram"
    ? secretValues({ ALERT_TELEGRAM_BOT_TOKEN: target.token, ALERT_TELEGRAM_CHAT_ID: target.chatId })
    : secretValues({ ALERT_WEBHOOK_URL: target.url });
}

export function deliveryRequest(target: Target, text: string): { url: string; body: unknown } {
  switch (target.kind) {
    case "discord":
      // No @everyone or role pings from a text, whatever it holds.
      return { url: target.url, body: { content: text.slice(0, DISCORD_MAX), allowed_mentions: { parse: [] } } };
    case "slack":
      return { url: target.url, body: { text } };
    case "telegram":
      return {
        url: `${target.api}/bot${target.token}/sendMessage`,
        body: { chat_id: target.chatId, text: text.slice(0, TELEGRAM_MAX), disable_web_page_preview: true },
      };
  }
}

/**
 * Posts one message. A network error, a 429 or a 5xx is tried again (3 tries
 * in all, honouring a short Retry-After); any other answer fails at once. The
 * error says the kind and the HTTP status, never the URL or the token.
 */
export async function deliver(target: Target, text: string, opts: { tries?: number; timeoutMs?: number; secrets?: string[] } = {}): Promise<void> {
  const { url, body } = deliveryRequest(target, text);
  const tries = opts.tries ?? 3;
  const secrets = [...(opts.secrets ?? []), ...targetSecrets(target)];
  let last = "";
  for (let i = 1; i <= tries; i++) {
    let retryAfterMs = 1_000 * i;
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      const raw = await r.text().catch(() => "");
      if (r.ok) {
        if (target.kind !== "telegram") return;
        let ok = false;
        try {
          ok = JSON.parse(raw)?.ok === true;
        } catch {
          /* not JSON */
        }
        if (ok) return;
        throw new DeliveryError(`${target.kind} answered HTTP ${r.status} without ok: ${redact(clip(raw, 200), secrets)}`);
      }
      last = `${target.kind} answered HTTP ${r.status}${raw ? `: ${redact(clip(raw, 200), secrets)}` : ""}`;
      if (r.status !== 429 && r.status < 500) throw new DeliveryError(last);
      const ra = Number(r.headers.get("retry-after"));
      if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(10_000, ra * 1000);
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
      last = `${target.kind} not reached: ${redact(why(err), secrets)}`;
    }
    if (i < tries) await sleep(retryAfterMs);
  }
  throw new DeliveryError(last);
}

// ---------------------------------------------------------------------- main

export const TEST_MESSAGE =
  "Writ Earn alert test: late-settlement alerts for Earn fixings will be posted here. " +
  "Example: Writ Earn: 37 positions of the 2026-12-04 08:00 UTC fixing are still unsettled 12 min after expiry. Keeper 0xFCCF… 0.0094 ETH · Pyth ok.";

function summary(obs: Observation, prev: AlertState, now: number): string {
  if (!obs.ok) {
    const f = prev.failure;
    const streak = f ? ` · failing for ${fmtAge(now - f.since)} (${f.checks + 1} checks)` : "";
    return `chain read failed: ${obs.error}${streak}`;
  }
  const overdue = obs.groups.length ? obs.groups.map((g) => `${fmtExpiry(g.expiry)} ${g.count} (${fmtAge(now - g.expiry)})`).join("; ") : "none";
  const range = obs.scanned ? `ids ${obs.from}-${obs.next - 1n}` : "no open ids";
  return `block ${obs.block} · ${obs.scanned} of ${obs.next - 1n} positions read (${range}) · overdue: ${overdue}`;
}

function describe(events: AlertEvent[]): string {
  return events.map((e) => ("expiry" in e ? `${e.kind} ${fmtExpiry(e.expiry)}` : e.kind)).join(", ");
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const flags = new Set(argv);
  const known = new Set(["--once", "--dry-run", "--send-test", "--help"]);
  const secrets = secretValues(env);
  const out = (s: string) => console.log(redact(`earn-alert: ${s}`, secrets));
  const fail = (s: string) => console.error(redact(`earn-alert: ${s}`, secrets));

  if (flags.has("--help") || argv.some((a) => !known.has(a))) {
    (flags.has("--help") ? console.log : console.error)("usage: node matcher/scripts/earn-settlement-alert.ts [--once] [--dry-run] [--send-test]");
    return flags.has("--help") ? 0 : 2;
  }
  const dryRun = flags.has("--dry-run");

  let cfg: Config;
  try {
    cfg = readConfig(env, { needTarget: !dryRun || flags.has("--send-test") });
  } catch (err) {
    fail(err instanceof ConfigError ? err.message : why(err));
    return 2;
  }

  if (flags.has("--send-test")) {
    if (dryRun) {
      out(`--dry-run: would send a test message via ${cfg.target!.kind}:`);
      console.log(TEST_MESSAGE);
      return 0;
    }
    try {
      await deliver(cfg.target!, TEST_MESSAGE, { secrets });
      out(`sent a test message via ${cfg.target!.kind}`);
      return 0;
    } catch (err) {
      fail(`test message NOT sent: ${err instanceof DeliveryError ? err.message : why(err)}`);
      return 1;
    }
  }

  let release: (() => void) | null = null;
  if (!dryRun) {
    try {
      release = takeLock(cfg.stateFile);
    } catch (err) {
      fail(err instanceof ConfigError ? err.message : why(err));
      return 2;
    }
    if (!release) {
      out("another run is still in progress; this one does nothing");
      return 0;
    }
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const { state: prev, warning } = readState(cfg.stateFile, cfg.core);
    if (warning) fail(warning);
    const obs = await observe(cfg, prev, now);
    const { events, next } = decide(prev, obs, now, cfg);
    (obs.ok ? out : fail)(summary(obs, prev.core === cfg.core.toLowerCase() ? prev : emptyState(cfg.core), now));

    if (!events.length) {
      if (dryRun) out("--dry-run: nothing to send" + (obs.ok && obs.groups.length ? " (already alerted, no change and no repeat due)" : ""));
      else writeState(cfg.stateFile, next);
      if (!dryRun && obs.ok) await heartbeat(cfg);
      // A failed read is recorded and becomes its own notice after ALERT_AFTER_MIN;
      // exiting 0 meanwhile keeps a scheduler's failure notice for real failures.
      return dryRun && !obs.ok ? 1 : 0;
    }

    let context: string | null = null;
    if (cfg.healthUrl && events.some(wantsContext)) {
      const h = await fetchHealth(cfg.healthUrl);
      const u = new URL(cfg.healthUrl);
      const shown = u.origin + u.pathname.replace(/^\/$/, "");
      const part = "json" in h ? healthContext(h.json, { withOverdue: !obs.ok }) : `health unavailable (${h.error})`;
      context = `${part ?? "health says nothing on settlement"}. ${shown}`;
    }
    const text = formatMessage(events, context);

    if (dryRun) {
      out(`--dry-run: would send via ${cfg.target?.kind ?? "(no ALERT_WEBHOOK_KIND set)"} (${describe(events)}):`);
      console.log(redact(text, secrets, { keepUrls: true }));
      return obs.ok ? 0 : 1;
    }
    try {
      await deliver(cfg.target!, text, { secrets });
    } catch (err) {
      fail(`alert NOT sent (${describe(events)}): ${err instanceof DeliveryError ? err.message : why(err)}; the state is unchanged, so the next run tries again`);
      return 1;
    }
    out(`sent via ${cfg.target!.kind} (${describe(events)})`);
    try {
      writeState(cfg.stateFile, next);
    } catch (err) {
      fail(`sent, but the state could not be saved (${why(err)}): the next run may send it again`);
      return 1;
    }
    if (obs.ok) await heartbeat(cfg);
    return 0;
  } finally {
    release?.();
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      // Not expected; never print the raw error, which could carry a URL.
      console.error(`earn-alert: unexpected error: ${redact(why(err), secretValues(process.env))}`);
      process.exitCode = 1;
    },
  );
}
