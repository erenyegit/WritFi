import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

import { isGridExpiry, MIN_LEAD_SEC } from "../expiry";
import { marketFullText } from "../marketFull";
import { readBook, type Book } from "./book";
import { deskConfig, resolveQuoterKey } from "./config";
import { getVolSurface } from "./marketVol";
import { priceOption, YEAR_SEC } from "./pricing";
import { betaGated, betaLimits, type Tier } from "./access";
import { heldNeed, teamReserveRefusal } from "./admission";
import { isPublicTestExpiry, isTestExpiry, publicShortTests, TEST_STRIKE_BAND, testMaxQty } from "./testMode";

/** A request the maker will not quote, with the reason in plain words. */
export class QuoteError extends Error {
  constructor(
    message: string,
    readonly status = 422,
    /** Set when the page has something of its own to do with it. */
    readonly code: "market_full" | null = null,
  ) {
    super(message);
  }
}

/** Derived on first use, never at module load: a build must not need the secret. */
let cachedAccount: ReturnType<typeof privateKeyToAccount> | undefined;
function quoterAccount() {
  cachedAccount ??= privateKeyToAccount(resolveQuoterKey());
  return cachedAccount;
}

export const quoterAddress = () => quoterAccount().address;

/** Must match WritOptions' EIP712(name, version) and its deployment. */
export const quoteDomain = {
  name: deskConfig.eip712.name,
  version: deskConfig.eip712.version,
  chainId: deskConfig.chainId,
  verifyingContract: deskConfig.coreAddress,
} as const;

