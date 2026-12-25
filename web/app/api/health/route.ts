import { NextRequest, NextResponse } from "next/server";
import { formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { deployment } from "@/lib/deployments";
import { readBook } from "@/lib/desk/book";
import { publicClient, readPool } from "@/lib/desk/client";
import { deskConfig, resolveKeeperKey, usingDevKey } from "@/lib/desk/config";
import { betaGated, betaLimits, cohortId, cohortOpen, cohortWriters } from "@/lib/desk/access";
import { heldNeed, heldNotional, MAX_VIEW_AGE_S, outstanding } from "@/lib/desk/admission";
import { capacity, siteState, type Capacity, type Side } from "@/lib/desk/capacity";
import { heldQuotesFrom } from "@/lib/desk/gate";
import { keeperLastRun, recentDue } from "@/lib/desk/keeper";
import { getVolSurface, marketVolError } from "@/lib/desk/marketVol";
import { getSpot, pythDownSince, pythSpotError } from "@/lib/desk/price";
import { priceOption, strikeLadder, YEAR_SEC } from "@/lib/desk/pricing";
import { quoterAddress } from "@/lib/desk/quote";
import { allow, clientKey } from "@/lib/desk/ratelimit";
import { errorLine } from "@/lib/desk/rpcFallback";
import { upcomingExpiries } from "@/lib/expiry";

export const dynamic = "force-dynamic";

const settle = <T,>(p: Promise<T>) =>
  p.then((value) => ({ ok: true as const, value })).catch((e: unknown) => ({
    ok: false as const,
    error: errorLine(e),
  }));

/**
 * A position counts as overdue once the keeper should long since have settled
 * it, so the gap between a fixing and the next run never reads as an outage.
 * The default fits the daily 08:05 run; with the keeper every few minutes for
 * short test expiries, KEEPER_OVERDUE_MIN can be set lower so a stuck
 * settlement shows sooner.
 */
const overdueAfterSec = () => {
  const min = Number(process.env.KEEPER_OVERDUE_MIN);
  return (Number.isFinite(min) && min >= 2 && min <= 24 * 60 ? min : 30) * 60;
};
/** Pyth has refused or not answered for this long: an outage, not a timeout. */
const PYTH_DOWN_MS = 5 * 60_000;
const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
const usdcText = (v: bigint) => (Number(v) / 1e6).toFixed(2);
const btcText = (v: bigint) => (Number(v) / 1e8).toFixed(8);

const sideJson = (s: Side) => ({
  state: s.state,
  cellsOpen: s.cellsOpen,
  cells: s.cells,
  unquotable: s.unquotable,
  maxBtcEveryCell: btcText(s.maxQtyEveryCell),
  smallest: s.smallest
    ? { btc: btcText(s.smallest.qty), needsBtc: btcText(s.smallest.btc), needsUsdc: usdcText(s.smallest.usdc) }
    : null,
});

/**
 * One call that answers "can people trade and will positions settle?". It
 * returns 503 when the answer is no, so an uptime monitor can alert on status
 * alone. Each check reports on its own, and one failing never hides the rest.
 */
export async function GET(req: NextRequest) {
  // Every call reads the chain several times; a monitor needs one a minute.
  if (!allow(clientKey(req, "health"), 30)) {
    return NextResponse.json({ error: "Too many requests. Wait a moment." }, { status: 429 });
  }
  const keeperKey = resolveKeeperKey();
  const keeper = keeperKey ? privateKeyToAccount(keeperKey).address : null;

  const [spot, book, block, due, keeperBalance, quoter, surface] = await Promise.all([
    settle(getSpot()),
    settle(readBook()),
    settle(publicClient.getBlock()),
    // The newest positions scan young enough for this cutoff (keeper.ts recentDue): the keeper's
    // runs keep one, so a health call does not page through every position itself.
    recentDue(Math.floor(Date.now() / 1000) - overdueAfterSec()),
    keeper ? settle(publicClient.getBalance({ address: keeper })) : Promise.resolve(null),
    settle(Promise.resolve().then(() => quoterAddress())),
    getVolSurface(),
  ]);

  const maker = book.ok ? book.value.maker : null;
  const blockAge = block.ok ? Math.max(0, Math.floor(Date.now() / 1000) - Number(block.value.timestamp)) : null;

  // What quotes can still use: the listed Friday cells, priced as quotes are,
  // against the maker's room above the floors and the quotes held right now.
  // Unknown, not empty, when the book or the price cannot be read.
  const floors = betaLimits();
  // Judged at the book's block, so a quote that landed after it still counts (admission.ts heldNeed).
  const held = heldNeed(deskConfig.makerAddress, Date.now(), book.ok ? book.value.blockTime : undefined);
  const cap: Capacity = (() => {
    if (!book.ok) return capacity({ unknown: `maker book unreadable: ${book.error}` });
    if (!spot.ok) return capacity({ unknown: `no price: ${spot.error}` });
    try {
      const usd = spot.value.usd;
      const now = Math.floor(Date.now() / 1000);
      const lim = book.value.limits;
      // The board's cells that priceQuote would take now (its tenor bounds), priced as it prices them.
      const expiries = upcomingExpiries(now).filter(
        (e) => e >= now + Number(lim.minTenor) + 120 && e <= now + Number(lim.maxTenor),
      );
      const cells = (isPut: boolean) =>
        expiries.flatMap((e) =>
          strikeLadder(isPut, usd).map((k) => {
            const bidPerBtc = priceOption(isPut, usd, k, (e - now) / YEAR_SEC, surface.iv(e, k, usd, now)).bidPerBtc;
            if (!Number.isFinite(bidPerBtc)) throw new Error(`no price for ${isPut ? "put" : "call"} ${k}`);
            return { strike: BigInt(Math.round(k * 1e8)), bidPerBtc };
          }),
        );
      const halted = lim.paused ? "market paused" : !book.value.maker.active ? "maker inactive" : null;
      return capacity({
        usdcFree: book.value.maker.usdcFree,
        btcFree: book.value.maker.btcFree,
        floorUsdc: floors.floorUsdc,
        floorBtc: floors.floorBtc,
        putReserveUsdc: floors.putReserveUsdc,
        heldUsdc: held.usdc,
        heldBtc: held.btc,
        minNotional: lim.minPositionNotional,
        maxNotional: lim.maxPositionNotional,
        maxTotalNotional: lim.maxTotalNotional,
        // What held quotes may still open counts too, as a quote counts it (admission.ts).
        totalOpenNotional: lim.totalOpenNotional + heldNotional(Date.now(), book.value.blockTime),
        lot: deskConfig.lotSats,
        maxPremiumPerBtc: book.value.maker.maxPremiumPerBtc,
        halted,
        puts: cells(true),
        calls: cells(false),
      });
    } catch (e) {
      return capacity({ unknown: `capacity not computed: ${errorLine(e)}` });
    }
  })();
  const capKnown = cap.state === "known";
  const paused = book.ok ? book.value.limits.paused : null;
  const signerMatches = !!(maker && quoter.ok && maker.signer.toLowerCase() === quoter.value.toLowerCase());
  // Null, not zero, when no scan young enough could be had.
  const overdue = due.groups ? due.groups.reduce((n, g) => n + g.ids.length, 0) : null;
  const lowEth = keeperBalance && keeperBalance.ok ? keeperBalance.value < deskConfig.lowKeeperWei : null;

  const checks = {
    price: spot.ok
      ? { ok: true, source: spot.value.source, usd: Math.round(spot.value.usd) }
      : { ok: false, error: spot.error },
    // Rates still quote on the model when Deribit is unreachable; this says which.
    vol: { ok: true, source: surface.source, error: marketVolError() },
    // Settlement reads Pyth even when spot falls back to another source.
    // A single refusal is only reported; Pyth down for PYTH_DOWN_MS makes the site unhealthy,
    // because nothing can settle without it (spot goes on from Coinbase and shows nothing).
    pyth: { ok: pythSpotError() === null, error: pythSpotError(), downSince: iso(pythDownSince()) },
    // reads: requests per read endpoint since this process started (readPool.ts), for
    // how often a fallback was needed and how much of the metered budget went.
    // ok: the head is recent. A node that answers with an old one is as good as none: every held quote is refused then.
    chain: block.ok
      ? { ok: blockAge !== null && blockAge <= MAX_VIEW_AGE_S, block: block.value.number.toString(), ageSec: blockAge, reads: readPool.stats() }
      : { ok: false, error: block.error, reads: readPool.stats() },
    quoter: quoter.ok
      ? { ok: !usingDevKey() || process.env.NODE_ENV !== "production", address: quoter.value, devKey: usingDevKey() }
      : { ok: false, error: quoter.error },
    maker: maker
      ? {
          ok: maker.active && signerMatches && paused === false,
          active: maker.active,
          signerMatches,
          paused,
          usdcFree: (Number(maker.usdcFree) / 1e6).toFixed(2),
          btcFree: (Number(maker.btcFree) / 1e8).toFixed(8),
          // Measured above the floors: below them nothing is quoted anyway.
          lowUsdc: capKnown ? cap.roomUsdc < deskConfig.lowUsdc : null,
          lowBtc: capKnown ? cap.roomBtc < deskConfig.lowBtc : null,
        }
      : { ok: false, error: book.ok ? "no maker" : book.error },
    // What new positions can still open. Never changes the status code: a desk
    // at its floors is working, just full. See state below.
    capacity: capKnown
      ? {
          ok: cap.put.state === "unknown" || cap.call.state === "unknown" ? null : cap.put.state === "open" && cap.call.state === "open",
          roomUsdc: usdcText(cap.roomUsdc),
          roomBtc: btcText(cap.roomBtc),
          floors: { usdc: usdcText(floors.floorUsdc), btc: btcText(floors.floorBtc) },
          // USDC above the floor kept for put premiums; calls use only callRoomUsdc.
          putReserveUsdc: usdcText(floors.putReserveUsdc),
          callRoomUsdc: usdcText(cap.callRoomUsdc),
          held: { usdc: usdcText(held.usdc), btc: btcText(held.btc) },
          put: sideJson(cap.put),
          call: sideJson(cap.call),
          ...(cap.reason ? { reason: cap.reason } : {}),
        }
      : { ok: null, state: "unknown", reason: cap.reason },
    settlement: {
      // Nothing may be overdue, and the keeper must be able to pay for the next run.
      ok: overdue === 0 && lowEth === false,
      overdue,
      keeper,
      keeperEth: keeperBalance && keeperBalance.ok ? formatEther(keeperBalance.value) : null,
      lowEth,
      overdueAfterMin: overdueAfterSec() / 60,
      // The last run in this server process that could send, scheduled or not.
      lastRun: (() => {
        const run = keeperLastRun();
        return run ? { ...run, at: iso(run.at), finishedAt: iso(run.finishedAt) } : null;
      })(),
      // The scan overdue was judged on: its block and age, whether one is running, the last failure.
      scan: { source: due.source, maxAgeSec: due.maxAgeSec, ...due.scan },
      ...(due.error ? { error: due.error } : {}),
    },
    // For the record; the beta's state never makes the site unhealthy.
    beta: {
      gated: betaGated(),
      cohort: cohortId(),
      open: cohortOpen(),
      members: cohortWriters().size,
      // Cohort quotes in this process: wallets' live nonce slots and the quotes signed on them.
      held: outstanding(),
      // After a restart, held quotes (the cohort's, and the public's) wait until earlier quotes have run out.
      quotesFrom: new Date(heldQuotesFrom() * 1000).toISOString(),
    },
  };

  const down = pythDownSince();
  const pythOk = down === null || Date.now() - down < PYTH_DOWN_MS;
  const ok = pythOk && checks.price.ok && checks.chain.ok && checks.quoter.ok && checks.maker.ok && checks.settlement.ok;
  return NextResponse.json(
    {
      ok,
      // ok | limited | no_capacity | capacity_unknown | impaired (lib/desk/capacity.ts siteState).
      state: siteState(ok, cap),
      checks,
      deployment: { chainId: deployment.chainId, core: deployment.core, oracle: deployment.oracle, maker: deployment.maker },
    },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
