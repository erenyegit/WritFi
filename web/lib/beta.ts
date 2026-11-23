import { createHash, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";

/**
 * The beta link: /beta?code=<BETA_CODE> opens the desk pages in that browser
 * while the public site still shows them as coming soon. It only lifts the
 * page lock. What a wallet may be quoted is still the quote's call, so a
 * copied cookie gives nothing the API does not already allow.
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

/**
 * The desk pages say "Coming soon": pre-launch, unless this browser has the
 * beta link. While locked the cookie is always read, code or no code, so these
 * pages render per request: prerendered at build they would stay locked for a
 * beta tester too.
 */
export function deskLocked() {
  if (process.env.COMING_SOON !== "true") return false;
  const cookie = cookies().get(BETA_COOKIE)?.value;
  return !(betaReady() && cookie === betaToken());
}
