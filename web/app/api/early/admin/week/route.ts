import { NextRequest, NextResponse } from "next/server";

import { allow, clientKey } from "@/lib/desk/ratelimit";
import { getDb, type Query } from "@/lib/early/db";
import { errorResponse, noStore, tooMany } from "@/lib/early/errors";
import { isAdmin } from "@/lib/early/session";
import { weeklyRules, weeklyTrouble } from "@/lib/early/weekly";
import { decideReview, decideWeek, listStanding, setTask, standingOf, weekRecord, WeekRefused } from "@/lib/early/weeklyStore";

export const dynamic = "force-dynamic";

type Body = Record<string, unknown>;

/** What a request is about, each in one transaction. Without `about` it reads. */
const ABOUT: Record<string, (q: Query, body: Body) => Promise<unknown>> = {
  week: decideWeek,
  task: setTask,
  list: listStanding,
  wallet: standingOf,
  review: decideReview,
};

/**
 * The weekly path for the team. { week?, mode?, after? } reads the weeks on
 * record, and one of them wallet by wallet. { about: "week", week, action:
 * approve | discard, by }, { about: "task", ... }, { about: "list", ... },
 * { about: "wallet", address, action?, ... } and { about: "review", week,
 * wallets, action: clear | refuse, by, note } are weeklyStore.ts's decideWeek,
 * setTask, listStanding, standingOf and decideReview. A POST in every case, so no wallet is
 * in a URL or a log. Authorization: Bearer EARLY_ADMIN_TOKEN.
 */
export async function POST(req: NextRequest) {
  if (!weeklyRules() && !weeklyTrouble()) return NextResponse.json({ error: "Not found." }, { status: 404, headers: noStore });
  if (!allow(clientKey(req, "early-week-admin"), 60)) return tooMany();
  try {
    if (!isAdmin(req)) return NextResponse.json({ error: "Wrong token." }, { status: 401, headers: noStore });
    const trouble = weeklyTrouble();
    if (trouble) throw new WeekRefused(trouble);
    const body = ((await req.json().catch(() => null)) ?? {}) as Body;
    const db = await getDb();
    let done: unknown = null;
    if (body.about !== undefined) {
      const act = Object.hasOwn(ABOUT, String(body.about)) ? ABOUT[String(body.about)] : null;
      if (!act) throw new WeekRefused("Unknown request.");
      done = (await db.tx((q) => act(q, body))) ?? null;
    }
    return NextResponse.json({ done, record: await weekRecord(db.query, body) }, { headers: noStore });
  } catch (err) {
    if (err instanceof WeekRefused) return NextResponse.json({ error: err.message }, { status: 400, headers: noStore });
    return errorResponse(err);
  }
}
