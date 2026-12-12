// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
// The team's quotes are not held (gate.ts sends them to buildSignedQuote, on
// /api/quote and as this desk's bid in the RFQ). Its calls must still leave the
// floor plus the put reserve; its puts keep the team's privileges.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// The app's modules import each other without extensions, as Next resolves
// them, and lib/abi.ts has an enum: let Node find the .ts file behind a
// relative import, and transform (not only strip) the app's TypeScript.
const app = new URL("../lib/", import.meta.url).href;
registerHooks({
  load(url, context, next) {
    if (url.startsWith(app) && url.endsWith(".ts")) {
      const code = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
      return { format: "module", source: code, shortCircuit: true };
    }
    return next(url, context);
  },
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith("file:")) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(fileURLToPath(url))) return next(url.href, context);
      }
    }
    return next(specifier, context);
  },
});

const { _resetHolds, admit } = await import("../lib/desk/admission.ts");
const { QuoteError, buildSignedQuote } = await import("../lib/desk/quote.ts");
const { deskConfig } = await import("../lib/desk/config.ts");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const WEEK = 7 * 86_400;
const FRIDAY_0800 = 1_796_976_000; // 2026-12-11 08:00 UTC
const now = Math.floor(Date.now() / 1000);
// A listed Friday 08:00 fixing at least three days out.
const expiry = FRIDAY_0800 + Math.ceil((now + 3 * 86_400 - FRIDAY_0800) / WEEK) * WEEK;
const SPOT = 90_000;
const TEAM = "0x" + "7".repeat(40);

const book = (usdcFree, btcFree = BTC(1)) => ({
  maker: { signer: TEAM, usdcFree, usdcReserved: 0n, btcFree, btcReserved: 0n, active: true, maxPremiumPerBtc: 0n },
  limits: {
    minTenor: 0n,
    maxTenor: 10n ** 9n,
    minPositionNotional: USDC(10),
    maxPositionNotional: USDC(100_000),
    maxTotalNotional: USDC(10_000_000),
    totalOpenNotional: 0n,
    paused: false,
  },
  readAt: Date.now(),
});
// A 0.01 BTC call at 100,000: 1,000 USDC of notional plus its premium.
const teamCall = { writer: TEAM, isPut: false, strikeUsd: 100_000, qtyBtc: 0.01, expiry };
const teamPut = { writer: TEAM, isPut: true, strikeUsd: 80_000, qtyBtc: 0.01, expiry };

const saved = process.env.EARN_PUT_RESERVE_USDC;
before(() => {
  process.env.EARN_PUT_RESERVE_USDC = "1200";
  _resetHolds();
});
after(() => {
  if (saved === undefined) delete process.env.EARN_PUT_RESERVE_USDC;
  else process.env.EARN_PUT_RESERVE_USDC = saved;
});

test("a team call that would dip into the floor plus the reserve is refused, not signed", async () => {
  // 2,000 free: the call's 1,000+ would leave under 1,450.
  await assert.rejects(buildSignedQuote(teamCall, SPOT, book(USDC(2_000)), "team"), (e) => e instanceof QuoteError && /put premiums/.test(e.message));
  // With room above 1,450 after its need, it is signed.
  const q = await buildSignedQuote(teamCall, SPOT, book(USDC(3_000)), "team");
  assert.equal(q.quote.isPut, false);
});

test("held quotes of the cohort and the public narrow the team call's room", async () => {
  const at = Math.floor(Date.now() / 1000);
  const view = { at, makerUsdcFree: USDC(1_000_000), makerBtcFree: BTC(10), writerOpen: 0, writerOpenNotional: 0n, used: new Set() };
  const limits = { floorUsdc: USDC(250), floorBtc: BTC(0.05), putReserveUsdc: USDC(1_200) };
  // A held quote still able to land, holding 1,000 USDC.
  admit({ writer: "0x" + "1".repeat(40), maker: deskConfig.makerAddress, ticket: "held", btc: BTC(0.01), usdc: USDC(1_000), deadline: at + 60, notional: USDC(800), isPut: true }, view, limits, Date.now(), () => 1n);
  await assert.rejects(buildSignedQuote(teamCall, SPOT, book(USDC(3_000)), "team"), QuoteError);
  _resetHolds();
  await buildSignedQuote(teamCall, SPOT, book(USDC(3_000)), "team");
});

test("the team keeps its other privileges: a put below the floor is still signed", async () => {
  const q = await buildSignedQuote(teamPut, SPOT, book(USDC(100), BTC(0.02)), "team");
  assert.equal(q.quote.isPut, true);
});

test("with no reserve a team call may use the floor, as before", async () => {
  process.env.EARN_PUT_RESERVE_USDC = "0";
  try {
    await buildSignedQuote(teamCall, SPOT, book(USDC(1_100)), "team");
  } finally {
    process.env.EARN_PUT_RESERVE_USDC = "1200";
  }
});
