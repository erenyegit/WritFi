"use client";

import { hashTypedData, parseUnits } from "viem";

import { ACCOUNT_REVOKE_TYPES, SESSION_GRANT_TYPES, eip712Domain, type Address, type Hex } from "../../matcher/shared/orders.ts";
import { ApiError, NoAnswerError, rpc, WRITE_TIMEOUT_MS } from "./api";
import { cfg } from "./config";

/**
 * Sponsored session grant and revoke through the matcher's relayer. The main
 * wallet signs one EIP-712 struct; the relayer submits it and pays the gas.
 * The request id is the struct's EIP-712 digest, so sending the same signed
 * struct again returns the existing request and never a second transaction:
 * a lost answer is retried with the same struct, never with a new signature.
 */

export type RelayStatus = "queued" | "signed" | "broadcast" | "confirmed" | "reverted" | "dropped" | "superseded" | "expired" | "failed";

export interface RelayInfo {
  enabled: boolean;
  join_sender: Address | null;
  revoke_sender: Address | null;
  faucet_amount: string;
  max_session_ttl_s: number;
  max_deadline_s: number;
  budget: { join_ok: boolean; revoke_ok: boolean };
  account?: {
    faucet_ready: boolean;
    faucet_cooldown_s: number;
    joins_left_today: number;
    revokes_left_today: number;
    has_active_session: boolean;
    open_orders: number;
  };
}

export interface RelaySubmit {
  request_id: Hex;
  status: RelayStatus;
  tx_hash: Hex | null;
  duplicate: boolean;
}

export interface RevokeSubmit extends RelaySubmit {
  sponsored: boolean;
  offchain_cancelled: number;
}

export interface RelayRecord {
  request_id: Hex;
  kind: "grant" | "revoke";
  account: Address;
  status: RelayStatus;
  tx_hash: Hex | null;
  txs: { hash: Hex; status: string }[];
  error: string | null;
  created_at: unknown;
  updated_at: unknown;
}

export const RELAY_ERR = {
  DISABLED: -32010,
  BAD_SIGNATURE: -32011,
  BAD_DEADLINE: -32012,
  NONCE_USED: -32013,
  RATE_LIMITED: -32014,
  BUDGET: -32015,
  WOULD_REVERT: -32016,
  NOT_SPONSORED: -32017,
  /** Temporary (too many requests being checked, or a revoke still pending): retry, not a limit. */
  BUSY: -32018,
  INVALID_PARAMS: -32602,
} as const;

/** Not final yet. "dropped" is too: the relayer signs and sends the same request again. */
const IN_FLIGHT: readonly string[] = ["queued", "signed", "broadcast", "dropped"];

export interface SessionGrant {
  account: Address;
  sessionKey: Address;
  sessionExpiry: bigint;
  claimFaucet: boolean;
  deadline: bigint;
  nonce: bigint;
}

export interface AccountRevoke {
  account: Address;
  sessionKey: Address;
  bumpEpoch: boolean;
  deadline: bigint;
  nonce: bigint;
}

/** Random 256-bit action nonce (a used one is refused, on chain and by the relayer). */
export function randomNonce(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return BigInt(`0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`);
}

/** Signature deadline: 30 min ahead, inside the relayer's window. */
export function relayDeadline(info: RelayInfo | null | undefined): bigint {
  const ahead = Math.min(1800, Math.max(60, (info?.max_deadline_s ?? 3600) - 60));
  return BigInt(Math.floor(Date.now() / 1000) + ahead);
}

/** The faucet amount in token units (6 decimals). */
export function faucetUnits(info: RelayInfo | null | undefined): bigint {
  try {
    return parseUnits(info?.faucet_amount ?? "25000", 6);
  } catch {
    return 25_000_000_000n;
  }
}

export const grantTyped = (g: SessionGrant) =>
  ({ domain: eip712Domain(cfg.clearing), types: SESSION_GRANT_TYPES, primaryType: "SessionGrant", message: g }) as const;

