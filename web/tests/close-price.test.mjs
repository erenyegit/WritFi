// Early-close pricing (lib/desk/closePrice.ts): the close spread, the
// intrinsic floor, USDC's own precision, and the BTC payment's conversion.
import assert from "node:assert/strict";
import { test } from "node:test";

import { bsCall, bsPut } from "../lib/desk/bs.ts";
import { btcForUsdc, CLOSE_SIGN_SEC, closeSendableMs, closeSpread, DEFAULT_CLOSE_PARAMS, priceClose } from "../lib/desk/closePrice.ts";
import { deskSpread } from "../lib/desk/surface.ts";

const YEAR = 365 * 86_400;
const e8 = (usd) => BigInt(Math.round(usd * 1e8));
const notional = (strike, qty) => (strike * qty + 10n ** 10n - 1n) / 10n ** 10n;

/** A position and today's market, priced the way close.ts does. */
function input({ isPut, strike, qtyBtc, spot, days, iv = 0.65, premium = 50_000_000n, payInBtc = false }) {
  const T = (days * 86_400) / YEAR;
  const strikeE8 = e8(strike);
  const qty = BigInt(Math.round(qtyBtc * 1e8));
  return {
    isPut,
    strike: strikeE8,
    qty,
    collateral: isPut ? notional(strikeE8, qty) : qty,
    premium,
    spotUsd: spot,
    fairPerBtc: isPut ? bsPut(spot, strike, T, iv) : bsCall(spot, strike, T, iv),
    openSpread: deskSpread(spot, strike, T),
    payInBtc,
  };
}

test("the close spread is half the opening spread, between 5% and 15%", () => {
  assert.equal(closeSpread(0.1), 0.05);
  assert.equal(closeSpread(0.08), 0.05, "floor");
  assert.equal(closeSpread(0.2), 0.1);
  assert.equal(closeSpread(0.4), 0.15, "cap");
  assert.equal(DEFAULT_CLOSE_PARAMS.feeUsdc, 0n, "no fixed fee by default");
});

test("the price is fair value plus the spread, rounded up to USDC's own unit", () => {
  for (const qtyBtc of [0.0003, 0.001, 0.01, 0.1]) {
    const i = input({ isPut: true, strike: 42_500, qtyBtc, spot: 44_624, days: 6.5 });
    const p = priceClose(i);
    assert.ok(p.ok);
    const exact = (p.fairUsd * (1 + p.spread)) * 1e6;
    assert.ok(Number(p.costUsdc) >= exact - 1e-6, `${qtyBtc}: not below fair + spread`);
    assert.ok(Number(p.costUsdc) - 1 < exact, `${qtyBtc}: the smallest unit above it`);
    assert.equal(p.netUsdc, i.premium - p.costUsdc);
    assert.equal(p.collateralReturned, i.collateral - p.costUsdc, "a put pays out of its collateral");
  }
  // 0.0003 BTC: the price is not forced to a whole cent.
  const small = priceClose(input({ isPut: true, strike: 42_500, qtyBtc: 0.0003, spot: 44_624, days: 6.5 }));
  assert.ok(small.ok && small.costUsdc % 10_000n !== 0n, "keeps sub-cent precision");
});

test("never below intrinsic value", () => {
  // In the money, with a vol so low that fair value plus the spread sits under intrinsic.
  const i = { ...input({ isPut: true, strike: 50_000, qtyBtc: 0.1, spot: 45_000, days: 3 }), fairPerBtc: 4_000 };
  const p = priceClose(i);
  assert.ok(p.ok);
  assert.equal(p.intrinsicUsdc, 500_000_000n, "(50,000 - 45,000) x 0.1");
  assert.equal(p.costUsdc, 500_000_000n);

  const c = { ...input({ isPut: false, strike: 40_000, qtyBtc: 0.01, spot: 45_000, days: 3 }), fairPerBtc: 4_000 };
  const pc = priceClose(c);
  assert.ok(pc.ok);
  assert.equal(pc.costUsdc, 50_000_000n, "(45,000 - 40,000) x 0.01");
});

