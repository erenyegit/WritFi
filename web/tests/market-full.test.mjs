// node --test web/tests
//
// Earn with no room left for anyone: when the market counts as full, which
// settlement is named, and that the ticket and the page say it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(s, c, next) {
    if (s.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(s) && c.parentURL?.startsWith("file:")) {
      const url = new URL(`${s}.ts`, c.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, c);
    }
    return next(s, c);
  },
});
const { marketFull, marketFullText, reopensAfter } = await import("../lib/marketFull.ts");

const at = (iso) => Date.parse(iso) / 1000;
const limits = (open, over = {}) => ({ openNotionalUsdc: open, maxTotalNotionalUsdc: 2_500_000, minNotionalUsdc: 10, ...over });

test("full is when the smallest position no longer fits, and not before", () => {
  assert.equal(marketFull(limits(2_499_993.55)), true); // 28 December
  assert.equal(marketFull(limits(2_500_000)), true);
  assert.equal(marketFull(limits(2_600_000)), true, "a cap lowered under what is open");
  assert.equal(marketFull(limits(2_499_990)), false, "exactly the smallest position");
  assert.equal(marketFull(limits(2_400_000)), false);
  assert.equal(marketFull(null), false, "limits that could not be read are not a full market");
  assert.equal(marketFull(limits(0, { maxTotalNotionalUsdc: 0 })), false);
});

test("the settlement named is the next Friday's, and still that one while it pays out", () => {
  const jan1 = at("2027-01-01T08:00:00Z");
  assert.equal(reopensAfter(at("2026-12-28T20:14:00Z")), jan1);
  assert.equal(reopensAfter(jan1 - 1), jan1);
  assert.equal(reopensAfter(jan1), jan1);
  assert.equal(reopensAfter(at("2027-01-01T13:59:59Z")), jan1);
  assert.equal(reopensAfter(at("2027-01-01T14:00:00Z")), at("2027-01-08T08:00:00Z"));
});

test("the text says it is full, when it is expected to reopen, and that open positions are not affected", () => {
  assert.equal(
    marketFullText(at("2026-12-28T20:14:00Z")),
    "Earn is full right now. New positions are expected to reopen after the 1 January settlement. Your open positions are not affected.",
  );
});
