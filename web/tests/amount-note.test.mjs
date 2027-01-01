// node --test web/tests
//
// Whatever is wrong with an amount typed on Earn, the page says what, and the
// least the chosen target needs.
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
const { amountNote } = await import("../lib/amountNote.ts");
const { budgetToSize, parseBudget } = await import("../lib/earnScenario.ts");

const usdc = (text, strike = 43_000) => {
  const budget = parseBudget(text);
  return { unit: "USDC", text, budget, size: budget === null ? "" : budgetToSize(budget, strike) };
};
const btc = (text, size = text) => ({ unit: "BTC", text, size, budget: null });

test("a budget under the target's minimum says so, with the minimum", () => {
  const note = amountNote(usdc("1"), 43_000, 0.001);
  assert.equal(note.kind, "small");
  assert.equal(note.text, "1.00 USDC is not enough for the $43,000 target. The minimum budget is 43.00 USDC.");
});

test("the minimum itself is enough, a cent less is not", () => {
  assert.equal(amountNote(usdc("43"), 43_000, 0.001), null);
  assert.equal(amountNote(usdc("42.99"), 43_000, 0.001).kind, "small");
  assert.ok(Number(usdc("43").size) >= 0.001, "the named minimum really buys the smallest size");
});

test("an amount of BTC is held to the same minimum", () => {
  assert.equal(amountNote(btc("0.0005"), 43_000, 0.001).text, "0.0005 BTC is not enough for the $43,000 target. The minimum is 0.001 BTC.");
  assert.equal(amountNote(btc("0.001"), 43_000, 0.001), null);
});

test("nothing typed and something that is no amount are told apart", () => {
  assert.equal(amountNote(usdc(""), 43_000, 0.001).kind, "empty");
  assert.equal(amountNote(usdc("abc"), 43_000, 0.001).kind, "invalid");
  assert.equal(amountNote(btc(""), 43_000, 0.001).kind, "empty");
  assert.equal(amountNote(btc("0.00001", ""), 43_000, 0.001).kind, "invalid");
});

test("limits that are not known yet name no minimum", () => {
  assert.equal(amountNote(usdc("1"), 43_000, NaN), null);
  assert.equal(amountNote(btc("0.0001"), 43_000, NaN), null);
});
