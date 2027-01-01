import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isWeekSender } from "@/lib/early/session";
import { weeklyRules } from "@/lib/early/weekly";
import { recordCheck, WeekRefused } from "@/lib/early/weeklyStore";

export const dynamic = "force-dynamic";

/**
 * A week's check, done elsewhere: { week, hits: [{ address, code }], done }. It
 * can only keep a week's WP waiting for a person, never add any (weeklyStore.ts,
 * recordCheck). Authorization: Bearer EARLY_WEEK_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!weeklyRules()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: noStore });
  if (!allow(clientKey(req, "early-week-check"), 60)) return tooMany();
  try {
    if (!isWeekSender(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const db = await getDb();
    return NextResponse.json(await db.tx((q) => recordCheck(q, body)), { headers: noStore });
  } catch (err) {
    if (err instanceof WeekRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
