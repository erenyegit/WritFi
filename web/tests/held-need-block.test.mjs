// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// heldNeed (admission.ts) is what the maker's cached book is compared with:
// /api/health's capacity and the team's unheld quotes (quote.ts
// buildSignedQuote, teamReserveRefusal). The book is read at one block; the
// held quotes must be judged at that same block. A quote that landed after
// the book's block is not in the book, so it must still count as held, even
// once a later read (a wallet-room poll) has seen its nonce used, or once its
// deadline has passed. Judged at the current time instead, it dropped out of
// both, and a team call could be signed into the 250 + 1,200 USDC the calls
// must leave.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const app = new URL("../lib/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith("file:")) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(fileURLToPath(url))) return next(url.href, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith(app) && url.endsWith(".ts")) {
      const code = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
      return { format: "module", source: code, shortCircuit: true };
    }
    return next(url, context);
  },
});

process.env.BETA_FLOOR_USDC = "250";
process.env.EARN_WALLET_CAP_USDC = "1000000";
const { _resetHolds, admit, AdmissionRefused, heldNeed, walletStanding } = await import("../lib/desk/admission.ts");
const { holdLimits } = await import("../lib/desk/access.ts");
const { QuoteError, buildSignedQuote } = await import("../lib/desk/quote.ts");
const { deskConfig } = await import("../lib/desk/config.ts");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const MAKER = deskConfig.makerAddress;
const PUB = "0x" + "1".repeat(40);
const TEAM = "0x" + "7".repeat(40);
const T0 = Math.floor(Date.now() / 1000) - 10; // the book's block
const WEEK = 7 * 86_400;
const FRIDAY_0800 = 1_796_976_000;
const expiry = FRIDAY_0800 + Math.ceil((T0 + 3 * 86_400 - FRIDAY_0800) / WEEK) * WEEK;
// A 0.01 BTC call at 100,000: about 1,000 USDC of the maker's.
const teamCall = { writer: TEAM, isPut: false, strikeUsd: 100_000, qtyBtc: 0.01, expiry };
const FREE = USDC(4_000);

const view = (at, used = new Set()) => ({ at, makerUsdcFree: FREE, makerBtcFree: BTC(10), writerOpen: 0, writerOpenNotional: 0n, used });
const book = (usdcFree, blockTime) => ({
  maker: { signer: TEAM, usdcFree, usdcReserved: 0n, btcFree: BTC(1), btcReserved: 0n, active: true, maxPremiumPerBtc: 0n },
  limits: { minTenor: 0n, maxTenor: 10n ** 9n, minPositionNotional: USDC(10), maxPositionNotional: USDC(100_000), maxTotalNotional: USDC(10_000_000), totalOpenNotional: 0n, paused: false },
  readAt: Date.now(),
  blockTime,
});
let n = 100n;
/** A public call quote holding 1,600 USDC, quoted at T0. Returns its nonce. */
function holdPublicCall(deadline) {
  return admit({ writer: PUB, maker: MAKER, ticket: "c", btc: 0n, usdc: USDC(1_600), deadline, notional: USDC(1_500), isPut: false }, view(T0), holdLimits("public"), T0 * 1000, () => ++n).nonce;
}

const saved = process.env.EARN_PUT_RESERVE_USDC;
before(() => (process.env.EARN_PUT_RESERVE_USDC = "1200"));
after(() => (saved === undefined ? delete process.env.EARN_PUT_RESERVE_USDC : (process.env.EARN_PUT_RESERVE_USDC = saved)));
beforeEach(() => _resetHolds());

test("a quote that landed after the book's block, seen used by a later poll, still counts against that book", () => {
  const nonce = holdPublicCall(T0 + 20);
  // It lands at T0+3; the writer's wallet-room poll reads block T0+4 and sees the nonce used.
  walletStanding(PUB, view(T0 + 4, new Set([nonce])), USDC(1_000_000), (T0 + 5) * 1000, undefined, MAKER);
  // Against a book read at T0 (before it landed) it is still held: the book does not have it.
  assert.equal(heldNeed(MAKER, (T0 + 5) * 1000, T0).usdc, USDC(1_600));
  // Against a book read after it landed it is in the book, and no longer held.
  assert.equal(heldNeed(MAKER, (T0 + 5) * 1000, T0 + 5).usdc, 0n);
});

test("a quote whose deadline passed after the book's block still counts against that book", () => {
  holdPublicCall(T0 + 2); // may have landed at T0+1 or T0+2; nobody has looked
  assert.equal(heldNeed(MAKER, (T0 + 8) * 1000, T0).usdc, USDC(1_600));
  // A book from after its deadline has it, if it landed.
  assert.equal(heldNeed(MAKER, (T0 + 8) * 1000, T0 + 3).usdc, 0n);
});

test("the team's unheld call checks the book against holds at the book's block: 250 + 1,200 stays", async () => {
  // 4,000 free at T0; the public call takes 1,600 and lands after T0; a poll sees it.
  const nonce = holdPublicCall(T0 + 20);
  walletStanding(PUB, view(T0 + 4, new Set([nonce])), USDC(1_000_000), (T0 + 5) * 1000, undefined, MAKER);
  // 4,000 - 1,600 - ~1,000 < 1,450: refused. Judged at the current time the
  // 1,600 had dropped out and the call was signed into the reserve.
  await assert.rejects(buildSignedQuote(teamCall, 90_000, book(FREE, T0), "team"), (e) => e instanceof QuoteError && /put premiums/.test(e.message));
  // With a book from after it landed (its 1,600 out of the free USDC), the same answer.
  await assert.rejects(buildSignedQuote(teamCall, 90_000, book(FREE - USDC(1_600), T0 + 5), "team"), QuoteError);
});

test("the held path (gate.ts heldQuote) already judged both at one block: the team call is refused there too", () => {
  const nonce = holdPublicCall(T0 + 20);
  walletStanding(PUB, view(T0 + 4, new Set([nonce])), USDC(1_000_000), (T0 + 5) * 1000, undefined, MAKER);
  // The team's held call, checked against a read at T0: the public quote counts.
  assert.throws(
    () => admit({ writer: TEAM, maker: MAKER, ticket: "t", btc: 0n, usdc: USDC(1_000), deadline: T0 + 30, notional: USDC(1_000), isPut: false }, view(T0), holdLimits("team"), (T0 + 5) * 1000, () => ++n),
    (e) => e instanceof AdmissionRefused && e.reason === "capacity",
  );
});

test("a book without its block time is judged as before, at the current time", () => {
  holdPublicCall(T0 + 20);
  assert.equal(heldNeed(MAKER, (T0 + 5) * 1000).usdc, USDC(1_600));
});
