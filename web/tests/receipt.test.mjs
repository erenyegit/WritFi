// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// viem's own replacement detection against a small fake chain: what the app
// makes of a transaction the wallet sped up or cancelled.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createPublicClient, custom, defineChain } from "viem";

import { finalReceipt } from "../lib/receipt.ts";

const h = (b) => "0x" + b.repeat(32);
const from = "0x" + "11".repeat(20);
const core = "0x" + "22".repeat(20);
const FIRST = h("a1");
const SECOND = h("b2");
const chain = defineChain({
  id: 91342, name: "fake", nativeCurrency: { name: "E", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["http://x"] } },
});
const tx = (hash, over) => ({
  hash, from, to: core, nonce: "0x5", value: "0x0", input: "0x1234", gas: "0x5208", gasPrice: "0x1", type: "0x0",
  v: "0x1b", r: "0x1", s: "0x1", blockNumber: null, blockHash: null, transactionIndex: null, ...over,
});

/** The first transaction never lands; `replacement` is mined with its nonce. Null: the first one lands. */
function client(replacement) {
  const landed = replacement ? SECOND : FIRST;
  const mined = { blockNumber: "0x10", blockHash: h("cc"), transactionIndex: "0x0" };
  return createPublicClient({
    chain,
    pollingInterval: 20,
    transport: custom({
      request: async ({ method, params }) => {
        if (method === "eth_blockNumber") return "0x10";
        if (method === "eth_getTransactionByHash") return tx(FIRST);
        if (method === "eth_getTransactionReceipt") {
          if (params[0] !== landed) return null;
          return {
            ...mined, transactionHash: landed, status: "0x1", logs: [], from, to: core, gasUsed: "0x1", cumulativeGasUsed: "0x1",
            effectiveGasPrice: "0x1", logsBloom: "0x", type: "0x0", contractAddress: null,
          };
        }
        if (method === "eth_getBlockByNumber") {
          return { number: "0x10", hash: h("cc"), timestamp: "0x1", gasLimit: "0x1", gasUsed: "0x1", size: "0x1", difficulty: "0x0",
            totalDifficulty: "0x0", baseFeePerGas: "0x1", transactions: replacement ? [tx(SECOND, { ...mined, ...replacement })] : [] };
        }
        throw new Error(`unexpected ${method}`);
      },
    }, { retryCount: 0 }),
  });
}

test("a transaction cancelled in the wallet is not a success", async () => {
  await assert.rejects(finalReceipt(client({ to: from, input: "0x" }), FIRST), /You cancelled this transaction/);
});

test("nor is a different one sent in its place", async () => {
  await assert.rejects(finalReceipt(client({ to: "0x" + "33".repeat(20), input: "0x99" }), FIRST), /a different transaction/);
});

test("a sped-up one succeeds, under the hash that landed", async () => {
  const receipt = await finalReceipt(client({ gasPrice: "0x9" }), FIRST);
  assert.equal(receipt.transactionHash, SECOND);
});

test("an untouched one succeeds under its own", async () => {
  assert.equal((await finalReceipt(client(null), FIRST)).transactionHash, FIRST);
});
