/**
 * Early close: this desk's maker quotes the price to buy one of its open
 * positions back, and signs it (WritOptions v3 `CloseQuote`).
 *
 * A close takes nothing from the maker's book (it frees the reserve and pays
 * the maker), so unlike a write it is not held against capacity or put to an
 * RFQ: only the maker the position was written against can take it back.
 *
 * Every reason the contract would refuse is checked first and answered with a
 * code and a sentence the writer can act on, with the window's times when the
 * close is early or late.
 */

import { privateKeyToAccount } from "viem/accounts";

import { coreAbi, PositionState, type OnchainPosition } from "../abi";
import { deployment } from "../deployments";
import { bsCall, bsPut } from "./bs";
import { publicClient } from "./client";
import { CLOSE_SIGN_SEC, DEFAULT_CLOSE_PARAMS, priceClose, type CloseParams } from "./closePrice";
import { deskConfig, resolveQuoterKey } from "./config";
import { getVolSurface } from "./marketVol";
import { getSpot } from "./price";
import { YEAR_SEC } from "./pricing";
import { quoteDomain, randomNonce } from "./quote";
import { deskSpread } from "./surface";

export type CloseRefusal =
  | "unsupported"
  | "not_found"
  | "not_writer"
  | "not_open"
  | "paused"
  | "not_offered"
  | "other_maker"
  | "not_yet"
  | "ended"
  | "bad_payment"
  | "no_price";

export class CloseError extends Error {
  constructor(
    public code: CloseRefusal,
    message: string,
    public status = 409,
    public window?: { opensAt: number; endsAt: number },
  ) {
    super(message);
  }
}

