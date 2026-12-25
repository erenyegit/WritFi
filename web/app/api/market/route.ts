import { NextResponse } from "next/server";

import { upcomingExpiries } from "@/lib/expiry";
import { holdLimits } from "@/lib/desk/access";
import { heldNeed, heldNotional } from "@/lib/desk/admission";
import { readBook } from "@/lib/desk/book";
import { deskConfig } from "@/lib/desk/config";
import { getSpot } from "@/lib/desk/price";
import { getVolSurface } from "@/lib/desk/marketVol";
import { priceOption, strikeLadder, YEAR_SEC } from "@/lib/desk/pricing";

export const dynamic = "force-dynamic";

/**
 * Everything a writer needs before asking for a firm price: spot, the listed
 * expiries and strikes, an indicative rate for every cell, and how much the
 * maker can currently back. Indicative means unsigned: the firm number comes
 * from /api/rfq for the exact size.
 */
export async function GET() {
  try {
    const [spot, book, surface] = await Promise.all([getSpot(), readBook().catch(() => null), getVolSurface()]);
    const now = Math.floor(Date.now() / 1000);
    const expiries = upcomingExpiries(now);

    const side = (isPut: boolean) => {
      const strikes = strikeLadder(isPut, spot.usd);
      const cells = expiries.map((e) =>
        strikes.map((k) => {
          const p = priceOption(isPut, spot.usd, k, (e - now) / YEAR_SEC, surface.iv(e, k, spot.usd, now));
          return {
            aprPct: round(p.aprPct, 2),
            premiumPerBtc: round(p.bidPerBtc, 2),
            probAssigned: round(p.probAssigned, 4),
            iv: round(p.iv, 4),
          };
        }),
      );
      return { strikes, cells };
    };

    const maker = book?.maker;
    const limits = book?.limits;
    // What a quote would really be refused beyond (admission.ts): the floors, the
    // put reserve and the quotes held right now are not on offer.
    const hold = holdLimits("public");
    const held = heldNeed(deskConfig.makerAddress, Date.now(), book?.blockTime);
    const btcRoom = (maker?.btcFree ?? 0n) - hold.floorBtc - held.btc;
    const usdcRoom = (maker?.usdcFree ?? 0n) - hold.floorUsdc - held.usdc;
    const units = (v: bigint, d: number) => Number(v > 0n ? v : 0n) / 10 ** d;
    return NextResponse.json(
      {
        spot: { usd: spot.usd, source: spot.source, at: spot.at },
        expiries,
        ivSource: surface.source,
        put: side(true),
        call: side(false),
        // What the maker can back right now, in BTC of size. A put reserves one
        // BTC per BTC; a covered call reserves the strike in USDC, so its limit
        // depends on the strike and is sent as cash for the client to divide.
        maker: maker
          ? {
              active: maker.active,
              putCapacityBtc: units(btcRoom, 8),
              callCapacityUsdc: units(usdcRoom - hold.putReserveUsdc, 6),
              // A put's premium is paid from USDC too, which only the floor limits.
              putPremiumUsdc: units(usdcRoom, 6),
              maxPremiumPerBtc: Number(maker.maxPremiumPerBtc) / 1e6,
            }
          : null,
        limits: limits
          ? {
              paused: limits.paused,
              minNotionalUsdc: Number(limits.minPositionNotional) / 1e6,
              maxNotionalUsdc: Number(limits.maxPositionNotional) / 1e6,
              openNotionalUsdc: Number(limits.totalOpenNotional + heldNotional(Date.now(), book?.blockTime)) / 1e6,
              maxTotalNotionalUsdc: Number(limits.maxTotalNotional) / 1e6,
              lotBtc: 0.0001,
            }
          : null,
      },
      { headers: { "Cache-Control": "public, s-maxage=5, stale-while-revalidate=10" } },
    );
  } catch (err) {
    // Upstream errors can carry provider URLs and request details; keep them in the logs.
    console.error("[market]", err);
    return NextResponse.json({ error: "Market data is unavailable right now." }, { status: 502 });
  }
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
