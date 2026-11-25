import { NextRequest, NextResponse } from "next/server";

import { betaLimits, betaState, cohortWriters } from "@/lib/desk/access";
import { findDue } from "@/lib/desk/keeper";
import { pythSpotError } from "@/lib/desk/price";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { sessionAddress } from "@/lib/early/session";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

/** A fixing this long past without settlement means settlement is running late. */
const LATE_AFTER_SEC = 10 * 60;
const LATE_CACHE_MS = 60_000;
let late: { at: number; value: Promise<boolean> } | null = null;

/** Whether any position is waiting for settlement long after its fixing; one chain scan a minute. */
function settlementLate(): Promise<boolean> {
  if (!late || Date.now() - late.at > LATE_CACHE_MS) {
    const value = findDue(Math.floor(Date.now() / 1000) - LATE_AFTER_SEC).then((d) => d.groups.length > 0);
    late = { at: Date.now(), value };
    value.catch(() => {
      if (late?.value === value) late = null;
    });
  }
  return late.value;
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
