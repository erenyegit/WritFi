import { NextRequest, NextResponse } from "next/server";

import { betaLimits, betaState, cohortWriters } from "@/lib/desk/access";
import { recentDue } from "@/lib/desk/keeper";
import { pythSpotError } from "@/lib/desk/price";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { sessionAddress } from "@/lib/early/session";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/** A fixing this long past without settlement means settlement is running late. */
const LATE_AFTER_SEC = 10 * 60;
/** Whether any position is waiting for settlement long after its fixing, from the shared scan (keeper.ts recentDue). */
async function settlementLate(): Promise<boolean> {
  const view = await recentDue(Math.floor(Date.now() / 1000) - LATE_AFTER_SEC);
  if (!view.groups) throw new Error(view.error ?? "no positions scan");
  return view.groups.length > 0;
}

/**
 * Where the signed-in wallet stands in the beta, for Early access and the desk.
 * Reads the session cookie and the server's lists only, so it answers even
 * when the database is down; the service line says when prices or settlement
 * are not working as they should.
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "beta-status"), 120)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429, headers: noStore });
  }
  let signedIn: string | null = null;
  try {
    signedIn = sessionAddress(req);
  } catch {
    signedIn = null;
  }
  const state = betaState(signedIn);
  const limits = betaLimits();

  let settlement: "ok" | "late" | "unknown" = "ok";
  try {
    if (await settlementLate()) settlement = "late";
  } catch {
    settlement = "unknown";
  }
  return NextResponse.json(
    {
      state,
      wallet: signedIn,
      /** A beta group has been picked, so a signed-out visitor can be told to sign in to see theirs. */
      started: cohortWriters().size > 0,
      limits:
        state === "eligible" || state === "closed"
          ? { maxQtyBtc: Number(limits.maxQtySats) / 1e8, maxOpen: limits.maxOpen }
          : null,
      service: {
        /** Pyth also answers settlement; without it the desk prices from other sources but cannot settle. */
        pyth: pythSpotError() === null ? "ok" : "down",
        settlement,
      },
    },
    { headers: noStore },
  );
}
