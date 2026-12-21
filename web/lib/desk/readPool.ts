/**
 * The server's chain reads (lib/desk/client.ts publicClient): Earn's quote
 * check, wallet-room, /api/health and the sign-in reads. Before this they went
 * to RPC_URL alone. On 12 December 2026, after the 13:30 UTC restart, the
 * public Flashblocks endpoint answered them with `-32016 over rate limit` until
 * 13:36, and every quote check and wallet-room poll in that window failed. The
 * keeper reads through its own fallback (rpcFallback.ts) and kept settling.
 *
 * The reads now go through the same endpoint list as the keeper (rpcUrls), with
 * three differences:
 *
 * - An endpoint that refuses (a rate limit, an HTTP error, a timeout) is left
 *   alone for `restMs`. Requests go to the next endpoint meanwhile, and the one
 *   that refused is not asked again by every request in flight. That would
 *   add to the load it is refusing. viem's fallback transport asks the first
 *   endpoint first every time.
 * - An answer that is the same on every endpoint (a revert, bad parameters) is
 *   returned as it is; it is not sent on down the list.
 * - A metered endpoint (any fallback that is not one of GIWA's public hosts:
 *   the keeper's keyed provider) is used for reads only within a budget of
 *   `meteredPerMin` requests a minute, per process (RPC_READ_METERED_PER_MIN).
 *   The default is 0: reads never reach it, and users' traffic cannot spend
 *   the keeper's provider quota unless an operator allows it.
 *
 * RPC_READ_URL puts endpoints of the server's own in front of that list
 * ("dedicated": a provider for reads only, e.g. its own quota at Nodit). They
 * are never budgeted and the keeper does not send through them: its list
 * (rpcUrls) stays RPC_URL and RPC_FALLBACK_URL. When a dedicated endpoint
 * refuses or runs out of quota it rests like any other, and the reads go on to
 * the list behind it, as before.
 *
 * No request is retried on the endpoint that refused it; the next endpoint is
 * the retry. When every endpoint is resting or out of budget the read fails at
 * once, without a request, with the reasons (no URLs: an RPC key can sit in one).
 */

import { BaseError, custom, http, HttpRequestError, TimeoutError, type Transport } from "viem";

import { errorLine, rpcUrls } from "./rpcFallback";

export type Role = "dedicated" | "primary" | "fallback" | "metered";

/** What a failed request says about its endpoint. */
export type Failure =
  /** The endpoint refused or did not answer: rest it, ask the next. */
  | "refused"
  /** The endpoint does not have the block yet: ask the next, no rest. */
  | "behind"
  /** Any endpoint would answer the same: return it. */
  | "final";

const REFUSED_CODES = new Set([-32016, -32005, 429, -32603]);
const REFUSED_TEXT = /rate limit|too many requests|capacity exceeded|server busy|temporarily unavailable|timed? ?out/i;
const BEHIND_TEXT = /header not found|unknown block|block not found|missing trie node/i;

export function failure(err: unknown): Failure {
  if (!(err instanceof BaseError)) return "refused";
  if (err.walk((e) => e instanceof TimeoutError || e instanceof HttpRequestError)) return "refused";
  const coded = err.walk((e) => typeof (e as { code?: unknown }).code === "number") as { code: number } | null;
  const text = `${err.shortMessage} ${err.details ?? ""}`;
  if (BEHIND_TEXT.test(text)) return "behind";
  if ((coded && REFUSED_CODES.has(coded.code)) || REFUSED_TEXT.test(text)) return "refused";
  return "final";
}

/** Any fallback that is not one of GIWA's public hosts is metered (a keyed provider). */
export function meteredAt(url: string, index: number): boolean {
  if (index === 0) return false;
  try {
    return !new URL(url).hostname.endsWith(".giwa.io");
  } catch {
    return true;
  }
}

export interface ReadPoolOptions {
  timeout: number;
  fetchOptions?: RequestInit;
  /** How long an endpoint that refused is left alone. */
  restMs?: number;
  /** Requests a minute this process may send to metered endpoints; 0 leaves them out. */
  meteredPerMin?: number;
  /** Which endpoints are metered; the default is meteredAt. The index counts the endpoints after the dedicated ones. */
  metered?: (url: string, index: number) => boolean;
  /** Endpoints for these reads only (RPC_READ_URL): never metered, asked first. */
  dedicated?: readonly string[];
  now?: () => number;
}

export interface EndpointStats {
  role: Role;
  sent: number;
  refused: number;
  restingMs: number;
  lastRefusal: string | null;
}

