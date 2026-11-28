import { NextRequest, NextResponse } from "next/server";

import { betaGated, betaLimits, cohortOpen, isCohortWriter } from "@/lib/desk/access";
import { readBook } from "@/lib/desk/book";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { isTestWriter, publicShortTests, publicTestExpiryAt, testExpiryAt, testMaxQty } from "@/lib/desk/testMode";
import { sessionAddress } from "@/lib/early/session";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/** Headroom the quote keeps over the contract's minimum tenor (see quote.ts). */
const QUOTE_HEADROOM_SEC = 120;
/** The contract's minimum tenor today, if the chain cannot be read. */
const FALLBACK_MIN_TENOR_SEC = 20 * 60;

/**
 * Whether a wallet may open a short test position, the expiry it would be
 * quoted now, and until when that expiry can still be quoted. The team's and
 * the cohort's answers go to the signed-in wallet only, so this says nothing
 * about anyone else's wallet. Once the site is public the short test is the
 * same for every wallet, signed in or not, and is answered for any. The limits
 * themselves are held by the quote.
 * GET /api/test-mode            the signed-in wallet
 * GET /api/test-mode?writer=0x  the same, when the writer is that wallet (or anyone's, once public)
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
  // The signed-in wallet asking for itself; only it can be told it is the team's or the cohort's.
  const me = signedIn !== null && writer === signedIn ? signedIn : null;

  const tier =
    me && isTestWriter(me)
      ? ("team" as const)
      : !betaGated()
        ? publicShortTests()
          ? ("public" as const)
          : null
        : me && isCohortWriter(me) && cohortOpen()
          ? ("cohort" as const)
          : null;
  if (!tier) return NextResponse.json({ enabled: false }, { headers: noStore });

  const now = Math.floor(Date.now() / 1000);
  // The public's short tests fix on the shared quarter-hour slots; the team's and the cohort's on any minute.
  const expiry = tier === "public" ? publicTestExpiryAt(now) : testExpiryAt(now);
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
