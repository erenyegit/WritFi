import { NextRequest, NextResponse } from "next/server";

import { quoteFailure, quoteFor } from "@/lib/desk/gate";
import { getSpot } from "@/lib/desk/price";
import { parseQuoteParams } from "@/lib/desk/params";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

/**
 * This app's own maker, as a quote endpoint. It is the shape an external maker
 * implements to join the RFQ; writers should call /api/rfq instead. During the
 * beta it answers only a signed-in wallet asking for itself (see gate.ts).
 * `now` is this server's clock, for a device whose own clock is wrong to count
 * the quote's deadline by.
 * GET /api/quote?writer=0x..&isPut=true&strike=82500&qty=0.01&expiry=1790323200
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "quote"), 60)) {
    return NextResponse.json({ error: "Too many quote requests. Wait a moment." }, { status: 429 });
  }
  try {
    const params = parseQuoteParams(req.nextUrl.searchParams);
    const spot = await getSpot();
    const signed = await quoteFor(req, params, spot.usd, "quote");
    return NextResponse.json({ ...signed, now: Math.floor(Date.now() / 1000) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return quoteFailure(err, "Quoting is unavailable right now.");
  }
}
