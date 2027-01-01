import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { errorResponse, forbidden, noStore, tooMany } from "@/lib/early/errors";
import { sameOrigin, sessionAddress } from "@/lib/early/session";
import { weeklyRules } from "@/lib/early/weekly";
import { recordVisit } from "@/lib/early/weeklyStore";

export const dynamic = "force-dynamic";

/**
 * Portfolio showed a wallet its own positions: { address }, the wallet on
 * screen. It is noted for the wallet this browser is signed in with, and only
 * when that is the one on screen. The day is the server's.
 */
export async function POST(req: NextRequest) {
  if (!weeklyRules()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: noStore });
  if (!sameOrigin(req)) return forbidden();
  if (!allow(clientKey(req, "early-week-visit"), 30)) return tooMany();
  try {
    const address = sessionAddress(req);
    const body = ((await req.json().catch(() => null)) ?? {}) as { address?: unknown };
    const own = !!address && typeof body.address === "string" && body.address.toLowerCase() === address;
    const recorded = own && (await recordVisit((await getDb()).query, address));
    return NextResponse.json({ recorded }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}
