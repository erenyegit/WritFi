// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
// Team calls are not one-off checks: while a put reserve is set they are held
// in the same pool as the cohort's and the public's quotes (access.ts
// holdLimits, teamCallHeld; gate.ts heldQuote). However many team and public
// quotes are live at once, the calls among them never take the maker's free
// USDC below the floor plus the reserve; puts may still use the reserve.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// The app's modules import each other without extensions, as Next resolves them.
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

process.env.EARN_PUT_RESERVE_USDC = "1200";
process.env.BETA_FLOOR_USDC = "250";
process.env.EARN_WALLET_CAP_USDC = "1000000";
const { AdmissionRefused, _resetHolds, admit, heldNeed, teamReserveRefusal } = await import("../lib/desk/admission.ts");
const { holdLimits, teamCallHeld } = await import("../lib/desk/access.ts");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const MAKER = "0x" + "9".repeat(40);
const TEAM = "0x" + "7".repeat(40);
const PUB = (i) => "0x" + (i % 10).toString().repeat(39) + "1";
const NOW = 1_800_000_000_000;
const T = NOW / 1000;
const FREE = USDC(5_000);
const KEEP = USDC(250 + 1_200); // what every call must leave
let n = 0n;
const nonce = () => ++n;

const view = (at = T) => ({ at, makerUsdcFree: FREE, makerBtcFree: BTC(10), writerOpen: 0, writerOpenNotional: 0n, used: new Set() });
const call = (writer, ticket, usdc, deadline = T + 30) => ({ writer, maker: MAKER, ticket, btc: 0n, usdc: USDC(usdc), deadline, notional: USDC(usdc * 0.97), isPut: false });
const put = (writer, ticket, premium, deadline = T + 30) => ({ writer, maker: MAKER, ticket, btc: BTC(0.01), usdc: USDC(premium), deadline, notional: USDC(500), isPut: true });
const team = (ask, at = T) => admit(ask, view(at), holdLimits("team"), at * 1000, nonce);
const pub = (ask, at = T) => admit(ask, view(at), holdLimits("public"), at * 1000, nonce);
const capacity = (e) => e instanceof AdmissionRefused && e.reason === "capacity";
const left = (at = T) => FREE - heldNeed(MAKER, at * 1000).usdc;

beforeEach(() => {
  _resetHolds();
  n = 0n;
});

test("team calls are held only while a reserve is set; team puts never", () => {
  assert.equal(teamCallHeld(false), true);
  assert.equal(teamCallHeld(undefined), true); // a missing side is a call
  assert.equal(teamCallHeld(true), false);
  process.env.EARN_PUT_RESERVE_USDC = "0";
  try {
    assert.equal(teamCallHeld(false), false); // no reserve: as before, unheld
  } finally {
    process.env.EARN_PUT_RESERVE_USDC = "1200";
  }
  // The team keeps its privileges: no BTC floor, no wallet limit, no wallet cap.
  assert.deepEqual(holdLimits("team"), { floorUsdc: USDC(250), floorBtc: 0n, putReserveUsdc: USDC(1_200) });
});

test("two live team calls add up: the second may not take the floor plus the reserve", () => {
  team(call(TEAM, "A", 1_800)); // 3,200 left
  // Checked alone against the book, the way the team was checked before, it would pass:
  assert.equal(teamReserveRefusal({ isPut: false, btc: 0n, usdc: USDC(1_800) }, FREE, 0n, holdLimits("team")), null);
  // Held together with the first, it does not: 3,200 - 1,800 = 1,400 < 1,450.
  assert.throws(() => team(call(TEAM, "B", 1_800)), capacity);
  team(call(TEAM, "B", 1_750)); // exactly 1,450 left
  assert.equal(left(), KEEP);
  assert.throws(() => team({ ...call(TEAM, "C", 0), usdc: 1n }), capacity); // not one micro-USDC more
});

test("a team refresh of the same question stays on its slot; a new question adds up", () => {
  const a = team(call(TEAM, "A", 1_000));
  const again = team(call(TEAM, "A", 1_000, T + 35));
  assert.equal(again.nonce, a.nonce); // one nonce: at most one of them can land
  assert.equal(left(), FREE - USDC(1_000));
  const b = team(call(TEAM, "B", 1_000));
  assert.notEqual(b.nonce, a.nonce);
  assert.equal(left(), FREE - USDC(2_000));
});

test("team and public quotes share one pool: calls never go below 250 + 1,200, puts may use the reserve", () => {
  team(call(TEAM, "A", 1_500, T + 10)); //    3,500 left; runs out first
  pub(call(PUB(1), "x", 1_000)); //           2,500
  assert.throws(() => team(call(TEAM, "B", 1_100)), capacity); // would leave 1,400
  team(call(TEAM, "B", 1_050)); //            1,450
  assert.equal(left(), KEEP);
  assert.throws(() => pub(call(PUB(2), "y", 10)), capacity);
  assert.throws(() => team(call(TEAM, "C", 10)), capacity);
  // The reserve is for puts: a public put premium of 1,200 fits, down to the floor.
  pub(put(PUB(3), "p", 1_200)); //            250
  assert.equal(left(), USDC(250));
  assert.throws(() => pub(put(PUB(4), "q", 1)), capacity); // the floor holds for puts
  // When the first team call runs out, its 1,500 is free again, for calls too, down to 1,450 again.
  const later = T + 11;
  assert.equal(left(later), USDC(250) + USDC(1_500));
  assert.throws(() => pub(call(PUB(5), "z", 301), later), capacity);
  team(call(TEAM, "D", 300), later);
  assert.equal(left(later), KEEP); // with the put's 1,200 still held, the call stops at 1,450
});

test("over many mixed team and public quotes, live calls never take the floor plus the reserve", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  let admitted = 0;
  let refused = 0;
  for (let i = 0; i < 2_000; i++) {
    const at = T + Math.floor(i / 20); // time moves on; quotes run out after 30 s
    const isTeam = rnd() < 0.5;
    const isPut = !isTeam && rnd() < 0.3; // team puts are not held, so only calls from the team
    const size = Math.round(50 + rnd() * 900);
    const ticket = `${isPut ? "p" : "c"}${Math.floor(rnd() * 40)}`;
    const writer = isTeam ? TEAM : PUB(Math.floor(rnd() * 10));
    const ask = isPut ? put(writer, ticket, size / 5, at + 30) : call(writer, ticket, size, at + 30);
    const before = left(at);
    try {
      (isTeam ? team : pub)(ask, at);
      admitted++;
      // Every call, the team's included, is admitted only with all live quotes
      // of both sides and its own need leaving the floor plus the reserve.
      if (!isPut) assert.ok(left(at) >= KEEP, `step ${i}: a call left ${left(at)}`);
    } catch (e) {
      if (!capacity(e)) throw e;
      refused++;
      // A refusal is never needless: this need did not fit what was left.
      assert.ok(before - ask.usdc < (isPut ? USDC(250) : KEEP), `step ${i}: refused with ${before} left`);
    }
    // Nothing ever takes the maker below the floor.
    assert.ok(left(at) >= USDC(250), `step ${i}: ${left(at)} left`);
  }
  assert.ok(admitted > 100 && refused > 100, `admitted ${admitted}, refused ${refused}`);
});
