/**
 * Who this server quotes while the desk is in its controlled beta
 * (COMING_SOON=true).
 *
 * The contract stays permissionless: whoever holds a maker's signed quote for
 * their own wallet can write it, and anyone can settle. What this decides is
 * which requests this server signs, or passes on to the other makers in the
 * RFQ. During the beta that is only a wallet that is signed in (Sign-In with
 * Ethereum on Early access, the `writ_early` session) and asks for itself, and
 * that is on one of two lists:
 *
 * - TEST_WRITERS, the team and jury: short test expiries with strikes on either
 *   side of spot, as before.
 * - BETA_WRITERS, the cohort taken from a leaderboard snapshot: small positions
 *   out of the money, the short test expiry included, while BETA_STATUS=open.
 *
 * The beta link (BETA_CODE) still opens the pages for the team and jury, but it
 * gives no right to a quote: a link can be forwarded, a signature cannot.
 * Nothing here can hide a position or stop a settlement; closing the cohort only
 * stops new quotes.
 */

import { envNumber as num } from "./config";
import { isTestWriter } from "./testMode";

export type Tier = "team" | "cohort" | "public";

/** Why a quote is refused, for the page to pick its message and next step. */
export type AccessCode = "signin" | "wrong_wallet" | "not_selected" | "closed" | "not_started";

export class AccessRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: AccessCode,
  ) {
    super(message);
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

/** The cohort, as taken from the snapshot. Rank changes later do not touch it. */
export const cohortWriters = () => list(process.env.BETA_WRITERS);
export const isCohortWriter = (address: string) => cohortWriters().has(address.toLowerCase());
/** The snapshot's id, for the record (health, logs, the count). */
export const cohortId = () => process.env.BETA_COHORT?.trim() || null;
/** New beta positions only while this is "open"; anything else keeps them closed. */
export const cohortOpen = () => process.env.BETA_STATUS?.trim().toLowerCase() === "open";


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
    /**
     * Free USDC above the floor kept for put premiums: a call quote must leave
     * the floor plus this, a put only the floor. EARN_PUT_RESERVE_USDC, 0 by
     * default (no reserve: both sides share the room above the floor).
     */
    putReserveUsdc: BigInt(Math.round(num(process.env.EARN_PUT_RESERVE_USDC, 0, 0, 1e9) * 1e6)),
  };
}

/** The Earn page asks for two quotes at once: the board's ticket and the short test's. */
const PUBLIC_SLOTS = 2;

/**
 * The limits a held quote of this tier is checked against (admission.ts admit).
 * - cohort: the floors, the put reserve, the wallet limit and the wallet cap.
 * - public: the same without the wallet limit; past PUBLIC_SLOTS live quotes,
 *   or at the cap, a new question shares a nonce with an earlier one.
 * - team: only its calls are held, and only while a put reserve is set
 *   (teamCallHeld). They join the shared capacity and leave the USDC floor plus
 *   the reserve, so several live team calls cannot add up into the reserve. The
 *   team's other privileges stay: no BTC floor, no wallet limit or cap.
 */
export function holdLimits(tier: Tier) {
  const l = betaLimits();
  if (tier === "team") {
    return { floorUsdc: l.floorUsdc, floorBtc: 0n, putReserveUsdc: l.putReserveUsdc };
  }
  return {
    floorUsdc: l.floorUsdc,
    floorBtc: l.floorBtc,
    putReserveUsdc: l.putReserveUsdc,
    maxOpen: tier === "cohort" ? l.maxOpen : undefined,
    shareAfter: tier === "public" ? PUBLIC_SLOTS : undefined,
    walletCapUsdc: walletCapUsdc(),
  };
}

/**
 * Whether a team quote is held against the shared capacity: a call (anything
 * but isPut === true) while EARN_PUT_RESERVE_USDC is set. Team puts, and every
 * team quote without a reserve, are signed unheld as before.
 */
export const teamCallHeld = (isPut: unknown) => isPut !== true && betaLimits().putReserveUsdc > 0n;

/**
 * The most notional (strike x size), in USDC 1e6, one wallet may have in open
 * Earn positions plus quotes still able to land: EARN_WALLET_CAP_USDC, 2,000 by
 * default. It applies to every held quote, the cohort's and the public's; the
 * team's quotes are not held, so it does not apply to them.
 */
export const walletCapUsdc = () =>
  BigInt(Math.round(num(process.env.EARN_WALLET_CAP_USDC, 2_000, 1, 1e9) * 1e6));

/**
 * Which policy quotes `writer` for the session `signedIn` (the signed-in
 * wallet, lowercase, or null). Throws AccessRefused when the beta has no place
 * for this request.
 */
export function resolveTier(signedIn: string | null, writer: string): Tier {
  const w = writer.toLowerCase();
  const own = signedIn === w;
  if (own && isTestWriter(w)) return "team";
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
  if (!cohortOpen()) {
    throw new AccessRefused(
      "The beta is closed to new positions for now. Open positions still settle as usual.",
      403,
      "closed",
    );
  }
  return "cohort";
}

/** Where the signed-in wallet stands, for Early access to show. */
export type BetaState = "public" | "signin" | "team" | "eligible" | "closed" | "not_selected" | "not_started";

export function betaState(signedIn: string | null): BetaState {
  if (signedIn && isTestWriter(signedIn)) return "team";
  if (!betaGated()) return "public";
  if (!signedIn) return "signin";
  if (cohortWriters().size === 0) return "not_started";
  if (!isCohortWriter(signedIn)) return "not_selected";
  return cohortOpen() ? "eligible" : "closed";
}

/** The desk pages open for a signed-in wallet on either list, open or closed. */
export const deskOpenFor = (signedIn: string | null) =>
  !!signedIn && (isTestWriter(signedIn) || isCohortWriter(signedIn));
