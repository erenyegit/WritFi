import { NextRequest, NextResponse } from "next/server";

import { deployment } from "@/lib/deployments";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isWeekSender } from "@/lib/early/session";
import { weeklyRules, weeklyTrouble } from "@/lib/early/weekly";
import { finalise, WeekRefused } from "@/lib/early/weeklyStore";

export const dynamic = "force-dynamic";

/**
 * Moves the weekly path on: works out the week that is over, and pays what is
 * approved, some at a time (weeklyStore.ts, finalise). { apply, week? }: without
 * apply: true it only says what it would do. Ask again while `pay.left` is not 0.
 * Authorization: Bearer EARLY_WEEK_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!weeklyRules() && !weeklyTrouble()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: noStore });
  if (!allow(clientKey(req, "early-week-finalise"), 60)) return tooMany();
  try {
    if (!isWeekSender(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const contract = { chainId: deployment.chainId, address: deployment.core.toLowerCase() };
    return NextResponse.json({ report: await finalise(await getDb(), contract, body) }, { headers: noStore });
  } catch (err) {
    if (err instanceof WeekRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
