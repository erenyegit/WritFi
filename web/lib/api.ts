/** Browser-side client for this app's own /api routes. */

import type { Due } from "./settleQueue";

export interface Cell {
  aprPct: number;
  premiumPerBtc: number;
  probAssigned: number;
  iv: number;
}

export interface SideBoard {
  /** Out of the money only; puts descend from spot, calls ascend. */
  strikes: number[];
  /** cells[expiryIndex][strikeIndex]. */
  cells: Cell[][];
}

export interface Market {
  spot: { usd: number; source: "pyth" | "coinbase" | "kraken"; at: number };
  expiries: number[];
  /** Where the implied vols behind every rate came from. */
  ivSource: "deribit" | "model";
  put: SideBoard;
  call: SideBoard;
  maker: {
    active: boolean;
    putCapacityBtc: number;
    callCapacityUsdc: number;
    maxPremiumPerBtc: number;
    /** The USDC room for put premiums, which may use the reserve calls must leave. Absent from an older server. */
    putPremiumUsdc?: number;
  } | null;
  limits: {
    paused: boolean;
    minNotionalUsdc: number;
    maxNotionalUsdc: number;
    openNotionalUsdc: number;
    maxTotalNotionalUsdc: number;
    lotBtc: number;
  } | null;
}

export interface SignedQuote {
  quote: {
    writer: `0x${string}`;
    maker: `0x${string}`;
    isPut: boolean;
    strike: string;
    qty: string;
    expiry: string;
    premium: string;
    quoteDeadline: string;
    nonce: string;
  };
  signature: `0x${string}`;
  /** The server's clock when it answered, unix seconds: the deadline is on that clock (quoteTiming.ts). */
  now?: number;
  competingBids?: number;
  makersAsked?: number;
  /** A held quote's standing against the wallet cap, USDC: the most notional this question could take. */
  wallet?: WalletCap;
  meta: {
    spotUsd: number;
    ivAnnualized: number;
    ivSource: "deribit" | "model";
    spread: number;
    tenorYears: number;
    fairValueUsd: number;
    premiumUsdc: string;
    notionalUsdc: string;
    collateral: string;
    collateralAsset: "USDC" | "BTC";
    aprPct: number;
    probAssigned: number;
    maker: `0x${string}`;
    quoter: `0x${string}`;
  };
}

/** The Earn wallet cap and the most notional one question could take under it, in USDC. */
export interface WalletCap {
  capUsdc: number;
  roomUsdc: number;
  /** On a refusal: when (unix seconds, chain time) quotes of the wallet's that still hold part of the room run out. */
  freesAt?: number;
}

/** A refusal from the API: the message to show, and its code when it has one (see desk/gate.ts). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    /** With code "wallet_cap": the cap and the room this question had. */
    readonly wallet: WalletCap | null = null,
    /** The server's clock when it refused, unix seconds, when it said. */
    readonly now: number | undefined = undefined,
  ) {
    super(message);
  }
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; wallet?: WalletCap; now?: number };
  if (!res.ok) {
    throw new ApiError(body.error ?? `request failed (${res.status})`, res.status, body.code ?? null, body.wallet ?? null, body.now);
  }
  return body as T;
}

/** Where a wallet stands against the Earn wallet cap, for a new question (see /api/wallet-room). */
export type WalletRoom =
  | { capped: false }
  | { capped: true; capUsdc: number; openUsdc: number; heldUsdc: number; roomUsdc: number; freesAt?: number; now?: number };

export const getWalletRoom = (writer: `0x${string}`) =>
  fetch(`/api/wallet-room?writer=${writer}`, { cache: "no-store" }).then((r) => json<WalletRoom>(r));

export const getMarket = () => fetch("/api/market", { cache: "no-store" }).then((r) => json<Market>(r));

export function getQuote(p: { writer: `0x${string}`; isPut: boolean; strike: number; qty: number; expiry: number }) {
  const q = new URLSearchParams({
    writer: p.writer,
    isPut: String(p.isPut),
    strike: String(p.strike),
    qty: String(p.qty),
    expiry: String(p.expiry),
  });
  return fetch(`/api/rfq?${q}`, { cache: "no-store" }).then((r) => json<SignedQuote>(r));
}

/**
 * The signed Pyth update for a past fixing, ready for settle()'s oracleData.
 * The position id lets a short test expiry, off the Friday grid, be served.
 */
export const getSettlementUpdate = (expiry: number, id: bigint) =>
  fetch(`/api/settlement?expiry=${expiry}&id=${id}`)
    .then((r) => json<{ updates: `0x${string}`[] }>(r))
    .then((b) => b.updates);

/** Every expiry with positions still waiting to settle, from the server's own scan of the book (settleQueue.ts). */
export const getSettlementDue = () =>
  fetch("/api/settlement/due", { cache: "no-store" }).then((r) => json<Due>(r));

/** Short test positions: whether this wallet may open one, and on what expiry. */
export interface TestMode {
  enabled: boolean;
  /** "team" also gets strikes in the money; "cohort" is the beta group; "public", everyone once the site is public. */
  tier?: "team" | "cohort" | "public";
  expiry?: number;
  /** After this the expiry is too close to quote; ask again for a new one. */
  quoteUntil?: number;
  maxQtyBtc?: number;
  inTheMoney?: boolean;
}

/** Answered for the signed-in wallet when it is `writer`; once the site is public, for any wallet. */
export const getTestMode = (writer: `0x${string}`) =>
  fetch(`/api/test-mode?writer=${writer}`, { cache: "no-store" }).then((r) => json<TestMode>(r));

/** Where the signed-in wallet stands in the beta (see desk/access.ts). */
export interface BetaStatus {
  state: "public" | "signin" | "team" | "eligible" | "closed" | "not_selected" | "not_started";
  wallet: string | null;
  started: boolean;
  limits: { maxQtyBtc: number; maxOpen: number } | null;
  service: { pyth: "ok" | "down"; settlement: "ok" | "late" | "unknown" };
}

export const getBetaStatus = () => fetch("/api/beta/status", { cache: "no-store" }).then((r) => json<BetaStatus>(r));
