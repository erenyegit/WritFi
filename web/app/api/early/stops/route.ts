import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isStopSender } from "@/lib/early/session";
import { readStops, recordStops, StopRefused } from "@/lib/early/wpStop";

export const dynamic = "force-dynamic";

/**
 * The points watch's findings: { stops: [...], apply }. Each is recorded once
 * with its reason (wpStop.ts); without apply: true nothing is written and the
 * answer says what would be. Authorization: Bearer EARLY_STOPS_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!allow(clientKey(req, "early-stops"), 120)) return tooMany();
  try {
    if (!isStopSender(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const stops = readStops(body);
    const apply = body.apply === true;
    const db = await getDb();
    let report = null;
    try {
      await db.tx(async (q) => {
        report = await recordStops(q, stops);
        if (!apply) throw new Preview();
      });
    } catch (err) {
      if (!(err instanceof Preview)) throw err;
    }
    return NextResponse.json({ report, applied: apply }, { headers: noStore });
  } catch (err) {
    if (err instanceof StopRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}

/** Rolls a preview back: it counts exactly what applying would, and leaves nothing. */
class Preview extends Error {}
