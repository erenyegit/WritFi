import { NextRequest, NextResponse } from "next/server";

import { betaGated, betaLimits, cohortOpen, isCohortWriter } from "@/lib/desk/access";
import { readBook } from "@/lib/desk/book";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { isTestWriter, testExpiryAt, testMaxQty } from "@/lib/desk/testMode";
import { sessionAddress } from "@/lib/early/session";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/** Headroom the quote keeps over the contract's minimum tenor (see quote.ts). */
const QUOTE_HEADROOM_SEC = 120;
/** The contract's minimum tenor today, if the chain cannot be read. */
const FALLBACK_MIN_TENOR_SEC = 20 * 60;

/**
 * Whether the signed-in wallet may open a short test position, the expiry it
 * would be quoted now, and until when that expiry can still be quoted. Only
 * the wallet that is signed in is answered for, so this says nothing about
 * anyone else's wallet. The limits themselves are held by the quote.
 * GET /api/test-mode            the signed-in wallet
 * GET /api/test-mode?writer=0x  the same, when the writer is that wallet
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "test-mode"), 60)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429, headers: noStore });
  }
  let signedIn: string | null = null;
  try {
    signedIn = sessionAddress(req);
  } catch {
    signedIn = null;
  }
  const writer = (req.nextUrl.searchParams.get("writer") ?? signedIn ?? "").toLowerCase();
  if (!signedIn || writer !== signedIn) return NextResponse.json({ enabled: false }, { headers: noStore });

  const tier = isTestWriter(signedIn)
    ? ("team" as const)
    : betaGated() && isCohortWriter(signedIn) && cohortOpen()
      ? ("cohort" as const)
      : null;
  if (!tier) return NextResponse.json({ enabled: false }, { headers: noStore });

  const now = Math.floor(Date.now() / 1000);
  const expiry = testExpiryAt(now);
  let minTenor = FALLBACK_MIN_TENOR_SEC;
  try {
    minTenor = Number((await readBook()).limits.minTenor);
  } catch {
    // keep the contract's current value
  }
  const maxSats = tier === "cohort" ? betaLimits().maxQtySats : testMaxQty();
  return NextResponse.json(
    {
      enabled: true,
      tier,
      expiry,
      /** After this, the expiry is too close to quote and the page offers a new one. */
      quoteUntil: expiry - minTenor - QUOTE_HEADROOM_SEC,
      maxQtyBtc: Number(maxSats) / 1e8,
      /** The team also gets strikes 1% in the money, to test assignment on purpose. */
      inTheMoney: tier === "team",
    },
    { headers: noStore },
  );
}
