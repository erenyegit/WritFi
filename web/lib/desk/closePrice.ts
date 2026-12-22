/**
 * What it costs a writer to buy an open position back before expiry.
 *
 * The maker sells the option back, so it asks above fair value where it bid
 * below it at the write: the close spread is a share of the desk's opening
 * spread for the same strike and tenor (half by default), kept between a
 * floor and a cap. Closing takes risk off the maker's book rather than adding
 * it, which is why it is the smaller of the two spreads.
 *
 * Never below intrinsic value: a position already in the money costs at least
 * what it is worth at expiry at today's price, so nobody buys back for less
 * than the market would pay out. The amounts are USDC's own units (1e-6),
 * rounded up, never to the cent.
 *
 * A covered call may pay from its BTC collateral instead: the price converted
 * at the quoted BTC price, rounded up to a whole satoshi the way the contract
 * checks it. What leaves the collateral is then worth a little more than the
 * price, and the net counts what really left (`paidUsdc`), not the price.
 *
 * No imports on purpose: the tests run this file directly.
 */

export interface CloseParams {
  /** Share of the opening spread the close asks above fair value. */
  spreadFactor: number;
  /** Floor and cap on that close spread. */
  spreadMin: number;
  spreadMax: number;
  /** A fixed fee on top, USDC (1e6). 0 in the preview. */
  feeUsdc: bigint;
}

/**
 * Seconds of a close quote the wallet needs: its confirmation (10 to 20 s) and
 * the block. A quote is offered for sending only while at least this is left.
 */
export const CLOSE_SIGN_SEC = 20;

/**
 * How long, in ms from its arrival, a close quote can still be sent: its life
 * by the server's clock (deadline minus the server's now) less what the wallet
 * needs. The browser's own clock never enters, so a fast or slow clock cannot
 * make a fresh quote look expired.
 */
export function closeSendableMs(deadline: number, serverNow: number): number {
  return (deadline - serverNow - CLOSE_SIGN_SEC) * 1000;
}

export const DEFAULT_CLOSE_PARAMS: CloseParams = {
  spreadFactor: 0.5,
  spreadMin: 0.05,
  spreadMax: 0.15,
  feeUsdc: 0n,
};

/** The close spread for a strike and tenor, from the desk's opening spread there. */
export const closeSpread = (openSpread: number, p: CloseParams = DEFAULT_CLOSE_PARAMS) =>
  Math.min(p.spreadMax, Math.max(p.spreadMin, openSpread * p.spreadFactor));

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** USD (float) to USDC units (1e6), rounded up. A hair of float noise is not a unit. */
const usdcUp = (usd: number) => BigInt(Math.max(0, Math.ceil(usd * 1e6 - 1e-6)));

/** Mirror of the contract's conversion: BTC (1e8) for a USDC (1e6) price at a BTC price (1e8), rounded up. */
export const btcForUsdc = (costUsdc: bigint, btcPrice1e8: bigint) => ceilDiv(costUsdc * 10n ** 10n, btcPrice1e8);

/**
 * What satoshis taken from the collateral are worth in USDC (1e6) at a BTC
 * price (1e8), rounded up: a cost is never shown smaller than it was.
 */
export const usdcForBtc = (costBtc: bigint, btcPrice1e8: bigint) => ceilDiv(costBtc * btcPrice1e8, 10n ** 10n);

/**
 * What a close really costs the writer, USDC (1e6), and what that leaves of the
 * premium: the price when paid in USDC, the value of the satoshis taken when
 * paid in BTC. The quote, the panel and the closed position's record all take
 * both from here, so they cannot disagree.
 */
export function closeResult(premium: bigint, c: { payInBtc: boolean; costUsdc: bigint; costBtc: bigint; btcPrice: bigint }) {
  const paidUsdc = c.payInBtc ? usdcForBtc(c.costBtc, c.btcPrice) : c.costUsdc;
  return { paidUsdc, netUsdc: premium - paidUsdc };
}

