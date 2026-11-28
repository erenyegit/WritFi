/**
 * Who this server quotes while the desk is in its controlled beta
 * (COMING_SOON=true).
 *
 * The contract stays permissionless: whoever holds a maker's signed quote for
 * their own wallet can write it, and anyone can settle. What this decides is
 * which requests this server signs, or passes on to the other makers in the
 * RFQ. During the beta that is only a wallet that is signed in (Sign-In with
 * Ethereum on Early access, the `writ_early` session) and asks for itself, and
 * that is on one of three lists:
 *
 * - TEST_WRITERS, the team and jury: short test expiries with strikes on either
 *   side of spot, as before.
 * - BETA_WRITERS, the cohort taken from a leaderboard snapshot: small positions
 *   out of the money, the short test expiry included, while BETA_STATUS=open.
 * - INTERNAL_WRITERS, our own test wallets (web/scripts/testbots): quoted
 *   exactly like the cohort, with its limits, open and closed with it, gated
 *   site or not. They are not cohort members: they are counted apart, and
 *   their Early access accounts are created hidden, with no points.
 *
 * The beta link (BETA_CODE) still opens the pages for the team and jury, but it
 * gives no right to a quote: a link can be forwarded, a signature cannot.
 * Nothing here can hide a position or stop a settlement; closing the cohort only
 * stops new quotes.
 */

import { isTestWriter } from "./testMode";

export type Tier = "team" | "cohort" | "public";

/** Why a quote is refused, for the page to pick its message and next step. */
export type AccessCode = "signin" | "wrong_wallet" | "not_selected" | "closed" | "not_started";

export class AccessRefused extends Error {
  // Plain fields rather than parameter properties, so the unit tests can load this file as it is.
  readonly status: number;
  readonly code: AccessCode;
  constructor(message: string, status: number, code: AccessCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The desk is in its controlled beta: the public site still says coming soon. */
export const betaGated = () => process.env.COMING_SOON === "true";

const list = (raw: string | undefined) =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((a) => a.trim().toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
  );

/**
 * Our own test wallets. Quoted like the cohort but never counted with it, nor
 * with users: they earn points like any wallet, but their accounts are hidden
 * from the board and never count as anyone's referral.
 */
export const internalWriters = () => list(process.env.INTERNAL_WRITERS);
export const isInternalWriter = (address: string) => internalWriters().has(address.toLowerCase());

/** The cohort, as taken from the snapshot. Rank changes later do not touch it. */
export const cohortWriters = () => list(process.env.BETA_WRITERS);
export const isCohortWriter = (address: string) => cohortWriters().has(address.toLowerCase());
/** The snapshot's id, for the record (health, logs, the count). */
export const cohortId = () => process.env.BETA_COHORT?.trim() || null;
/** New beta positions only while this is "open"; anything else keeps them closed. */
export const cohortOpen = () => process.env.BETA_STATUS?.trim().toLowerCase() === "open";

const num = (raw: string | undefined, fallback: number, min: number, max: number) => {
  const v = Number(raw);
  return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
};

/**
 * The cohort's limits. Defaults are deliberately small; each one is a starting
 * point to set in the environment, not a decision made here.
 */
export function betaLimits() {
  return {
    /** Largest position a cohort wallet is quoted, in sats (whole 0.0001 BTC lots). */
    maxQtySats: BigInt(Math.round(num(process.env.BETA_MAX_QTY_BTC, 0.0003, 0.0001, 0.01) * 1e4)) * 10_000n,
    /** Open positions, plus nonce slots with a quote still able to land, one cohort wallet may have at once. */
    maxOpen: Math.floor(num(process.env.BETA_MAX_OPEN, 1, 1, 20)),
    /** The maker's free balances that beta quotes never dip into: room for the team and for assignment. */
    floorUsdc: BigInt(Math.round(num(process.env.BETA_FLOOR_USDC, 250, 0, 1e9) * 1e6)),
    floorBtc: BigInt(Math.round(num(process.env.BETA_FLOOR_BTC, 0.05, 0, 1e4) * 1e8)),
  };
}

/**
 * Which policy quotes `writer` for the session `signedIn` (the signed-in
 * wallet, lowercase, or null). Throws AccessRefused when the beta has no place
 * for this request.
 */
export function resolveTier(signedIn: string | null, writer: string): Tier {
  const w = writer.toLowerCase();
  const own = signedIn === w;
  if (own && isTestWriter(w)) return "team";
  // A test wallet of ours, asking for itself: the cohort's quotes and limits, with the cohort's status.
  if (own && isInternalWriter(w)) {
    if (!cohortOpen()) throw closedToNew();
    return "cohort";
  }
  if (!betaGated()) return "public";

  if (!signedIn) {
    throw new AccessRefused("Sign in on Early access with this wallet to get a quote.", 401, "signin");
  }
  if (!own) {
    throw new AccessRefused(
      "This is not the wallet you signed in with. Sign in on Early access with this wallet, or switch back.",
      401,
      "wrong_wallet",
    );
  }
  if (cohortWriters().size === 0) {
    throw new AccessRefused("The beta group has not been picked yet.", 403, "not_started");
  }
  if (!isCohortWriter(w)) {
    throw new AccessRefused("This wallet is not in the current beta group.", 403, "not_selected");
  }
  if (!cohortOpen()) throw closedToNew();
  return "cohort";
}

const closedToNew = () =>
  new AccessRefused("The beta is closed to new positions for now. Open positions still settle as usual.", 403, "closed");

/** Where the signed-in wallet stands, for Early access to show. */
export type BetaState = "public" | "signin" | "team" | "eligible" | "closed" | "not_selected" | "not_started";

export function betaState(signedIn: string | null): BetaState {
  if (signedIn && isTestWriter(signedIn)) return "team";
  if (signedIn && isInternalWriter(signedIn)) return cohortOpen() ? "eligible" : "closed";
  if (!betaGated()) return "public";
  if (!signedIn) return "signin";
  if (cohortWriters().size === 0) return "not_started";
  if (!isCohortWriter(signedIn)) return "not_selected";
  return cohortOpen() ? "eligible" : "closed";
}

/** The desk pages open for a signed-in wallet on any of the lists, open or closed. */
export const deskOpenFor = (signedIn: string | null) =>
  !!signedIn && (isTestWriter(signedIn) || isCohortWriter(signedIn) || isInternalWriter(signedIn));
