import { type NextRequest, NextResponse } from "next/server";

import { deployment } from "@/lib/deployments";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { errorLine } from "@/lib/desk/rpcFallback";
import { getDb } from "@/lib/early/db";
import { readBook, settlementReader } from "@/lib/settlementBook";
import { settlementChain } from "@/lib/settlementChain";
import type { SettlementBook } from "@/lib/settlements";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** When Earn's contract went on the chain (deployment.deployBlock). */
const FIRST_TIME = Date.UTC(2026, 8, 24) / 1000;
const READ_EVERY_MS = 20_000;
/** How long a visitor waits for the newest blocks before getting what is there. */
const WAIT_MS = 2_500;

const reader = settlementReader(settlementChain, getDb, { firstBlock: Number(deployment.deployBlock) });
let startedAt = 0;
let shared: { at: number; book: Promise<SettlementBook | null> } | null = null;

/** The records every visitor shares, read from the database at most every five seconds. */
function book(): Promise<SettlementBook | null> {
  if (!shared || Date.now() - shared.at > 5_000) {
    const read = getDb().then(({ query }) => readBook(query, FIRST_TIME, Math.floor(Date.now() / 1000)));
    shared = { at: Date.now(), book: read };
    read.catch(() => (shared = null));
  }
  return shared.book;
}

/**
 * Earn's weekly expiries: positions opened and settled, the price, and when the
 * last one settled. A request may start the reading of new blocks, at most one
 * reading at a time; it never waits long for it.
 *
 * GET /api/settlements
 */
export async function GET(req: NextRequest) {
  if (!allow(clientKey(req, "settlements"), 30)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429 });
  }
  try {
    if (Date.now() - startedAt > READ_EVERY_MS) {
      startedAt = Date.now();
      const run = reader.run().catch((err: unknown) => console.error("[settlements]", errorLine(err)));
      await Promise.race([run, new Promise((r) => setTimeout(r, WAIT_MS))]);
    }
    const now = await book();
    if (now) return NextResponse.json(now, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[settlements]", errorLine(err));
  }
  return NextResponse.json({ error: "The settlement records could not be read just now." }, { status: 503, headers: { "Cache-Control": "no-store" } });
}