/** Must match CLOSE_QUOTE_TYPEHASH in WritOptions.sol field for field. */
export const closeQuoteTypes = {
  CloseQuote: [
    { name: "positionId", type: "uint256" },
    { name: "writer", type: "address" },
    { name: "maker", type: "address" },
    { name: "payInBtc", type: "bool" },
    { name: "costUsdc", type: "uint128" },
    { name: "costBtc", type: "uint64" },
    { name: "btcPrice", type: "uint64" },
    { name: "quoteDeadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

const env = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && process.env[k] !== "" && process.env[k] !== undefined ? v : d;
};

export function closeParams(): CloseParams {
  return {
    spreadFactor: env("CLOSE_SPREAD_FACTOR", DEFAULT_CLOSE_PARAMS.spreadFactor),
    spreadMin: env("CLOSE_SPREAD_MIN", DEFAULT_CLOSE_PARAMS.spreadMin),
    spreadMax: env("CLOSE_SPREAD_MAX", DEFAULT_CLOSE_PARAMS.spreadMax),
    // No fixed fee on a close (DEFAULT_CLOSE_PARAMS.feeUsdc is 0).
    feeUsdc: DEFAULT_CLOSE_PARAMS.feeUsdc,
  };
}

/**
 * How long a close quote is valid. Longer than a write quote's 20 s: the
 * writer must confirm the exact price on screen, and the wallet needs up to
 * CLOSE_SIGN_SEC of it, so 45 s leaves about 25 s to read and click.
 */
const ttlSec = () => Math.max(30, env("CLOSE_QUOTE_TTL_SEC", 45));
/** Not signed with less of the window left than the wallet needs, plus a margin. */
const MIN_WINDOW_LEFT_SEC = CLOSE_SIGN_SEC + 5;

export interface CloseRequest {
  id: bigint;
  writer: `0x${string}`;
  payInBtc: boolean;
}

const fmtTime = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** Read what the contract would check: the position, its window, the pause. */
async function readClose(id: bigint) {
  const [pos, win, paused] = await publicClient.multicall({
    allowFailure: false,
    contracts: [
      { address: deployment.core, abi: coreAbi, functionName: "getPosition", args: [id] },
      { address: deployment.core, abi: coreAbi, functionName: "closeWindow", args: [id] },
      { address: deployment.core, abi: coreAbi, functionName: "paused" },
    ],
  });
  const [enabled, opensAt, endsAt] = win as readonly [boolean, bigint, bigint];
  return {
    pos: pos as unknown as OnchainPosition,
    enabled,
    opensAt: Number(opensAt),
    endsAt: Number(endsAt),
    paused: paused as boolean,
  };
}

let cachedAccount: ReturnType<typeof privateKeyToAccount> | undefined;
const signer = () => (cachedAccount ??= privateKeyToAccount(resolveQuoterKey()));

/** Price and sign a close for this writer's position, or say why not. */
export async function buildCloseQuote(req: CloseRequest) {
  if (!deployment.earlyClose) throw new CloseError("unsupported", "Early close is not available on this deployment.", 404);

  const { pos, enabled, opensAt, endsAt, paused } = await readClose(req.id);
  if (pos.state === PositionState.None) throw new CloseError("not_found", "There is no such position.", 404);
  if (pos.writer.toLowerCase() !== req.writer.toLowerCase()) {
    throw new CloseError("not_writer", "Only the wallet that wrote this position can close it.", 403);
  }
  if (pos.state === PositionState.Closed) throw new CloseError("not_open", "This position is already closed.");
  if (pos.state !== PositionState.Open) throw new CloseError("not_open", "This position has already settled.");
  if (paused) {
    throw new CloseError("paused", "Early close is paused right now. Open positions still settle at expiry.", 503);
  }
  if (pos.maker.toLowerCase() !== deskConfig.makerAddress.toLowerCase()) {
    throw new CloseError("other_maker", "This position's maker does not quote early closes here.");
  }
  if (!enabled) throw new CloseError("not_offered", "The maker is not offering early closes right now.", 503);

  const now = Math.floor(Date.now() / 1000);
  const window = { opensAt, endsAt };
  if (now < opensAt) {
    throw new CloseError("not_yet", `Early close opens at ${fmtTime(opensAt)}.`, 409, window);
  }
  if (now + MIN_WINDOW_LEFT_SEC >= endsAt) {
    throw new CloseError(
      "ended",
      now < endsAt
        ? `Early close ends at ${fmtTime(endsAt)}, too soon to confirm a price now. The position settles at expiry.`
        : `Early close ended at ${fmtTime(endsAt)}. The position settles at expiry.`,
      409,
      window,
    );
  }
  if (pos.isPut && req.payInBtc) throw new CloseError("bad_payment", "A put pays its close from its USDC collateral.", 422);

  let spot: number;
  try {
    spot = (await getSpot()).usd;
  } catch {
    throw new CloseError("no_price", "No BTC price is available right now. Try again in a moment.", 503);
  }
  const expiry = Number(pos.expiry);
  const strikeUsd = Number(pos.strike) / 1e8;
  const T = Math.max(expiry - now, 1) / YEAR_SEC;
  const surface = await getVolSurface();
  const iv = surface.iv(expiry, strikeUsd, spot, now);
  const r = deskConfig.riskFreeRate;
  const fairPerBtc = pos.isPut ? bsPut(spot, strikeUsd, T, iv, r) : bsCall(spot, strikeUsd, T, iv, r);

  const price = priceClose(
    {
      isPut: pos.isPut,
      strike: pos.strike,
      qty: pos.qty,
      collateral: pos.collateral,
      premium: pos.premium,
      spotUsd: spot,
      fairPerBtc,
      openSpread: deskSpread(spot, strikeUsd, T),
      payInBtc: req.payInBtc,
    },
    closeParams(),
  );
  if (!price.ok) throw new CloseError("no_price", price.reason, 422);

  const quote = {
    positionId: req.id,
    writer: pos.writer,
    maker: pos.maker,
    payInBtc: req.payInBtc,
    costUsdc: price.costUsdc,
    costBtc: price.costBtc,
    btcPrice: price.btcPrice,
    // Never past the window: a quote that outlives it could not land anyway.
    quoteDeadline: BigInt(Math.min(now + ttlSec(), endsAt - 1)),
    nonce: randomNonce(),
  };
  const signature = await signer().signTypedData({
    domain: quoteDomain,
    types: closeQuoteTypes,
    primaryType: "CloseQuote",
    message: quote,
  });

  return {
    quote: {
      positionId: quote.positionId.toString(),
      writer: quote.writer,
      maker: quote.maker,
      payInBtc: quote.payInBtc,
      costUsdc: quote.costUsdc.toString(),
      costBtc: quote.costBtc.toString(),
      btcPrice: quote.btcPrice.toString(),
      quoteDeadline: quote.quoteDeadline.toString(),
      nonce: quote.nonce.toString(),
    },
    signature,
    view: {
      isPut: pos.isPut,
      premiumUsdc: pos.premium.toString(),
      costUsdc: price.costUsdc.toString(),
      costBtc: price.costBtc.toString(),
      btcPrice: price.btcPrice.toString(),
      paidUsdc: price.paidUsdc.toString(),
      netUsdc: price.netUsdc.toString(),
      collateralReleased: price.collateralReleased.toString(),
      collateralReturned: price.collateralReturned.toString(),
      collateralAsset: pos.isPut ? ("USDC" as const) : ("BTC" as const),
      quoteDeadline: Number(quote.quoteDeadline),
      serverNow: now,
      window,
    },
    meta: {
      spotUsd: spot,
      ivAnnualized: iv,
      ivSource: surface.source,
      fairUsd: price.fairUsd,
      spread: price.spread,
      intrinsicUsdc: price.intrinsicUsdc.toString(),
    },
  };
}

export type SignedClose = Awaited<ReturnType<typeof buildCloseQuote>>;
