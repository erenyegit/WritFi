import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isAdmin } from "@/lib/early/session";
import { giftPoints } from "@/lib/early/store";

export const dynamic = "force-dynamic";

/**
 * A one-time gift of Writ Points to a list of wallets: { id, points, wallets,
 * apply }. Without apply: true it only previews who would get it. A wallet gets
 * each gift id once. Authorization: Bearer EARLY_ADMIN_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!allow(clientKey(req, "early-gift"), 20)) return tooMany();
  try {
    if (!isAdmin(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const plan = await giftPoints(body);
    return NextResponse.json({ plan, applied: body.apply === true }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}
