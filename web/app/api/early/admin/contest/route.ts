import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isAdmin } from "@/lib/early/session";
import { contestForAdmin, setContestForAdmin } from "@/lib/early/store";

export const dynamic = "force-dynamic";

/** The X contest's settings and every entry, with wallet and X account. Authorization: Bearer EARLY_ADMIN_TOKEN. */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "early-contest-admin"), 30)) return tooMany();
  try {
    if (!isAdmin(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    return NextResponse.json({ contest: await contestForAdmin() }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * Sets the challenge post ({ post }: a link to one of our posts, or empty to
 * hide the step) and the closing time ({ closesAt }, ISO), with no deploy.
 * Early access pages opened or reloaded after this show the change within ten
 * seconds; a page already open shows it on its next refresh, every 30 seconds
 * once signed in, otherwise when reloaded (store.ts, contestState).
 * Authorization: Bearer EARLY_ADMIN_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!allow(clientKey(req, "early-contest-admin"), 30)) return tooMany();
  try {
    if (!isAdmin(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const body = ((await req.json().catch(() => null)) ?? {}) as { post?: unknown; closesAt?: unknown };
    return NextResponse.json({ contest: await setContestForAdmin(body) }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}
