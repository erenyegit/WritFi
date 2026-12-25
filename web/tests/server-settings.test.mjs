// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const app = new URL("../lib/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith(app)) {
      return next(new URL(specifier + ".ts", context.parentURL).href, context);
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

// Left blank in a dashboard, the way they reach a process.
for (const k of ["QUOTE_TTL_SEC", "TEST_QUOTE_TTL_SEC", "LOW_KEEPER_WEI", "BETA_FLOOR_USDC", "BETA_FLOOR_BTC", "EARN_WALLET_CAP_USDC"]) {
  process.env[k] = "";
}
process.env.PYTH_API_KEY = "test";
process.env.HERMES_URL = "http://hermes.test";
process.env.DERIBIT_URL = "http://deribit.test";
const { deskConfig, envNumber } = await import("../lib/desk/config.ts");
const { betaLimits, walletCapUsdc } = await import("../lib/desk/access.ts");
const { getSpot, pythDownSince, pythSpotError } = await import("../lib/desk/price.ts");
const { getVolSurface } = await import("../lib/desk/marketVol.ts");
const { allowDistinct } = await import("../lib/desk/ratelimit.ts");

test("a setting left blank keeps its default, never zero", () => {
  assert.equal(deskConfig.quoteTtlSec, 20);
  assert.equal(deskConfig.testQuoteTtlSec, 60);
  assert.equal(deskConfig.lowKeeperWei, 10n ** 15n);
  assert.equal(betaLimits().floorUsdc, 250_000_000n);
  assert.equal(betaLimits().floorBtc, 5_000_000n);
  assert.equal(walletCapUsdc(), 2_000_000_000n);
});

test("a setting that is set is used, zero included; a malformed one is not", () => {
  assert.equal(envNumber("0", 5), 0);
  assert.equal(envNumber(" 7 ", 5), 7);
  assert.equal(envNumber("7s", 5), 5);
  assert.equal(envNumber("700", 5, 0, 100), 5);
});

test("callers at once share one price fetch, and how long Pyth has been down is kept", async () => {
  const asked = [];
  const real = globalThis.fetch;
  let pyth = 403;
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).host);
    await new Promise((r) => setTimeout(r, 10));
    if (String(url).includes("hermes.test")) {
      if (pyth !== 200) return new Response("no", { status: pyth });
      const price = { price: "9000000000000", expo: -8, publish_time: Math.floor(Date.now() / 1000) };
      return Response.json({ parsed: [{ price }] });
    }
    return Response.json({ data: { amount: "90000" } });
  };
  const clock = Date.now;
  try {
    const got = await Promise.all(Array.from({ length: 20 }, () => getSpot()));
    assert.deepEqual(asked, ["hermes.test", "api.coinbase.com"]);
    assert.equal(got[0].source, "coinbase");
    const since = pythDownSince();
    assert.ok(since);
    Date.now = () => clock() + 60_000;
    await getSpot();
    assert.equal(pythDownSince(), since, "the start of the outage, not its last failure");
    pyth = 200;
    Date.now = () => clock() + 120_000;
    assert.equal((await getSpot()).source, "pyth");
    assert.deepEqual([pythDownSince(), pythSpotError()], [null, null]);
  } finally {
    Date.now = clock;
    globalThis.fetch = real;
  }
});

test("volatility: the source is named per expiry, callers share a fetch, and a failure is not retried at once", async () => {
  const real = globalThis.fetch;
  const clock = Date.now;
  let asked = 0;
  let up = false;
  const row = (code, k, iv) => ({ instrument_name: `BTC-${code}-${k}-C`, mark_iv: iv });
  globalThis.fetch = async () => {
    asked++;
    await new Promise((r) => setTimeout(r, 10));
    if (!up) throw new Error("down");
    const result = ["8JAN27", "15JAN27"].flatMap((c) => [90_000, 100_000, 110_000].map((k) => row(c, k, 50)));
    return Response.json({ result });
  };
  try {
    const now = Date.UTC(2026, 11, 25, 12) / 1000;
    assert.equal((await Promise.all([getVolSurface(), getVolSurface()]))[1].source, "model");
    await getVolSurface();
    assert.equal(asked, 1);
    up = true;
    Date.now = () => clock() + 11_000;
    const [s] = await Promise.all([getVolSurface(), getVolSurface()]);
    assert.equal(asked, 2);
    assert.equal(s.source, "deribit");
    const at = (y, m, d) => Date.UTC(y, m, d, 8) / 1000;
    assert.equal(s.sourceAt(at(2027, 0, 8), 100_000, now), "deribit");
    assert.equal(s.sourceAt(at(2027, 0, 12), 100_000, now), "deribit", "between two listed expiries");
    assert.equal(s.sourceAt(at(2026, 11, 26), 100_000, now), "model", "before the first one");
  } finally {
    Date.now = clock;
    globalThis.fetch = real;
  }
});

test("allowDistinct counts different members, and lets one go when its time is up", async () => {
  assert.ok(allowDistinct("k", "a", 2, 30));
  assert.ok(allowDistinct("k", "b", 2, 30));
  assert.ok(allowDistinct("k", "a", 2, 30));
  assert.equal(allowDistinct("k", "c", 2, 30), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(allowDistinct("k", "c", 2, 30));
});
