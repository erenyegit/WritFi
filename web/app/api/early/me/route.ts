import { NextRequest, NextResponse } from "next/server";

import { errorResponse, noStore } from "@/lib/early/errors";
import { sessionAddress } from "@/lib/early/session";
import {
  finalWavePostId,
  followQuestOpen,
  getAccount,
  postQuestOpen,
  testnetQuestOpen,
  xConnectOpen,
} from "@/lib/early/store";
import { X_URL } from "@/lib/site";

export const dynamic = "force-dynamic";

/** The signed-in account, or { account: null }. */
export async function GET(req: NextRequest) {
  try {
    const address = sessionAddress(req);
    const account = address ? await getAccount(address) : null;
    const finalWave = finalWavePostId();
    return NextResponse.json(
      {
        account,
        testnetOpen: testnetQuestOpen(),
        followOpen: followQuestOpen(),
        postOpen: postQuestOpen(),
        xConnect: xConnectOpen(),
        finalWavePost: finalWave ? `${X_URL}/status/${finalWave}` : null,
      },
      { headers: noStore },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
