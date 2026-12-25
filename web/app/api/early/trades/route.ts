import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { EarlyError, errorResponse, forbidden, noStore, tooMany } from "@/lib/early/errors";
import { sameOrigin, sessionAddress } from "@/lib/early/session";
import { getAccount, syncTrades } from "@/lib/early/store";

export const dynamic = "force-dynamic";

/**
 * Counts the signed-in wallet's positions for Writ Points (store.ts,
 * syncTrades): right after the ticket opens one ({ tx }, the opening's hash,
 * whose OptionWritten log is checked), and when Early access opens. Answers
 * with the account and what this call added: in all, and position by position,
 * so the ticket can tell the new position's own WP from earlier positions
 * counted in the same call.
 */
export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return forbidden();
  if (!allow(clientKey(req, "early-trades"), 30)) return tooMany();
  try {
    const address = sessionAddress(req);
    if (!address) throw new EarlyError("Sign in first.", 401);
    const body = ((await req.json().catch(() => null)) ?? {}) as { tx?: unknown };
    const sync = await syncTrades(address, { tx: body.tx });
    return NextResponse.json(
      { account: await getAccount(address), added: { points: sync.points, positions: sync.added, capped: sync.capped, pending: sync.pending } },
      { headers: noStore },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