export const revokeTyped = (r: AccountRevoke) =>
  ({ domain: eip712Domain(cfg.clearing), types: ACCOUNT_REVOKE_TYPES, primaryType: "AccountRevoke", message: r }) as const;

/** The relayer's request id: the EIP-712 digest of the signed struct. */
export const grantId = (g: SessionGrant): Hex => hashTypedData(grantTyped(g));
export const revokeId = (r: AccountRevoke): Hex => hashTypedData(revokeTyped(r));

export const grantJson = (g: SessionGrant) => ({
  account: g.account,
  sessionKey: g.sessionKey,
  sessionExpiry: g.sessionExpiry.toString(),
  claimFaucet: g.claimFaucet,
  deadline: g.deadline.toString(),
  nonce: g.nonce.toString(),
});

export const revokeJson = (r: AccountRevoke) => ({
  account: r.account,
  sessionKey: r.sessionKey,
  bumpEpoch: r.bumpEpoch,
  deadline: r.deadline.toString(),
  nonce: r.nonce.toString(),
});

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        res();
      },
      { once: true },
    );
  });

/**
 * Submit a signed struct. Without a JSON-RPC answer (network, proxy, matcher
 * restarting) the same struct is sent again: the relayer answers with the
 * existing request (duplicate: true). A JSON-RPC error is final. No answer
 * within WRITE_TIMEOUT_MS is not sent again: the request may be in progress,
 * so the caller follows it by its id (waitRelay) instead.
 */
export async function relaySubmit<T>(method: string, params: unknown, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await rpc<T>(method, params, undefined, WRITE_TIMEOUT_MS);
    } catch (e) {
      if (e instanceof ApiError || i >= tries || (e instanceof NoAnswerError && e.reason === "timeout")) throw e;
      await sleep(800 * 2 ** (i - 1));
    }
  }
}

export type RelayOutcome = "confirmed" | "failed" | "timeout" | "unknown" | "aborted";
export type RelayResult = { outcome: RelayOutcome; record: RelayRecord | null };

/**
 * Poll public/relay_status (every `intervalMs`, 1 s by default) until the
 * request is final or `timeoutMs` passes. Network errors and rate limits are waited out. With
 * `maybeUnknown` (the submit got no answer, or a reload resumed it) error
 * answers for three polls in a row before any record mean the relayer never
 * received the request.
 */
export async function waitRelay(
  requestId: Hex,
  onUpdate: (r: RelayRecord) => void,
  opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal; maybeUnknown?: boolean } = {},
): Promise<RelayResult> {
  const until = Date.now() + (opts.timeoutMs ?? 90_000);
  let last: RelayRecord | null = null;
  let misses = 0;
  while (Date.now() < until) {
    if (opts.signal?.aborted) return { outcome: "aborted", record: last };
    try {
      const r = await rpc<RelayRecord>("public/relay_status", { request_id: requestId });
      if (opts.signal?.aborted) return { outcome: "aborted", record: last };
      last = r;
      onUpdate(r);
      if (r.status === "confirmed") return { outcome: "confirmed", record: r };
      if (!IN_FLIGHT.includes(r.status)) return { outcome: "failed", record: r };
    } catch (e) {
      if (e instanceof ApiError && e.code !== RELAY_ERR.RATE_LIMITED && e.code !== RELAY_ERR.BUSY && opts.maybeUnknown && !last && ++misses >= 3)
        return { outcome: "unknown", record: null };
    }
    await sleep(opts.intervalMs ?? 1_000, opts.signal);
  }
  return { outcome: opts.signal?.aborted ? "aborted" : "timeout", record: last };
}

export const RELAY_STATUS_TEXT: Record<string, string> = {
  sending: "sending to the relayer",
  checking: "checking with the relayer",
  queued: "queued",
  signed: "signed by the relayer",
  broadcast: "sent, waiting for a block",
  confirmed: "confirmed",
  reverted: "reverted on chain",
  dropped: "dropped, sending again",
  superseded: "replaced",
  expired: "expired before it was sent",
  failed: "failed",
  timeout: "not confirmed before its deadline",
  unknown: "not received by the relayer",
};

