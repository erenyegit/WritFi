// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// A whole keeper run (lib/desk/keeper.ts runKeeper) against a small fake chain
// and a fake Hermes: what it sends, and what one bad position, a refused price
// or a dropped transaction does to the rest of the run.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, keccak256, multicall3Abi, parseTransaction, toHex } from "viem";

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
const { coreAbi, settleAbi } = await import("../lib/abi.ts");

const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
/** id (from 1) -> { expiry, open } */
let book = [];
let refusedPrice = new Set(); // expiries whose price the oracle refuses
let lost = new Set(); // which sends (from 1) the chain drops
let sends = [];
let nonce = 0;
let beforeSimulation = null;
let simulations = 0;
/** How long a transaction takes to get its receipt. */
let mineMs = 0;
/** Refuse this many questions for a receipt, as an endpoint over its rate limit does. */
let receiptRefusals = 0;
const mined = new Map();

const row = (p) => ({
  writer: "0x" + "1".repeat(40), maker: "0x" + "5".repeat(40), isPut: true, strike: 50_000n * 10n ** 8n, qty: 100_000n,
  expiry: BigInt(p?.expiry ?? 0), collateral: 50_000_000n, premium: 100_000n, settlementPrice: 0n, assigned: false,
  state: p ? (p.open ? 1 : 2) : 0,
});
const ZERO = "0x" + "0".repeat(64);
const height = () => toHex(BigInt(Math.floor(Date.now() / 100))); // a block every 100 ms
const block = () => ({
  number: height(), hash: "0x" + "1".repeat(64), parentHash: ZERO, timestamp: toHex(BigInt(nowS())),
  nonce: "0x0000000000000000", sha3Uncles: ZERO, logsBloom: "0x" + "0".repeat(512), transactionsRoot: ZERO, stateRoot: ZERO,
  receiptsRoot: ZERO, miner: "0x" + "0".repeat(40), difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", size: "0x0",
  gasLimit: "0x1c9c380", gasUsed: "0x0", baseFeePerGas: "0x1", transactions: [], uncles: [],
});
const revert = (errorName) => ({ error: { code: 3, message: "execution reverted", data: encodeErrorResult({ abi: settleAbi, errorName }) } });