export interface CloseInput {
  isPut: boolean;
  /** USD (1e8). */
  strike: bigint;
  /** BTC (1e8). */
  qty: bigint;
  /** USDC (1e6) for a put, BTC (1e8) for a call. */
  collateral: bigint;
  /** USDC (1e6) the writer was paid at the write. */
  premium: bigint;
  /** Spot, USD. */
  spotUsd: number;
  /** Fair value of one BTC of this option at spot, USD (Black-Scholes). */
  fairPerBtc: number;
  /** The desk's opening spread for this strike and tenor. */
  openSpread: number;
  /** A covered call paying from its BTC collateral. */
  payInBtc: boolean;
}

export type ClosePrice =
  | {
      ok: true;
      /** The price, USDC (1e6): what is paid in USDC, or converted to BTC. */
      costUsdc: bigint;
      /** BTC (1e8) taken from a call's collateral; 0 when paid in USDC. */
      costBtc: bigint;
      /** USD (1e8) per BTC the BTC amount was converted at; 0 when paid in USDC. */
      btcPrice: bigint;
      /** What the writer really pays, USDC (1e6): the price, or the value of the satoshis taken. */
      paidUsdc: bigint;
      /** Premium less what was really paid, USDC (1e6): what the writer keeps (or, below 0, loses). */
      netUsdc: bigint;
      /** USDC (1e6) for a put, BTC (1e8) for a call: what stops being locked. */
      collateralReleased: bigint;
      /** What reaches the wallet: the collateral less a price taken from it. */
      collateralReturned: bigint;
      fairUsd: number;
      spread: number;
      /** Intrinsic value at spot, USDC (1e6). */
      intrinsicUsdc: bigint;
    }
  | { ok: false; reason: string };

export function priceClose(i: CloseInput, p: CloseParams = DEFAULT_CLOSE_PARAMS): ClosePrice {
  if (i.isPut && i.payInBtc) return { ok: false, reason: "A put pays its close from its USDC collateral." };
  // The normal CDF in bs.ts is good to 1.5e-7, so a worthless option can come out
  // a hair below zero. That is a value of zero, not a missing price.
  if (!(i.spotUsd > 0) || !Number.isFinite(i.fairPerBtc) || i.fairPerBtc < -1e-6 * i.spotUsd) {
    return { ok: false, reason: "No price for this position right now." };
  }
  const spot1e8 = BigInt(Math.round(i.spotUsd * 1e8));
  // Exact intrinsic, in USDC units, rounded up like the notional.
  const inTheMoney = i.isPut ? i.strike - spot1e8 : spot1e8 - i.strike;
  const intrinsicUsdc = inTheMoney > 0n ? ceilDiv(inTheMoney * i.qty, 10n ** 10n) : 0n;

  const spread = closeSpread(i.openSpread, p);
  const fairUsd = (Math.max(i.fairPerBtc, 0) * Number(i.qty)) / 1e8;
  const asked = usdcUp(fairUsd * (1 + spread));
  let costUsdc = (asked > intrinsicUsdc ? asked : intrinsicUsdc) + p.feeUsdc;
  // The contract takes no zero price; a worthless option still costs one unit.
  if (costUsdc < 1n) costUsdc = 1n;

  let costBtc = 0n;
  let btcPrice = 0n;
  let collateralReturned = i.collateral;
  if (i.isPut) {
    if (costUsdc >= i.collateral) return { ok: false, reason: "This put cannot be bought back below its collateral." };
    collateralReturned = i.collateral - costUsdc;
  } else if (i.payInBtc) {
    btcPrice = spot1e8;
    costBtc = btcForUsdc(costUsdc, btcPrice);
    if (costBtc >= i.collateral) {
      return { ok: false, reason: "The price is more than the BTC collateral. Pay with USDC instead." };
    }
    collateralReturned = i.collateral - costBtc;
  }

  return {
    ok: true,
    costUsdc,
    costBtc,
    btcPrice,
    ...closeResult(i.premium, { payInBtc: i.payInBtc, costUsdc, costBtc, btcPrice }),
    collateralReleased: i.collateral,
    collateralReturned,
    fairUsd,
    spread,
    intrinsicUsdc,
  };
}