export interface RelayProblem {
  text: string;
  /** The relayer cannot help today: show the gas path. */
  gasPath?: boolean;
  /** The grant failed on the faucet: offer the same grant without it. */
  noFaucet?: boolean;
  /** Nothing was sent: a fresh signature can be tried. */
  retry?: boolean;
}

/** A refused or failed relay call, as one sentence for the user (no trailing period). */
export function relayProblem(e: unknown): RelayProblem {
  if (!(e instanceof ApiError)) {
    const m = (e as any)?.shortMessage ?? (e as Error)?.message ?? "network error";
    return { text: `Could not reach the relayer (${m}). A request is never processed twice, so trying again is safe`, retry: true };
  }
  switch (e.code) {
    case RELAY_ERR.DISABLED:
      return { text: "The gasless relayer is switched off right now", gasPath: true };
    case RELAY_ERR.RATE_LIMITED:
      return { text: `The daily limit for gasless requests is used up (${e.message})`, gasPath: true };
    case RELAY_ERR.BUDGET:
      return { text: "Today's sponsored gas budget is used up", gasPath: true };
    case RELAY_ERR.BUSY:
      return { text: `The relayer is busy (${e.message}). Nothing new was sent; try again in a moment`, retry: true };
    case RELAY_ERR.WOULD_REVERT:
      return { text: `The transaction would revert: ${e.message}`, noFaucet: /faucet/i.test(e.message) };
    case RELAY_ERR.BAD_SIGNATURE:
      return { text: `The relayer did not accept the signature (${e.message}). Nothing was sent; sign again`, retry: true };
    case RELAY_ERR.BAD_DEADLINE:
      return { text: `The signature's deadline is outside the relayer's window (${e.message}). Check this computer's clock and sign again`, retry: true };
    case RELAY_ERR.NONCE_USED:
      return { text: `This request's nonce is already used (${e.message}). Nothing new was sent; sign again`, retry: true };
    case RELAY_ERR.NOT_SPONSORED:
      return { text: "Nothing to close: no active session and no open orders" };
    case RELAY_ERR.INVALID_PARAMS:
      return { text: `The relayer refused the request (${e.message})` };
    default:
      return { text: e.message };
  }
}

/**
 * The request this browser is waiting for, so a reload follows it instead of
 * signing again. One per account; it only holds ids, never a signature or key.
 */
export interface PendingRelay {
  kind: "grant" | "revoke";
  request_id: Hex;
  session_key: Address;
  expiry: number;
  claim_faucet: boolean;
  at: number;
}

/** How long a request is followed: longer than its 30 min signature deadline, so nothing can land after it. */
export const PENDING_MS = 35 * 60_000;

const pendingName = (account: Address) => `writ.trader.relay.${cfg.clearing.toLowerCase()}:${account.toLowerCase()}`;

export function savePending(account: Address, p: PendingRelay) {
  try {
    localStorage.setItem(pendingName(account), JSON.stringify(p));
  } catch {
    /* storage unavailable: a reload then shows the chain state only */
  }
}

/** A pending request older than its signature deadline window is dropped. */
export function loadPending(account: Address): PendingRelay | null {
  try {
    const raw = localStorage.getItem(pendingName(account));
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingRelay;
    if (!p?.request_id || Date.now() - p.at > PENDING_MS) {
      localStorage.removeItem(pendingName(account));
      return null;
    }
    return p;
  } catch {
    return null;
  }
}

export function clearPending(account: Address, requestId: Hex) {
  try {
    const cur = loadPending(account);
    if (cur && cur.request_id.toLowerCase() === requestId.toLowerCase()) localStorage.removeItem(pendingName(account));
  } catch {
    /* nothing stored */
  }
}
