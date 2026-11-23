import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { isTestWriter, testExpiryAt, testMaxQty } from "@/lib/desk/testMode";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/**
 * Whether a wallet may open a short test position, and the expiry it would be
 * quoted now. The limits themselves are held by the quote.
 * GET /api/test-mode?writer=0x..
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "test-mode"), 60)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429, headers: noStore });
  }
  const writer = req.nextUrl.searchParams.get("writer") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(writer) || !isTestWriter(writer)) {
    return NextResponse.json({ enabled: false }, { headers: noStore });
  }
  return NextResponse.json(
    { enabled: true, expiry: testExpiryAt(Math.floor(Date.now() / 1000)), maxQtyBtc: Number(testMaxQty()) / 1e8 },
    { headers: noStore },
  );
}
