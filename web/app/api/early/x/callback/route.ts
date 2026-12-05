import { NextRequest, NextResponse } from "next/server";

import { clearXAuth, publicOrigin, readXAuth, sessionAddress } from "@/lib/early/session";
import { linkXFromCode, XLinkError } from "@/lib/early/store";
import { runXCheck } from "@/lib/early/xcheck";
import { redirectUri, safeMessage } from "@/lib/early/xoauth";

export const dynamic = "force-dynamic";

/**
 * X sends the browser back here. The state must match the one this browser
 * started with, for the wallet still signed in; then the account X confirms
 * is linked to that wallet, which also decides the wallet's referral, and the
 * sign-in is kept for the steps that read likes. A sign-in for a step (when no
 * kept one could be used) links nothing: it reads the like (an announcement then
 * looks for the repost and the reply, the Friday settlement step reads the
 * pasted reply) and, on the linked account, is kept too. The page shows the
 * outcome from ?x=.
 */
export async function GET(req: NextRequest) {
  const origin = publicOrigin(req);
  const finish = (x: string) => {
    const res = NextResponse.redirect(new URL(`/early?x=${x}#steps`, origin), 303);
    clearXAuth(res);
    return res;
  };
  const params = req.nextUrl.searchParams;
  const pending = readXAuth(req);
  // No matching start in this browser. Without a wallet session either, X came
  // back to a different browser or app than the one it started in (common on
  // phones); with one, the start is over ten minutes old. The page says which.
  if (!pending || params.get("state") !== pending.state) return finish(sessionAddress(req) ? "expired" : "elsewhere");
  if (sessionAddress(req) !== pending.address) return finish("signin");
  if (params.get("error")) return finish("denied");
  const code = params.get("code");
  if (!code) return finish("failed");

  try {
    const redirect = redirectUri(origin);
    if (pending.check) {
      const source = { code, verifier: pending.verifier, redirect };
      const outcome = await runXCheck({ ...pending, check: pending.check }, source);
      // A fresh sign-in is never "needx"; should it be, it is a failure, not a loop.
      return finish(outcome === "needx" ? "failed" : outcome);
    }
    const referral = await linkXFromCode(pending.address, code, pending.verifier, redirect);
    return finish(referral === "too_new" ? "young" : "connected");
  } catch (err) {
    if (err instanceof XLinkError) return finish(err.reason);
    console.error("[early] Sign in with X failed:", safeMessage(err));
    return finish("failed");
  }
}
