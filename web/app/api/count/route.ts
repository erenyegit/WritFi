import { type NextRequest, NextResponse } from "next/server";

import { windowLimit } from "@/lib/countLimit";
import { clientKey } from "@/lib/desk/ratelimit";
import { getDb } from "@/lib/early/db";
import { forbidden, noStore, tooMany } from "@/lib/early/errors";
import { sameOrigin } from "@/lib/early/session";
import { counter, namesIn } from "@/lib/siteCounts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const counts = counter(async () => (await getDb()).query);
const allow = windowLimit(30);

/** One browser's daily visit (siteCounts.ts). Never waits for the database, and never says anything back. */
export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return forbidden();
  // The limit is the only use of the address, and not even it keeps the address (countLimit.ts).
  if (!allow(clientKey(req, "count"))) return tooMany();
  const text = await req.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text.length <= 200 ? JSON.parse(text) : null;
  } catch {
    // Not JSON: refused below.
  }
  const names = namesIn(body);
  if (!names) return NextResponse.json({ error: "Unknown request." }, { status: 400, headers: noStore });
  counts.add(names);
  return new NextResponse(null, { status: 204, headers: noStore });
}
