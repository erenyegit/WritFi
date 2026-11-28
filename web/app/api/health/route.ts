import { NextRequest, NextResponse } from "next/server";
import { formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { deployment } from "@/lib/deployments";
import { readBook } from "@/lib/desk/book";
import { publicClient } from "@/lib/desk/client";
import { deskConfig, resolveKeeperKey, usingDevKey } from "@/lib/desk/config";
import { betaGated, cohortId, cohortOpen, cohortWriters, internalWriters } from "@/lib/desk/access";
import { outstanding } from "@/lib/desk/admission";
import { cohortQuotesFrom } from "@/lib/desk/gate";
import { findDue, keeperLastRun } from "@/lib/desk/keeper";
import { getVolSurface, marketVolError } from "@/lib/desk/marketVol";
import { getSpot, pythSpotError } from "@/lib/desk/price";
import { quoterAddress } from "@/lib/desk/quote";
import { allow, clientKey } from "@/lib/desk/ratelimit";

export const dynamic = "force-dynamic";

const settle = <T,>(p: Promise<T>) =>
  p.then((value) => ({ ok: true as const, value })).catch((e: unknown) => ({
    ok: false as const,
    error: e instanceof Error ? e.message.split("\n")[0] : String(e),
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
const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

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
    settle(publicClient.getBlockNumber()),
    settle(findDue(Math.floor(Date.now() / 1000) - overdueAfterSec())),
    keeper ? settle(publicClient.getBalance({ address: keeper })) : Promise.resolve(null),
    settle(Promise.resolve().then(() => quoterAddress())),
    getVolSurface(),
  ]);

  const maker = book.ok ? book.value.maker : null;
  const paused = book.ok ? book.value.limits.paused : null;
  const signerMatches = !!(maker && quoter.ok && maker.signer.toLowerCase() === quoter.value.toLowerCase());
  const overdue = due.ok ? due.value.groups.reduce((n, g) => n + g.ids.length, 0) : null;
  const lowEth = keeperBalance && keeperBalance.ok ? keeperBalance.value < deskConfig.lowKeeperWei : null;

  const checks = {
    price: spot.ok
      ? { ok: true, source: spot.value.source, usd: Math.round(spot.value.usd) }
      : { ok: false, error: spot.error },
    // Rates still quote on the model when Deribit is unreachable; this says which.
    vol: { ok: true, source: surface.source, error: marketVolError() },
    // Settlement reads Pyth even when spot falls back to another source.
    pyth: { ok: pythSpotError() === null, error: pythSpotError() },
    chain: block.ok ? { ok: true, block: block.value.toString() } : { ok: false, error: block.error },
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
          lowUsdc: maker.usdcFree < deskConfig.lowUsdc,
          lowBtc: maker.btcFree < deskConfig.lowBtc,
        }
      : { ok: false, error: book.ok ? "no maker" : book.error },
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
      ...(due.ok ? {} : { error: due.error }),
    },
    // For the record; the beta's state never makes the site unhealthy.
    beta: {
      gated: betaGated(),
      cohort: cohortId(),
      open: cohortOpen(),
      members: cohortWriters().size,
      // Our own test wallets (INTERNAL_WRITERS), quoted like the cohort and never counted with it.
      internal: internalWriters().size,
      // Cohort quotes in this process: wallets' live nonce slots and the quotes signed on them.
      held: outstanding(),
      // After a restart, cohort quotes wait until earlier quotes have run out.
      quotesFrom: new Date(cohortQuotesFrom() * 1000).toISOString(),
    },
  };

  const ok = checks.price.ok && checks.chain.ok && checks.quoter.ok && checks.maker.ok && checks.settlement.ok;
  return NextResponse.json(
    {
      ok,
      checks,
      deployment: { chainId: deployment.chainId, core: deployment.core, oracle: deployment.oracle, maker: deployment.maker },
    },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