/** Must match QUOTE_TYPEHASH in WritOptions.sol field for field. */
export const quoteTypes = {
  Quote: [
    { name: "writer", type: "address" },
    { name: "maker", type: "address" },
    { name: "isPut", type: "bool" },
    { name: "strike", type: "uint64" },
    { name: "qty", type: "uint64" },
    { name: "expiry", type: "uint64" },
    { name: "premium", type: "uint128" },
    { name: "quoteDeadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export interface QuoteRequest {
  writer: `0x${string}`;
  isPut: boolean;
  strikeUsd: number;
  qtyBtc: number;
  /** Unix seconds; an 08:00 UTC fixing, or a short test expiry for a test writer. */
  expiry: number;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const usdc = (v: bigint) => (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const btc = (v: bigint) => (Number(v) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 });

/** Mirror of OptionMath.notionalUsdc: strike (1e8) x qty (1e8) -> USDC (1e6), rounded up. */
export const notionalUsdc = (strike: bigint, qty: bigint) => ceilDiv(strike * qty, 10n ** 10n);

/**
 * What this desk lists for a tier (see access.ts), whoever is asked to price
 * it:
 * - everyone: a Friday fixing at an out-of-the-money strike;
 * - the team (TEST_WRITERS): also a short test expiry up to its size cap, at a
 *   strike within TEST_STRIKE_BAND of spot on either side (see testMode.ts);
 * - the beta cohort: the same short expiry, out of the money only, and every
 *   position up to the beta size cap;
 * - once the site is public, everyone: a short expiry too, on the shared
 *   quarter-hour slots only (testSlots.ts), out of the money, up to the test
 *   size cap (publicShortTests, testMode.ts). The public's Friday fixings have
 *   no size cap of this desk's: a deliberate decision. The wallet cap, the
 *   maker's capacity (admission.ts) and the contract still bound them.
 * The RFQ checks this before asking any maker, so an outside maker's signed
 * answer to something unlisted is never shown. Returns whether it is a test.
 */
export function assertListed(req: QuoteRequest, spot: number, now: number, tier: Tier = "public"): boolean {
  // A Friday is listed until MIN_LEAD_SEC before it (expiry.ts). Closer than that it is a
  // short expiry like any other, with a short test's rules and size cap.
  const test = !isGridExpiry(req.expiry) || req.expiry < now + MIN_LEAD_SEC - LISTING_SLACK_SEC;
  const publicTest = tier === "public" && !betaGated() && publicShortTests();
  const testListed = tier === "team" || tier === "cohort" || publicTest;
  if (test && publicTest && isTestExpiry(req.expiry, now) && !isPublicTestExpiry(req.expiry, now)) {
    throw new QuoteError("A short test fixes on the quarter hour (UTC): use the fixing time the desk offers.");
  }
  if (test && !(testListed && (publicTest ? isPublicTestExpiry(req.expiry, now) : isTestExpiry(req.expiry, now)))) {
    throw new QuoteError("Expiry must be one of the listed 08:00 UTC fixings.");
  }

  // ---- strike: positive, whole dollars; out of the money, or near spot for a team test
  if (!Number.isFinite(req.strikeUsd) || req.strikeUsd <= 0 || !Number.isInteger(req.strikeUsd)) {
    throw new QuoteError("Strike must be a whole-dollar price.");
  }
  const spotText = `$${Math.round(spot).toLocaleString("en-US")}`;
  const outOfTheMoney = req.isPut ? req.strikeUsd < spot : req.strikeUsd > spot;
  if (test && Math.abs(req.strikeUsd - spot) > spot * TEST_STRIKE_BAND) {
    throw new QuoteError(`A test strike must be within ${TEST_STRIKE_BAND * 100}% of spot (${spotText}).`);
  }
  if (!outOfTheMoney && !(test && tier === "team")) {
    throw new QuoteError(
      req.isPut
        ? `A put strike must be below spot (${spotText}).`
        : `A covered call strike must be above spot (${spotText}).`,
    );
  }

  // ---- size caps on top of the contract's
  const sats = Math.round(req.qtyBtc * 1e8);
  if (tier === "cohort") {
    const cap = betaLimits().maxQtySats;
    if (sats > Number(cap)) throw new QuoteError(`A beta position is at most ${btc(cap)} BTC.`);
  } else if (test && sats > Number(testMaxQty())) {
    throw new QuoteError(`A test position is at most ${btc(testMaxQty())} BTC.`);
  }
  return test;
}

/** A page open while a Friday leaves the board may still show it for a while. */
const LISTING_SLACK_SEC = 3600;

/** A fresh nonce for a quote that stands on its own. */
export const randomNonce = () => BigInt("0x" + randomBytes(32).toString("hex"));

/**
 * Validate a request against the market and the maker's own book, and price
 * it: everything a quote carries except its nonce. Everything the contract
 * would reject is rejected here first, with a reason a writer can act on,
 * before they spend gas finding out.
 */
export async function priceQuote(req: QuoteRequest, spot: number, book?: Book, tier: Tier = "public") {
  const b = book ?? (await readBook());
  const now = Math.floor(Date.now() / 1000);

  // ---- market state
  if (b.limits.paused) throw new QuoteError("New positions are paused. Open positions still settle.");
  if (!b.maker.active) throw new QuoteError("This maker has stopped quoting for now.");

  // ---- what may be quoted at all, then the contract's tenor bounds
  const test = assertListed(req, spot, now, tier);
  // Two minutes of headroom over minTenor, so a quote signed now still lands in range.
  if (req.expiry < now + Number(b.limits.minTenor) + 120) throw new QuoteError("That expiry is too close to quote.");
  if (req.expiry > now + Number(b.limits.maxTenor)) throw new QuoteError("That expiry is too far out to quote.");

  // ---- size: whole lots
  const qty = BigInt(Math.round(req.qtyBtc * 1e8));
  if (!Number.isFinite(req.qtyBtc) || qty <= 0n) throw new QuoteError("Enter a size.");
  if (qty % deskConfig.lotSats !== 0n) throw new QuoteError("Size must be a multiple of 0.0001 BTC.");

  const strike = BigInt(Math.round(req.strikeUsd * 1e8));
  const notional = notionalUsdc(strike, qty);
  if (notional < b.limits.minPositionNotional) {
    throw new QuoteError(`Minimum position is ${usdc(b.limits.minPositionNotional)} USDC of notional.`);
  }
  if (notional > b.limits.maxPositionNotional) {
    throw new QuoteError(`Maximum position is ${usdc(b.limits.maxPositionNotional)} USDC of notional.`);
  }
  if (b.limits.totalOpenNotional + notional > b.limits.maxTotalNotional) {
    throw new QuoteError(marketFullText(now), 409, "market_full");
  }

  // ---- price
  const T = (req.expiry - now) / YEAR_SEC;
  const surface = await getVolSurface();
  const p = priceOption(req.isPut, spot, req.strikeUsd, T, surface.iv(req.expiry, req.strikeUsd, spot, now));
  let premium = BigInt(Math.floor(p.bidPerBtc * req.qtyBtc * 1e6));
  // The maker's own cap: a signed quote above it would revert on-chain.
  if (b.maker.maxPremiumPerBtc > 0n) {
    const cap = (b.maker.maxPremiumPerBtc * qty) / 100_000_000n;
    if (premium > cap) premium = cap;
  }
  if (premium <= 0n) throw new QuoteError("The premium rounds to zero at this size. Try a larger size.");
  if (premium >= notional) throw new QuoteError("The maker will not quote this strike.");

  // ---- the maker must hold what it may owe, plus the premium it pays now
  if (req.isPut) {
    if (b.maker.btcFree < qty) {
      throw new QuoteError(`The maker can back up to ${btc(b.maker.btcFree)} BTC of puts right now.`);
    }
    if (b.maker.usdcFree < premium) throw new QuoteError("The maker is out of USDC for premiums right now.");
  } else if (b.maker.usdcFree < notional + premium) {
    throw new QuoteError("The maker does not hold enough USDC to back this call right now. Try a smaller size.");
  }

  const terms = {
    writer: req.writer,
    maker: deskConfig.makerAddress,
    isPut: req.isPut,
    strike,
    qty,
    expiry: BigInt(req.expiry),
    premium,
    // A short test expiry gets the longer quote life (see config.ts).
    quoteDeadline: BigInt(now + (test ? deskConfig.testQuoteTtlSec : deskConfig.quoteTtlSec)),
  };

  const premiumUsd = Number(premium) / 1e6;
  const committedUsd = req.isPut ? Number(notional) / 1e6 : req.qtyBtc * spot;

  return {
    terms,
    maxTotalNotional: b.limits.maxTotalNotional,
    /** What the maker's free book gives up if this lands: the premium, and the BTC (put) or USDC (call) it reserves. */
    makerNeed: req.isPut ? { btc: qty, usdc: premium } : { btc: 0n, usdc: notional + premium },
    meta: {
      spotUsd: spot,
      ivAnnualized: p.iv,
      ivSource: surface.sourceAt(req.expiry, req.strikeUsd, now),
      spread: p.spread,
      tenorYears: T,
      fairValueUsd: p.fairPerBtc * req.qtyBtc,
      premiumUsdc: premium.toString(),
      notionalUsdc: notional.toString(),
      /** USDC (1e6) for a put, BTC (1e8) for a covered call. */
      collateral: (req.isPut ? notional : qty).toString(),
      collateralAsset: req.isPut ? ("USDC" as const) : ("BTC" as const),
      aprPct: (premiumUsd / committedUsd / T) * 100,
      probAssigned: p.probAssigned,
      maker: deskConfig.makerAddress,
      quoter: quoterAddress(),
    },
  };
}

export type PricedQuote = Awaited<ReturnType<typeof priceQuote>>;

/** Sign priced terms with the given nonce. */
export async function signQuote(priced: PricedQuote, nonce: bigint) {
  const quote = { ...priced.terms, nonce };
  const signature = await quoterAccount().signTypedData({
    domain: quoteDomain,
    types: quoteTypes,
    primaryType: "Quote",
    message: quote,
  });
  return {
    quote: {
      writer: quote.writer,
      maker: quote.maker,
      isPut: quote.isPut,
      strike: quote.strike.toString(),
      qty: quote.qty.toString(),
      expiry: quote.expiry.toString(),
      premium: quote.premium.toString(),
      quoteDeadline: quote.quoteDeadline.toString(),
      nonce: quote.nonce.toString(),
    },
    signature,
    meta: priced.meta,
  };
}

/**
 * Price and sign a quote that stands on its own, with a fresh nonce: the team's,
 * on /api/quote and as this desk's bid in the RFQ (held quotes go through
 * gate.ts). It is not held and skips the floors, but a call still leaves the
 * put reserve, after every held quote (admission.ts teamReserveRefusal).
 */
export async function buildSignedQuote(req: QuoteRequest, spot: number, book?: Book, tier: Tier = "public") {
  const b = book ?? (await readBook());
  const priced = await priceQuote(req, spot, b, tier);
  const refusal = teamReserveRefusal(
    { isPut: priced.terms.isPut, ...priced.makerNeed },
    b.maker.usdcFree,
    // Held quotes judged at the book's block, not now (admission.ts heldNeed).
    heldNeed(priced.terms.maker, Date.now(), b.blockTime).usdc,
    betaLimits(),
  );
  if (refusal) throw new QuoteError(refusal);
  return signQuote(priced, randomNonce());
}

export type SignedQuote = Awaited<ReturnType<typeof signQuote>>;
