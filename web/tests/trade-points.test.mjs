// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TRADE_TIERS,
  describeTradeTiers,
  EXTRA_POSITIONS_PER_DAY,
  extraPositionWp,
  extraTradePoints,
  LEGACY_EXTRA_POSITION_WP,
  MAX_EXTRA_WP_PER_DAY,
  maxWpPerDay,
  parseTiersFrom,
  parseTradeTiers,
  BEFORE_TIERS,
  TRADE_TIERS,
  TRADE_TIERS_FROM,
  tiersStartLabel,
  tradeTiersAt,
} from "../lib/early/tradePoints.ts";

test("the day's extra positions: the first 2 bring 50 each, the next 8 bring 40 each, 420 at most", () => {
  assert.deepEqual(TRADE_TIERS, DEFAULT_TRADE_TIERS);
  assert.equal(EXTRA_POSITIONS_PER_DAY, 10);
  assert.equal(MAX_EXTRA_WP_PER_DAY, 420);
  assert.deepEqual(
    Array.from({ length: 12 }, (_, i) => extraPositionWp(i)),
    [50, 50, 40, 40, 40, 40, 40, 40, 40, 40, 0, 0],
  );
  assert.equal(describeTradeTiers(), "+50 WP each for the first 2, then +40 WP each for the next 8");
});

test("tiers read from count x WP; anything else keeps the defaults", () => {
  assert.deepEqual(parseTradeTiers("2x50,8x40"), [
    { positions: 2, wp: 50 },
    { positions: 8, wp: 40 },
  ]);
  assert.deepEqual(parseTradeTiers(" 3 X 30 , 2x0 "), [
    { positions: 3, wp: 30 },
    { positions: 2, wp: 0 },
  ]);
  for (const bad of [undefined, null, "", " ", "2x50,", "0x50", "2x-5", "2x5.5", "two x50", "2x50;8x40", "101x1", "60x1,41x1", "1x10001"]) {
    assert.equal(parseTradeTiers(bad), null, String(bad));
  }
  const custom = parseTradeTiers("1x30,2x20");
  assert.deepEqual([0, 1, 2, 3].map((i) => extraPositionWp(i, custom)), [30, 20, 20, 0]);
  assert.equal(describeTradeTiers([{ positions: 10, wp: 50 }]), "+50 WP each, for up to 10");
});

test("the build's NEXT_PUBLIC_EARLY_TRADE_TIERS sets the tiers, the daily cap and the page's words", () => {
  const file = fileURLToPath(new URL("../lib/early/tradePoints.ts", import.meta.url));
  const read = (value) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const m = await import(${JSON.stringify(file)}); console.log(JSON.stringify([m.EXTRA_POSITIONS_PER_DAY, m.MAX_EXTRA_WP_PER_DAY, m.describeTradeTiers()]))`,
        ],
        { env: { ...process.env, NEXT_PUBLIC_EARLY_TRADE_TIERS: value }, encoding: "utf8" },
      ),
    );
  assert.deepEqual(read("1x30,4x20"), [5, 110, "+30 WP each for the first 1, then +20 WP each for the next 4"]);
  assert.deepEqual(read("nonsense"), [10, 420, "+50 WP each for the first 2, then +40 WP each for the next 8"]);
  assert.deepEqual(read(""), [10, 420, "+50 WP each for the first 2, then +40 WP each for the next 8"]);
});

test("extra WP so far: rows from before tiers at 50 each (the first was the step), rows since at their own WP", () => {
  assert.equal(LEGACY_EXTRA_POSITION_WP, 50);
  // No positions; only the step.
  assert.equal(extraTradePoints({ legacyCredited: 0, wp: 0 }), 0);
  assert.equal(extraTradePoints({ legacyCredited: 1, wp: 0 }), 0);
  // 1 step + 10 extra before tiers: 500, unchanged by tiers.
  assert.equal(extraTradePoints({ legacyCredited: 11, wp: 0 }), 500);
  // ... then a day of tiers on top.
  assert.equal(extraTradePoints({ legacyCredited: 11, wp: 420 }), 920);
  // A wallet that started after tiers: its first row keeps 0, the rest their own.
  assert.equal(extraTradePoints({ legacyCredited: 0, wp: 140 }), 140);
});

test("the tiers start at 00:00 UTC on 21 December 2026; before that, 10 extra positions at 50 each", () => {
  assert.equal(TRADE_TIERS_FROM, Date.UTC(2026, 11, 21));
  assert.equal(tiersStartLabel(), "21 December");
  assert.deepEqual(tradeTiersAt(TRADE_TIERS_FROM - 1), BEFORE_TIERS);
  assert.deepEqual(tradeTiersAt(TRADE_TIERS_FROM), TRADE_TIERS);
  assert.equal(maxWpPerDay(BEFORE_TIERS), 500);
  assert.equal(describeTradeTiers(BEFORE_TIERS), "+50 WP each, for up to 10");
});

test("a start day reads only as YYYY-MM-DD, a real day; anything else keeps the default", () => {
  assert.equal(parseTiersFrom("2026-12-22"), Date.UTC(2026, 11, 22));
  for (const bad of ["", "2026-12-32", "2026-02-30", "2026-12-21T12:00:00Z", "21/12/2026", null, undefined]) {
    assert.equal(parseTiersFrom(bad), null, String(bad));
  }
  const file = fileURLToPath(new URL("../lib/early/tradePoints.ts", import.meta.url));
  const from = (value) =>
    Number(
      execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(file)}); console.log(m.TRADE_TIERS_FROM)`], {
        env: { ...process.env, NEXT_PUBLIC_EARLY_TRADE_TIERS_FROM: value },
        encoding: "utf8",
      }),
    );
  assert.equal(from("2027-01-04"), Date.UTC(2027, 0, 4));
  assert.equal(from("soon"), Date.UTC(2026, 11, 21));
});

