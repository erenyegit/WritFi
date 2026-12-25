import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isStopSender } from "@/lib/early/session";
import { settleFirstOptions } from "@/lib/early/store";
import { CheckRefused } from "@/lib/early/wpPending";

export const dynamic = "force-dynamic";

/**
 * The points watch's word that the chain is checked up to `through` (seconds)
 * and every finding up to there has been sent: { through, finalBlock, version }.
 * First positions waiting for that are settled, some at a time; the answer says
 * how many are left, and the watch asks again. Authorization: Bearer
 * EARLY_STOPS_TOKEN, as for the findings.
 */
export async function POST(req: NextRequest) {
  if (!allow(clientKey(req, "early-stops-checked"), 120)) return tooMany();
  try {
    if (!isStopSender(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    return NextResponse.json({ settled: await settleFirstOptions(await req.json().catch(() => null)) }, { headers: noStore });
  } catch (err) {
    if (err instanceof CheckRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
