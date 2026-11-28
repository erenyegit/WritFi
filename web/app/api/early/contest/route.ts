import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { EarlyError, errorResponse, forbidden, noStore, tooMany } from "@/lib/early/errors";
import { sameOrigin, sessionAddress } from "@/lib/early/session";
import { getAccount, submitContestEntry } from "@/lib/early/store";

export const dynamic = "force-dynamic";

/**
 * Sends the signed-in wallet's one entry to the X contest: { url }, the link to
 * its quote post, kept as sent. A second entry, from this wallet or this X
 * account, is refused; nothing is read from X (contest.ts). Answers with the
 * updated account.
 */
export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return forbidden();
  if (!allow(clientKey(req, "early-contest"), 20)) return tooMany();
  try {
    const address = sessionAddress(req);
    if (!address) throw new EarlyError("Sign in first.", 401);
    const body = ((await req.json().catch(() => null)) ?? {}) as { url?: unknown };
    await submitContestEntry(address, body.url);
    return NextResponse.json({ account: await getAccount(address) }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}
