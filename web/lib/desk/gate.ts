/**
 * The one check every quote path runs before anything is signed or asked of
 * another maker: who is asking (the session, see access.ts) and what they may
 * be quoted (assertListed). For the beta cohort and, once the site is public,
 * for everyone, it then prices the quote, holds it against the maker's book
 * (admission.ts), and signs it with the nonce admission picked. The capacity is
 * one pool for every held quote, so two writers are never quoted the same room;
 * the cohort's wallet limit is checked on top, the public has none. /api/quote
 * and /api/rfq both go through quoteFor, so the RFQ never fans out a request
 * this server would not sign itself.
 *
 * Held quotes come from this desk's maker only. The capacity rests on its book
 * and the wallet limit on its nonces; an outside maker's quote would carry a
 * nonce of its own, outside both. Outside makers (MAKER_ENDPOINTS) are asked
 * for the team's quotes only.
 *
 * Fails closed: when the chain cannot be read to check the book, or the process
 * has only just started, no held quote is made and the writer is told to try
 * again.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { coreAbi, PositionState } from "../abi";
import { sessionAddress } from "../early/session";
import { AccessRefused, betaLimits, resolveTier } from "./access";
import { AdmissionRefused, admit, noncesOf, release, StaleView, type View } from "./admission";
import { publicClient } from "./client";
import { deskConfig } from "./config";
import {
  assertListed,
  buildSignedQuote,
  priceQuote,
  QuoteError,
  randomNonce,
  signQuote,
  type QuoteRequest,
  type SignedQuote,
} from "./quote";
import { requestForQuote, type RfqResult } from "./rfq";

/** The chain could not be read to check the beta's limits, or not yet. */
export class LimitsUnavailable extends Error {}

/** When this process started, unix seconds. */
const startedAt = Math.floor(Date.now() / 1000 - process.uptime());
/** Difference allowed between this server's clock and the chain's. */
const CLOCK_SLACK_S = 5;

/**
 * Held quotes (the cohort's, and the public's once the site is public) wait
 * until the chain is past this time. Quotes signed before a restart are not in
 * this process's memory, so nothing here would count them; every one of them
 * runs out within one quote lifetime of the restart, the longer of the two
 * lifetimes (see config.ts).
 */
export const heldQuotesFrom = () =>
  startedAt + Math.max(deskConfig.quoteTtlSec, deskConfig.testQuoteTtlSec) + CLOCK_SLACK_S;

/** The signed-in wallet, or null. A deployment without SESSION_SECRET has no sessions. */
function signedIn(req: NextRequest): string | null {
  try {
    return sessionAddress(req);
  } catch {
    return null;
  }
}

const core = { abi: coreAbi, address: deskConfig.coreAddress } as const;

/**
 * Two tickets on one page ask at the same moment, and one read serves both. A
 * cached read is only older, which leaves more counted as held, never less.
 */
const VIEW_CACHE_MS = 3_000;
const viewCache = new Map<string, { at: number; value: Promise<View> }>();

function viewFor(writer: `0x${string}`, withPositions: boolean) {
  const key = `${writer}|${withPositions ? 1 : 0}`;
  const hit = viewCache.get(key);
  if (hit && Date.now() - hit.at < VIEW_CACHE_MS) return hit.value;
  if (viewCache.size > 5_000) viewCache.clear();
  const value = readView(writer, withPositions);
  viewCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (viewCache.get(key)?.value === value) viewCache.delete(key);
  });
  return value;
}

/**
 * What a check needs, all read at one block: its timestamp, the maker's free
 * book, which of the writer's slot nonces are used, and, for a wallet limit,
 * the writer's open positions. Without a wallet limit they are not read, so a
 * wallet with many positions costs no more to quote.
 */
async function readView(writer: `0x${string}`, withPositions: boolean): Promise<View> {
  const slots = noncesOf(writer);
  try {
    const block = await publicClient.getBlock();
    const blockNumber = block.number;
    const [[ids, maker], used] = await Promise.all([
      publicClient.multicall({
        allowFailure: false,
        blockNumber,
        contracts: [
          { ...core, functionName: "getWriterPositionIds", args: [writer] },
          { ...core, functionName: "makers", args: [deskConfig.makerAddress] },
        ],
      }),
      slots.length
        ? publicClient.multicall({
            allowFailure: false,
            blockNumber,
            contracts: slots.map((s) => ({
              ...core,
              functionName: "usedNonces" as const,
              args: [s.maker as `0x${string}`, s.nonce] as const,
            })),
          })
        : Promise.resolve([] as boolean[]),
    ]);
    const positions = withPositions && ids.length
      ? await publicClient.multicall({
          allowFailure: false,
          blockNumber,
          contracts: ids.map((id) => ({ ...core, functionName: "getPosition" as const, args: [id] as const })),
        })
      : [];
    return {
      at: Number(block.timestamp),
      makerUsdcFree: maker[1],
      makerBtcFree: maker[3],
      writerOpen: positions.filter((p) => p.state === PositionState.Open).length,
      used: new Set(slots.filter((_, i) => used[i]).map((s) => s.nonce)),
    };
  } catch (err) {
    throw new LimitsUnavailable(err instanceof Error ? err.message.split("\n")[0] : String(err));
  }
}

