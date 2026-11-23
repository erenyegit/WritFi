import { NextRequest, NextResponse } from "next/server";

import { BETA_COOKIE, betaToken, isBetaCode } from "@/lib/beta";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { publicOrigin } from "@/lib/early/session";

export const dynamic = "force-dynamic";

/**
 * The link sent to beta testers: /beta?code=<BETA_CODE>. With the right code
 * this browser sees the desk pages for 30 days and lands on Earn; with any
 * other it is sent home as if there were no beta.
 */
export async function GET(req: NextRequest) {
  const origin = publicOrigin(req);
  const ok = allow(clientKey(req, "beta"), 20) && isBetaCode(req.nextUrl.searchParams.get("code"));
  if (!ok) return NextResponse.redirect(new URL("/", origin), 303);
  const res = NextResponse.redirect(new URL("/earn", origin), 303);
  res.cookies.set(BETA_COOKIE, betaToken(), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: process.env.NODE_ENV === "production",
    maxAge: 30 * 86_400,
  });
  return res;
}