test("a worthless option still costs one unit, and no fee is added", () => {
  const p = priceClose(input({ isPut: true, strike: 30_000, qtyBtc: 0.0003, spot: 60_000, days: 0.01 }));
  assert.ok(p.ok);
  assert.equal(p.costUsdc, 1n);
});

test("a fee, when set, comes on top", () => {
  const i = input({ isPut: true, strike: 42_500, qtyBtc: 0.01, spot: 44_624, days: 6.5 });
  const base = priceClose(i);
  const withFee = priceClose(i, { ...DEFAULT_CLOSE_PARAMS, feeUsdc: 250_000n });
  assert.ok(base.ok && withFee.ok);
  assert.equal(withFee.costUsdc - base.costUsdc, 250_000n);
});

test("a covered call pays in BTC at the quoted price, rounded up like the contract", () => {
  const i = input({ isPut: false, strike: 46_500, qtyBtc: 0.1, spot: 44_624.15, days: 6.5, payInBtc: true });
  const p = priceClose(i);
  assert.ok(p.ok);
  assert.equal(p.btcPrice, 4_462_415_000_000n);
  assert.equal(p.costBtc, btcForUsdc(p.costUsdc, p.btcPrice));
  assert.ok(p.costBtc * p.btcPrice >= p.costUsdc * 10n ** 10n, "never short of the price");
  assert.ok((p.costBtc - 1n) * p.btcPrice < p.costUsdc * 10n ** 10n, "one satoshi less would be");
  assert.equal(p.collateralReturned, i.collateral - p.costBtc);
  assert.equal(p.netUsdc, i.premium - p.costUsdc, "the net is in USDC either way");

  const usdc = priceClose({ ...i, payInBtc: false });
  assert.ok(usdc.ok);
  assert.equal(usdc.costUsdc, p.costUsdc, "same price either way");
  assert.equal(usdc.costBtc, 0n);
  assert.equal(usdc.collateralReturned, i.qty, "paid from the wallet: all the BTC back");
});

test("a worthless option costs one unit, also when rounding puts its value a hair below zero", () => {
  // Seen on the preview: a call about 1.3% out of the money with 407 s left.
  const call = input({ isPut: false, strike: 45_800, qtyBtc: 0.001, spot: 45_198.25, days: 407 / 86_400, iv: 0.47398647569071656 });
  assert.ok(call.fairPerBtc < 0 && call.fairPerBtc > -1e-9, `the case is real: ${call.fairPerBtc}`);
  const p = priceClose(call);
  assert.ok(p.ok);
  assert.equal(p.costUsdc, 1n);
  assert.equal(p.fairUsd, 0);
  // A value that is really negative is still no price.
  assert.equal(priceClose({ ...call, fairPerBtc: -1 }).ok, false);
  assert.equal(priceClose({ ...call, fairPerBtc: Number.NaN }).ok, false);
});

test("refusals: a put in BTC, a price at or above the collateral", () => {
  const put = input({ isPut: true, strike: 42_500, qtyBtc: 0.01, spot: 44_624, days: 6.5 });
  assert.equal(priceClose({ ...put, payInBtc: true }).ok, false);
  assert.equal(priceClose({ ...put, fairPerBtc: 50_000 }).ok, false, "above the cash collateral");

  const call = input({ isPut: false, strike: 20_000, qtyBtc: 0.0003, spot: 44_624, days: 6.5, payInBtc: true });
  assert.equal(priceClose({ ...call, fairPerBtc: 44_624 }).ok, false, "the whole BTC collateral or more");
});

test("a quote is sendable for its life by the server's clock, less the wallet's time", () => {
  assert.equal(CLOSE_SIGN_SEC, 20);
  assert.equal(closeSendableMs(1_000_045, 1_000_000), 25_000);
  // Cut short by the end of the window: not sendable at all.
  assert.equal(closeSendableMs(1_000_015, 1_000_000), -5_000);
});