/**
 * A held quote, the cohort's or the public's: priced first, so the hold carries
 * the real premium; checked against the maker's capacity (and, for the cohort,
 * the wallet's limit) and held in one step; then signed with the nonce the
 * check picked.
 */
async function heldQuote(q: QuoteRequest, spot: number, tier: "cohort" | "public"): Promise<SignedQuote> {
  const writer = q.writer.toLowerCase() as `0x${string}`;
  const walletLimit = tier === "cohort";
  const [view, priced] = await Promise.allSettled([viewFor(writer, walletLimit), priceQuote(q, spot, undefined, tier)]);
  // A quote the maker would refuse anyway says why: that is the writer's next
  // step. Otherwise an unreadable chain is the reason, whatever else failed with it.
  if (priced.status === "rejected" && priced.reason instanceof QuoteError) throw priced.reason;
  if (view.status === "rejected") {
    throw view.reason instanceof LimitsUnavailable ? view.reason : new LimitsUnavailable(String(view.reason));
  }
  if (priced.status === "rejected") throw priced.reason;
  const from = heldQuotesFrom();
  if (view.value.at < from) {
    throw new LimitsUnavailable(
      `just started: the chain is at ${view.value.at}, held quotes from ${from}, once quotes signed before the restart have run out`,
    );
  }

  const { terms, makerNeed } = priced.value;
  const limits = betaLimits();
  const admitted = admit(
    {
      writer,
      maker: terms.maker,
      ticket: `${terms.isPut}|${terms.strike}|${terms.qty}|${terms.expiry}`,
      btc: makerNeed.btc,
      usdc: makerNeed.usdc,
      deadline: Number(terms.quoteDeadline),
    },
    view.value,
    // The floors keep room for the team and for assignment, for every held quote;
    // the wallet limit is the cohort's only. The public has none, by decision.
    { floorUsdc: limits.floorUsdc, floorBtc: limits.floorBtc, maxOpen: walletLimit ? limits.maxOpen : undefined },
    Date.now(),
    randomNonce,
  );
  try {
    return await signQuote(priced.value, admitted.nonce);
  } catch (err) {
    release(admitted.id);
    throw err;
  }
}

/**
 * The answer to a quote request on either route: refused; for the cohort and
 * the public, a quote held against this desk's maker's capacity (the cohort's
 * within its wallet limit too); for the team, this desk's quote, or on the RFQ
 * the best of every maker's.
 */
export async function quoteFor(
  req: NextRequest,
  q: QuoteRequest,
  spot: number,
  via: "quote" | "rfq",
): Promise<SignedQuote | RfqResult> {
  const tier = resolveTier(signedIn(req), q.writer);
  assertListed(q, spot, Math.floor(Date.now() / 1000), tier);
  if (tier === "cohort" || tier === "public") {
    const signed = await heldQuote(q, spot, tier);
    return via === "rfq" ? { ...signed, competingBids: 1, makersAsked: 1 } : signed;
  }
  return via === "rfq" ? requestForQuote(q, spot, tier) : buildSignedQuote(q, spot, undefined, tier);
}

const noStore = { "Cache-Control": "no-store" };

/**
 * The answer for a refused or failed quote, the same on both quote paths. The
 * `code` lets the page pick its next step without parsing the message.
 */
export function quoteFailure(err: unknown, fallback: string) {
  if (err instanceof AccessRefused) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status, headers: noStore });
  }
  if (err instanceof AdmissionRefused) {
    return NextResponse.json({ error: err.message, code: err.reason }, { status: 409, headers: noStore });
  }
  if (err instanceof LimitsUnavailable || err instanceof StaleView) {
    console.error("[gate] limits unavailable:", err.message);
    return NextResponse.json(
      { error: "We could not check the desk's capacity just now. Try again in a moment.", code: "limits_unavailable" },
      { status: 503, headers: noStore },
    );
  }
  if (err instanceof QuoteError) {
    return NextResponse.json({ error: err.message }, { status: err.status, headers: noStore });
  }
  console.error("[quote]", err);
  return NextResponse.json({ error: fallback }, { status: 503, headers: noStore });
}
