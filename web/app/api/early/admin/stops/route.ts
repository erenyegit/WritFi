import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb, type Query } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isAdmin } from "@/lib/early/session";
import { exemptWallet, readDecision, releaseStops, reopenStops, StopRefused, walletStops, type Decision } from "@/lib/early/wpStop";

export const dynamic = "force-dynamic";

const ACTIONS: Record<string, (q: Query, d: Decision) => Promise<string[]>> = {
  release: releaseStops,
  reopen: reopenStops,
  exempt: (q, d) => exemptWallet(q, d, true),
  unexempt: (q, d) => exemptWallet(q, d, false),
};

/**
 * One wallet's stops (wpStop.ts): { address } reads them; { address, action,
 * by, note } releases them, takes a release back, exempts the wallet or ends
 * that, and answers with the record after it. Authorization: Bearer
 * EARLY_ADMIN_TOKEN. A POST in both cases, so no wallet is in a URL or a log.
 */
export async function POST(req: NextRequest) {
  if (!allow(clientKey(req, "early-stops-admin"), 60)) return tooMany();
  try {
    if (!isAdmin(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const db = await getDb();
    if (body.action !== undefined) {
      const act = Object.hasOwn(ACTIONS, String(body.action)) ? ACTIONS[String(body.action)] : null;
      if (!act) throw new StopRefused("Unknown action.");
      const decision = readDecision(body);
      await db.tx((q) => act(q, decision));
    }
    return NextResponse.json({ wallet: await walletStops(db.query, body.address) }, { headers: noStore });
  } catch (err) {
    if (err instanceof StopRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
