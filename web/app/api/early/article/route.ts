import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { sessionAddress } from "@/lib/early/session";
import { openArticle } from "@/lib/early/store";
import { ARTICLE_URL } from "@/lib/site";

export const dynamic = "force-dynamic";

/**
 * The article step's "Read article": notes that the signed-in account opened
 * the article, which shows the step's question, and goes on to it on X. The
 * note is how the step knows the link was used; it does not prove a reading.
 */
export async function GET(req: NextRequest) {
  const address = sessionAddress(req);
  if (address && allow(clientKey(req, "early-article"), 30)) {
    await openArticle(address).catch((err) =>
      console.error("[early] noting the article open failed:", err instanceof Error ? err.message : err),
    );
  }
  return NextResponse.redirect(ARTICLE_URL, 303);
}
