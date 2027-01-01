import { NextRequest, NextResponse } from "next/server";

import { deployment } from "@/lib/deployments";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isWeekSender } from "@/lib/early/session";
import { weeklyRules } from "@/lib/early/weekly";
import { readFeed, recordFeed, WeekRefused } from "@/lib/early/weeklyStore";

export const dynamic = "force-dynamic";

/**
 * Positions read from the chain by a job of its own (scripts/week-positions.mjs):
 * { chainId, contract, positions?: [{ id, writer, openedAt, expiry }], endings?:
 * [{ id, ended, endedAt }], from?, through? }. The last two say that everything
 * between them has been sent. Authorization: Bearer EARLY_WEEK_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!weeklyRules()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: noStore });
  if (!allow(clientKey(req, "early-week-positions"), 120)) return tooMany();
  try {
    if (!isWeekSender(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const contract = { chainId: deployment.chainId, address: deployment.core.toLowerCase() };
    const feed = readFeed(await req.json().catch(() => null), contract);
    const db = await getDb();
    return NextResponse.json(await db.tx((q) => recordFeed(q, contract, feed)), { headers: noStore });
  } catch (err) {
    if (err instanceof WeekRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
