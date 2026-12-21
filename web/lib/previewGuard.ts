/**
 * The early-close preview must never fall back to the live contract.
 *
 * Which contract a build talks to comes from NEXT_PUBLIC_WRIT_DEPLOYMENT, and
 * unset means live. So a preview app whose variable went missing would quote,
 * read and settle against the live market. Two checks stop that:
 *  - on the server, at startup: Coolify names the app's address in
 *    COOLIFY_FQDN / COOLIFY_URL, and an earn-preview address with any other
 *    deployment refuses to start (lib/deployments.ts);
 *  - on every request: an earn-preview host on any other deployment answers
 *    503 (middleware.ts), whatever the environment says.
 *
 * No imports on purpose: the tests run this file directly.
 */

export const PREVIEW_DEPLOYMENT = "earn-preview";

/** True when something says this app is the preview but the build is not. */
export function previewMisbuilt(deploymentName: string, hints: readonly (string | null | undefined)[]): boolean {
  if (deploymentName === PREVIEW_DEPLOYMENT) return false;
  return hints.some((h) => typeof h === "string" && h.toLowerCase().includes(PREVIEW_DEPLOYMENT));
}

/** Writ Points and Early access paths, off on deployments that do not count Points. */
export function isPointsPath(pathname: string): boolean {
  return (
    pathname === "/beta" ||
    pathname === "/early" ||
    pathname.startsWith("/early/") ||
    pathname === "/api/early" ||
    pathname.startsWith("/api/early/") ||
    pathname === "/r" ||
    pathname.startsWith("/r/")
  );
}
