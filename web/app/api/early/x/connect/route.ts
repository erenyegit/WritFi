import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { isAnnouncementId, isXCheck } from "@/lib/early/quests";
import { publicOrigin, rememberXAuth, sessionAddress } from "@/lib/early/session";
import { replyIdFrom } from "@/lib/early/replyQuest";
import { articleAnswerRight, finalWavePostId, fridayPostId, settledPostId } from "@/lib/early/store";
import { authorizeUrl, newState, newVerifier, redirectUri, xConnectReady } from "@/lib/early/xoauth";

export const dynamic = "force-dynamic";

/**
 * Starts Sign in with X for the signed-in wallet: remembers who asked, then
 * sends the browser to X. X sends it back to /api/early/x/callback. With
 * ?check=like it checks the like step instead of linking an account, with
 * ?check=article&answer= the article step, whose answer goes along with it, and
 * with ?check=announce&step= an announcement step (its like here, its repost
 * and reply found when X sends the person back). Without a step, announce is
 * the beta announcement. With ?check=reply&reply= the Friday settlement step:
 * the reply's link goes along, and the like and the reply are checked when X
 * sends the person back. With ?check=settled the December settlements step:
 * only its like is read.
 */
export async function GET(req: NextRequest) {
  const origin = publicOrigin(req);
  const back = (x: string) => NextResponse.redirect(new URL(`/early?x=${x}#steps`, origin), 303);
  if (!allow(clientKey(req, "early-x"), 60)) return back("busy");
  if (!xConnectReady()) return back("off");
  const address = sessionAddress(req);
  if (!address) return back("signin");

  const params = req.nextUrl.searchParams;
  const kind = params.get("check");
  const check = isXCheck(kind) ? kind : undefined;
  const answer = check === "article" ? (params.get("answer") ?? "").slice(0, 8) : undefined;
  // The page checks the answer first; a wrong one here does not send anyone to X.
  if (check === "article" && !articleAnswerRight(answer)) return back("articlewrong");
  const step = check === "announce" ? (params.get("step") ?? "beta_announcement") : undefined;
  if (step !== undefined && !isAnnouncementId(step)) return back("failed");
  // The final wave's step is closed until its post is set; nobody is sent to X for it before then.
  if (step === "final_wave" && !finalWavePostId()) return back("off");
  // The Friday step: its post must be set, and the pasted link must be a post link; nobody is sent to X otherwise.
  const reply = check === "reply" ? replyIdFrom(params.get("reply") ?? "") : undefined;
  if (check === "reply" && !fridayPostId()) return back("off");
  if (check === "reply" && !reply) return back("replybad");
  // The December settlements step is closed until its post is set; nobody is sent to X for it before then.
  if (check === "settled" && !settledPostId()) return back("off");

  const state = newState();
  const verifier = newVerifier();
  const res = NextResponse.redirect(authorizeUrl(state, verifier, redirectUri(origin), check), 303);
  rememberXAuth(res, { state, verifier, address, check, answer, step, reply: reply ?? undefined });
  return res;
}
