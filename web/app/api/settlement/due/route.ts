import { NextRequest, NextResponse } from "next/server";

import { recentDue } from "@/lib/desk/keeper";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

/** Enough for several batches; the page asks again long before they are used up. */
const MAX_IDS = 300;

/**
 * Expired positions nobody has settled yet, by expiry, from the keeper's own
 * scan. The page used to read every position on the contract in each visitor's
 * browser, over a thousand requests by now.
 *
 * The ids are the newest of each expiry: the keeper goes from the oldest, so
 * someone settling by hand does not take the same ones. 503, never an empty
 * list, when the positions could not be read.
 *
 * GET /api/settlement/due
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "due"), 30)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429 });
  }
  // The keeper's own cutoff: its scan leaves out the first minute after a fixing
  // by itself, so the list fills when the Settle buttons appear (SETTLE_AFTER_SEC).
  const cutoff = Math.floor(Date.now() / 1000);
  // A shorter wait than the health check's: a page is waiting for this.
  const due = await recentDue(cutoff, 5_000);
  if (!due.groups) {
    if (due.error) console.error("[due]", due.error);
    return NextResponse.json({ error: "The expired positions could not be read just now." }, { status: 503 });
  }
  return NextResponse.json(
    {
      asOf: Math.floor(Date.now() / 1000) - (due.scan.last?.ageSec ?? 0),
      groups: due.groups.map((g) => ({ expiry: g.expiry, count: g.ids.length, ids: g.ids.slice(-MAX_IDS).map(String) })),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
