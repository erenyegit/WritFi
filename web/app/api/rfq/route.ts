import { NextRequest, NextResponse } from "next/server";

import { quoteFailure, quoteFor } from "@/lib/desk/gate";
import { getSpot } from "@/lib/desk/price";
import { parseQuoteParams } from "@/lib/desk/params";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

/**
 * Ask every registered maker for a price and return the best valid one. The
 * gate runs first, so a request this server would refuse is never put to an
 * outside maker either; a beta cohort wallet is quoted by this desk's maker
 * only (see gate.ts).
 * `now` is this server's clock, for a device whose own clock is wrong to count
 * the quote's deadline by.
 * GET /api/rfq?writer=0x..&isPut=true&strike=82500&qty=0.01&expiry=1790323200
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "rfq"), 60)) {
    return NextResponse.json({ error: "Too many quote requests. Wait a moment." }, { status: 429 });
  }
  try {
    const params = parseQuoteParams(req.nextUrl.searchParams);
    const spot = await getSpot();
    const result = await quoteFor(req, params, spot.usd, "rfq");
    return NextResponse.json({ ...result, now: Math.floor(Date.now() / 1000) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return quoteFailure(err, "No maker could quote this right now.");
  }
}