function settleMany(ids) {
  const expiry = book[Number(ids[0]) - 1]?.expiry;
  if (refusedPrice.has(expiry)) return "ConfidenceTooWide";
  for (const id of ids) {
    const p = book[Number(id) - 1];
    if (!p?.open || p.expiry !== expiry) return "PositionNotOpen";
  }
  return null;
}
function call(data) {
  const { functionName, args } = decodeFunctionData({ abi: coreAbi, data });
  const ok = (result) => ({ result: encodeFunctionResult({ abi: coreAbi, functionName, result }) });
  if (functionName === "nextPositionId") return ok(BigInt(book.length + 1));
  if (functionName === "minTenor") return ok(1_200n);
  if (functionName === "getPosition") return ok(row(book[Number(args[0]) - 1]));
  if (functionName === "getPositions") return ok(book.slice(Number(args[0]) - 1, Number(args[0] + args[1]) - 1).map(row));
  if (functionName === "settleMany") {
    simulations++;
    beforeSimulation?.(simulations);
    const why = settleMany(args[0]);
    return why ? revert(why) : { result: "0x" };
  }
  throw new Error(functionName);
}
function answer(method, params) {
  switch (method) {
    case "eth_getBlockByNumber": return { result: block() };
    case "eth_blockNumber": return { result: height() };
    case "eth_chainId": return { result: "0x164ce" };
    case "eth_getTransactionCount": return { result: toHex(nonce) };
    case "eth_estimateGas": return { result: "0x300000" };
    case "eth_gasPrice":
    case "eth_maxPriorityFeePerGas": return { result: "0x1" };
    case "eth_call": {
      if (params[0].to.toLowerCase() !== "0xca11bde05977b3631167028862be2a173976ca11") return call(params[0].data);
      const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
      const result = args[0].map((c) => ({ success: true, returnData: call(c.callData).result }));
      return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result }) };
    }
    case "eth_sendRawTransaction": {
      const tx = parseTransaction(params[0]);
      const { args } = decodeFunctionData({ abi: coreAbi, data: tx.data });
      const hash = keccak256(params[0]);
      sends.push({ ids: args[0].map(Number), nonce: tx.nonce ?? 0 });
      if (lost.has(sends.length)) return { result: hash };
      nonce = (tx.nonce ?? 0) + 1;
      const why = settleMany(args[0]);
      if (!why) for (const id of args[0]) book[Number(id) - 1].open = false;
      mined.set(hash, { status: why ? "0x0" : "0x1", at: Date.now() + mineMs });
      return { result: hash };
    }
    case "eth_getTransactionByHash": return { result: null };
    case "eth_getTransactionReceipt": {
      if (receiptRefusals-- > 0) return { error: { code: -32016, message: "over rate limit" } };
      const { status, at } = mined.get(params[0]) ?? {};
      if (!status || Date.now() < at) return { result: null };
      return { result: {
        transactionHash: params[0], transactionIndex: "0x0", blockHash: "0x" + "1".repeat(64), blockNumber: height(),
        from: "0x" + "2".repeat(40), to: "0x" + "3".repeat(40), cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1",
        contractAddress: null, logs: [], logsBloom: "0x" + "0".repeat(512), status, type: "0x2",
      } };
    }
    default: return { error: { code: -32601, message: `the method ${method} does not exist/is not available` } };
  }
}
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params) }));
  });
});
const hermes = createServer((req, res) =>
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ binary: { encoding: "hex", data: ["504e4155"] }, parsed: [] })),
);
for (const s of [server, hermes]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
after(() => [server, hermes].forEach((s) => s.close()));

process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.RPC_FALLBACK_URL = "none";
process.env.HERMES_URL = `http://127.0.0.1:${hermes.address().port}`;
process.env.PYTH_API_KEY = "test";
process.env.KEEPER_PRIVATE_KEY = "0x" + "11".repeat(32); // a test value: no funds anywhere
const { _resetScans, BATCH, recentDue, runKeeper } = await import("../lib/desk/keeper.ts");

const write = (n, expiry) => {
  for (let i = 0; i < n; i++) book.push({ expiry, open: true });
};
const left = () => book.filter((p) => p.open).length;

beforeEach(() => {
  _resetScans([5]);
  [book, sends, simulations, beforeSimulation] = [[], [], 0, null];
  refusedPrice = new Set();
  lost = new Set();
  mineMs = 0;
  receiptRefusals = 0;
});

test("a run settles every due position, a batch at a time, and leaves the rest", async () => {
  write(BATCH * 2 + 7, nowS() - 600);
  write(3, nowS() + DAY);
  const report = await runKeeper();
  assert.deepEqual(sends.map((s) => s.ids.length), [BATCH, BATCH, 7]);
  assert.deepEqual(sends.map((s) => s.nonce), [sends[0].nonce, sends[0].nonce + 1, sends[0].nonce + 2]);
  assert.equal(report.failed.length, 0);
  assert.equal(left(), 3);
});

test("a receipt is looked for well before four seconds have gone by", async () => {
  write(BATCH * 3, nowS() - 600);
  mineMs = 300;
  const start = Date.now();
  await runKeeper();
  assert.ok(Date.now() - start < 4_000, `three batches took ${Date.now() - start} ms`);
});

test("positions someone else settles during the run cost the others nothing", async () => {
  write(BATCH * 3, nowS() - 600);
  // While the first batch goes out, somebody settles one position of each of the next two.
  beforeSimulation = (n) => {
    if (n === 1) book[BATCH + 4].open = book[BATCH * 2 + 9].open = false;
  };
  const report = await runKeeper();
  assert.deepEqual(sends.map((s) => s.ids.length), [BATCH, BATCH - 1, BATCH - 1]);
  assert.equal(report.failed.length, 0);
  assert.equal(left(), 0);
});

test("what a run settled is not overdue in the scan it kept", async () => {
  write(BATCH + 1, nowS() - 1_200);
  await runKeeper();
  const { groups, source } = await recentDue(nowS() - 600);
  assert.equal(source, "kept");
  assert.deepEqual(groups, []);
});

test("a price the oracle refuses is tried once, and the next expiry still settles", async () => {
  const bad = nowS() - 7_200;
  write(BATCH * 4, bad);
  write(5, nowS() - 600);
  refusedPrice.add(bad);
  const report = await runKeeper();
  assert.equal(simulations, 2, "one for the refused expiry, one for the good one");
  assert.deepEqual(sends.map((s) => s.ids.length), [5]);
  assert.deepEqual(report.failed.map((f) => [f.expiry, f.ids.length]), [[bad, BATCH * 4]]);
  assert.match(report.failed[0].error, /ConfidenceTooWide/);
});

test("a dropped transaction ends the run, and the next one takes its nonce again", { timeout: 60_000 }, async () => {
  write(BATCH * 3, nowS() - 600);
  lost.add(2);
  const first = await runKeeper();
  assert.equal(sends.length, 2, "nothing is sent behind the gap");
  assert.equal(first.failed.length, 1);
  const second = await runKeeper();
  assert.equal(sends[2].nonce, sends[1].nonce);
  assert.equal(second.failed.length, 0);
  assert.equal(left(), 0);
});

test("an endpoint that refuses to look for a receipt does not end the run", { timeout: 60_000 }, async () => {
  write(BATCH * 3, nowS() - 600);
  receiptRefusals = 6;
  const report = await runKeeper();
  assert.deepEqual(sends.map((s) => s.ids.length), [BATCH, BATCH, BATCH]);
  assert.equal(report.failed.length, 0);
  assert.equal(left(), 0);
});

test("a settlement whose block is replaced afterwards is found and sent again", async () => {
  write(3, nowS() - 600);
  write(3_000, nowS() + DAY); // the settled ones are not among the newest ids, which every scan reads
  await runKeeper();
  for (const p of book.slice(0, 3)) p.open = true;
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  try {
    const report = await runKeeper();
    assert.deepEqual(report.settled.flatMap((s) => s.ids), ["1", "2", "3"]);
  } finally {
    mock.timers.reset();
  }
});
