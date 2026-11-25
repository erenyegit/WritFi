import { createHash, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";

import { deskOpenFor } from "./desk/access";
import { SESSION_COOKIE_NAME, verifySession } from "./early/session";

/**
 * The beta link: /beta?code=<BETA_CODE> opens the desk pages in that browser
 * while the public site still shows them as coming soon. It only lifts the
 * page lock, for the team and jury. What a wallet may be quoted is the quote's
 * call (see desk/access.ts), so a copied link or cookie gives no right to trade.
 */

export const BETA_COOKIE = "writ_beta";

const code = () => process.env.BETA_CODE ?? "";

/** Off unless BETA_CODE is set, and long enough not to be guessed. */
const betaReady = () => code().length >= 16;

/** What the cookie holds: derived from the code, so a new code closes every old link. */
export const betaToken = () => createHash("sha256").update(`writ-beta:${code()}`).digest("base64url");

export function isBetaCode(given: string | null) {
  if (!betaReady() || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(code()).digest();
  return timingSafeEqual(a, b);
}

/** The wallet signed in on Early access in this browser, or null. */
function signedInWallet(): string | null {
  try {
    return verifySession(cookies().get(SESSION_COOKIE_NAME)?.value);
  } catch {
    return null; // no SESSION_SECRET on this deployment: nobody is signed in
  }
}

/**
 * The desk pages say "Coming soon": pre-launch, unless this browser has the
 * beta link or is signed in as a wallet on the team or beta list. A closed
 * beta keeps the pages open, so positions stay in view and can be settled.
 * While locked the cookies are always read, so these pages render per
 * request: prerendered at build they would stay locked for a beta tester too.
 */
export function deskLocked() {
  if (process.env.COMING_SOON !== "true") return false;
  const cookie = cookies().get(BETA_COOKIE)?.value;
  const wallet = signedInWallet();
  if (betaReady() && cookie === betaToken()) return false;
  return !deskOpenFor(wallet);
}
