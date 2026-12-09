// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// How the keeper picks its nonces (Nonces and nonceTooLow in
// lib/desk/rpcFallback.ts). keeper-send.test.mjs sends through a node whose
// transaction count lags, on anvil.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BaseError, NonceTooLowError, TransactionExecutionError } from "viem";

import { Nonces, nonceTooLow } from "../lib/desk/rpcFallback.ts";

const T = 1_800_000_000_000;

test("a pending count that does not have the last send yet gives the next nonce, not the same one", () => {
  const n = new Nonces();
  assert.equal(n.pick(337, T), 337, "nothing sent yet: the node's count");
  n.used(337, T);
  // 19:40 on 8 December: the node still said 337 right after 337 went out.
  assert.equal(n.pick(337, T + 2_000), 338);
  n.used(338, T + 2_000);
  assert.equal(n.pick(337, T + 4_000), 339);
});

test("a node ahead of this process wins: another sender used nonces this process did not", () => {
  const n = new Nonces();
  n.used(10, T);
  assert.equal(n.pick(14, T + 1_000), 14);
  n.used(14, T + 1_000);
  assert.equal(n.pick(14, T + 2_000), 15);
});

test("a send the node still does not count after staleMs was dropped: its nonce is used again", () => {
  const n = new Nonces(60_000);
  n.used(50, T);
  assert.equal(n.pick(50, T + 60_000), 51, "within staleMs: still trusted as sent");
  assert.equal(n.pick(50, T + 60_001), 50, "past it: the node's count, so no gap is left");
  assert.equal(n.pick(50, T + 60_002), 50);
});

test("a nonce the node says is used raises the floor past it", () => {
  const n = new Nonces();
  assert.equal(n.pick(5, T), 5);
  n.used(5, T); // refused as too low: someone else used it
  assert.equal(n.pick(5, T + 100), 6);
  n.used(3, T + 200); // an older one never lowers it
  assert.equal(n.pick(5, T + 300), 6);
});

test("nonceTooLow knows the node's refusal, and nothing else", () => {
  assert.equal(nonceTooLow(new NonceTooLowError({ nonce: 337 })), true);
  const wrapped = new TransactionExecutionError(new NonceTooLowError({ nonce: 337 }), { account: { address: "0x" + "1".repeat(40) }, chain: undefined });
  assert.equal(nonceTooLow(wrapped), true);
  assert.equal(nonceTooLow(new BaseError("RPC Request failed.", { details: "nonce too low: next nonce 338, tx nonce 337" })), true);
  assert.equal(nonceTooLow(new Error("NONCE_EXPIRED")), true);
  assert.equal(nonceTooLow(new BaseError("RPC Request failed.", { details: "over rate limit" })), false);
  assert.equal(nonceTooLow(new Error("insufficient funds for gas * price + value")), false);
  assert.equal(nonceTooLow(new Error("replacement transaction underpriced")), false);
});
