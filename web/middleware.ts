import { NextResponse, type NextRequest } from "next/server";

import { deployment, deploymentName } from "./lib/deployments";
import { isPointsPath, previewMisbuilt } from "./lib/previewGuard";

/**
 * Two rules for every request.
 *
 * An earn-preview host served by a build for any other deployment answers 503:
 * a preview whose NEXT_PUBLIC_WRIT_DEPLOYMENT went missing would otherwise run
 * against the live contract (see lib/previewGuard.ts).
 *
 * Writ Points and Early access exist only where the deployment counts them.
 * On the early-close preview they are off: their pages and APIs answer 404, so
 * a preview position can never reach the Points store, and invite links and
 * the beta code link go nowhere. /api/beta/status stays: it is the desk's
 * service line (Pyth, settlement) and reads no Points data.
 */
export function middleware(req: NextRequest) {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (previewMisbuilt(deploymentName, [host, req.nextUrl.hostname])) {
    return new NextResponse("This preview is misconfigured: it was not built for the preview contract.", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (deployment.points || !isPointsPath(req.nextUrl.pathname)) return NextResponse.next();
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Writ Points are off on this deployment." }, { status: 404 });
  }
  return new NextResponse("Not found", { status: 404 });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png).*)"],
};
