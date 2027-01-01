import { NextRequest, NextResponse } from "next/server";

import { errorResponse, noStore } from "@/lib/early/errors";
import { sessionAddress } from "@/lib/early/session";
import {
  contestState,
  finalWavePostId,
  fridayPostId,
  followQuestOpen,
  getAccount,
  postQuestOpen,
  settledPostId,
  testnetQuestOpen,
  weeklyFor,
  xConnectOpen,
} from "@/lib/early/store";
import { firstOptionWaits } from "@/lib/early/wpPending";
import { X_URL } from "@/lib/site";

export const dynamic = "force-dynamic";

/** The signed-in account, or { account: null }. */
export async function GET(req: NextRequest) {
  try {
    const address = sessionAddress(req);
    const account = address ? await getAccount(address) : null;
    const finalWave = finalWavePostId();
    const friday = fridayPostId();
    const settled = settledPostId();
    // The contest's settings live in the database: none while it is not reachable, which shows no contest.
    const contest = await contestState().catch(() => null);
    const weekly = await weeklyFor(address);
    return NextResponse.json(
      {
        account,
        testnetOpen: testnetQuestOpen(),
        firstOptionWaits: firstOptionWaits(),
        followOpen: followQuestOpen(),
        postOpen: postQuestOpen(),
        xConnect: xConnectOpen(),
        finalWavePost: finalWave ? `${X_URL}/status/${finalWave}` : null,
        fridayPost: friday ? `${X_URL}/status/${friday}` : null,
        settledPost: settled ? `${X_URL}/status/${settled}` : null,
        contest: contest?.post ? contest : null,
        ...(weekly ? { weekly } : {}),
      },
      { headers: noStore },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
