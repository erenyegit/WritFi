import { NextRequest, NextResponse } from "next/server";

import { buildCloseQuote, CloseError } from "@/lib/desk/close";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

/**
 * A signed price to buy one open position back before expiry.
 * GET /api/close-quote?id=12&writer=0x..&pay=usdc|btc
 * `pay=btc` is for a covered call paying from its BTC collateral; a put always
 * pays from its USDC collateral. A refusal answers { error, code, window? }.
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "close-quote"), 60)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment.", code: "busy" }, { status: 429 });
  }
  const sp = req.nextUrl.searchParams;
  const id = sp.get("id") ?? "";
  const writer = sp.get("writer") ?? "";
  const pay = sp.get("pay") ?? "usdc";
  if (!/^\d{1,20}$/.test(id) || !/^0x[0-9a-fA-F]{40}$/.test(writer) || (pay !== "usdc" && pay !== "btc")) {
    return NextResponse.json({ error: "id, writer and pay (usdc or btc) are required.", code: "bad_request" }, { status: 400 });
  }
  try {
    const signed = await buildCloseQuote({ id: BigInt(id), writer: writer as `0x${string}`, payInBtc: pay === "btc" });
    return NextResponse.json(signed, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof CloseError) {
      return NextResponse.json(
        { error: err.message, code: err.code, window: err.window },
        { status: err.status, headers: { "Cache-Control": "no-store" } },
      );
    }
    console.error("[close-quote]", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "The maker cannot quote a close right now. Try again in a moment.", code: "unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