interface Endpoint {
  role: Role;
  request: (args: { method: string; params?: unknown }) => Promise<unknown>;
  restUntil: number;
  sent: number;
  refused: number;
  lastRefusal: string | null;
}

type Requester = Endpoint["request"];

/** Every endpoint is resting or over budget: nothing was sent. */
export class NoEndpointFree extends BaseError {
  constructor(reasons: string) {
    super("No RPC endpoint free.", { details: reasons, name: "NoEndpointFree" });
  }
}

export class ReadPool {
  private readonly endpoints: Endpoint[];
  private readonly restMs: number;
  private readonly perMin: number;
  private readonly now: () => number;
  private tokens: number;
  private tokensAt: number;

  constructor(urls: string[], opts: ReadPoolOptions) {
    this.restMs = opts.restMs ?? 5_000;
    this.perMin = Math.max(0, opts.meteredPerMin ?? 0);
    this.now = opts.now ?? Date.now;
    this.tokens = this.perMin;
    this.tokensAt = this.now();
    const isMetered = opts.metered ?? meteredAt;
    const dedicated = new Set(opts.dedicated ?? []);
    let next = 0;
    this.endpoints = urls
      .map((url) => {
        if (dedicated.has(url)) return { url, role: "dedicated" as Role };
        const i = next++;
        return { url, role: (i === 0 ? "primary" : isMetered(url, i) ? "metered" : "fallback") as Role };
      })
      .filter((e) => e.role !== "metered" || this.perMin > 0)
      .map(({ url, role }) => ({
        role,
        // retryCount 0: a refusal is not asked again of the same endpoint.
        request: http(url, { timeout: opts.timeout, fetchOptions: opts.fetchOptions, retryCount: 0 })({
          retryCount: 0,
        }).request as Requester,
        restUntil: 0,
        sent: 0,
        refused: 0,
        lastRefusal: null,
      }));
  }

  /** A metered request may go now: one token, refilled at perMin a minute, at most perMin saved. */
  private take(now: number): boolean {
    this.tokens = Math.min(this.perMin, this.tokens + ((now - this.tokensAt) * this.perMin) / 60_000);
    this.tokensAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  readonly request: Requester = async (args) => {
    let last: unknown;
    const skipped: string[] = [];
    for (const e of this.endpoints) {
      const now = this.now();
      if (e.restUntil > now) {
        skipped.push(`${e.role} resting (${e.lastRefusal})`);
        continue;
      }
      if (e.role === "metered" && !this.take(now)) {
        skipped.push(`${e.role} over its ${this.perMin}/min budget`);
        continue;
      }
      e.sent++;
      try {
        return await e.request(args);
      } catch (err) {
        const kind = failure(err);
        if (kind === "final") throw err;
        e.refused++;
        e.lastRefusal = errorLine(err);
        if (kind === "refused") e.restUntil = this.now() + this.restMs;
        last = err;
      }
    }
    if (last) throw last;
    throw new NoEndpointFree(skipped.join(", "));
  };

  /** The viem transport over this pool. */
  transport(): Transport {
    return custom({ request: this.request }, { key: "reads", name: "Earn reads", retryCount: 0 });
  }

  /** Counts since this process started, for /api/health. No URLs. */
  stats(): { meteredPerMin: number; endpoints: EndpointStats[] } {
    const now = this.now();
    return {
      meteredPerMin: this.perMin,
      endpoints: this.endpoints.map((e) => ({
        role: e.role,
        sent: e.sent,
        refused: e.refused,
        restingMs: Math.max(0, e.restUntil - now),
        lastRefusal: e.lastRefusal,
      })),
    };
  }
}

/** RPC_READ_URL: the dedicated read endpoints, comma-separated; none when unset or empty. */
export function readUrlsFromEnv(value = process.env.RPC_READ_URL): string[] {
  return [...new Set((value ?? "").split(",").map((u) => u.trim()).filter(Boolean))];
}

/**
 * The read pool's endpoints: the dedicated ones first, then the keeper's list
 * (RPC_URL, RPC_FALLBACK_URL), without repeats.
 */
export function readPoolUrls(dedicated: readonly string[], primary: string, extra?: string): string[] {
  return [...new Set([...dedicated, ...rpcUrls(primary, extra)])];
}

/** RPC_READ_METERED_PER_MIN: a whole number of requests a minute, 0 (the default) for none. */
export function meteredPerMinFromEnv(value = process.env.RPC_READ_METERED_PER_MIN): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
