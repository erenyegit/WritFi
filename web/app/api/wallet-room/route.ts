import { NextRequest, NextResponse } from "next/server";

import { LimitsUnavailable, walletRoom } from "@/lib/desk/gate";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/**
 * Where a wallet stands against the Earn wallet cap (EARN_WALLET_CAP_USDC), for
 * the ticket to show its largest size before it asks for a quote. Everything it
 * reads is public on chain. See gate.ts walletRoom.
 * GET /api/wallet-room?writer=0x..
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "wallet-room"), 60)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429, headers: noStore });
  }
  const writer = req.nextUrl.searchParams.get("writer") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(writer)) {
    return NextResponse.json({ error: "writer must be an address" }, { status: 400, headers: noStore });
  }
  try {
    return NextResponse.json(await walletRoom(req, writer as `0x${string}`), { headers: noStore });
  } catch (err) {
    console.error("[wallet-room]", err instanceof LimitsUnavailable ? err.message : err);
    return NextResponse.json(
      { error: "We could not read this wallet's open positions just now." },
      { status: 503, headers: noStore },
    );
  }
}
