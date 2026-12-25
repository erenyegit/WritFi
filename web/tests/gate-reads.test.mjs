// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// What the Earn gate's chain reads cost in requests (lib/desk/view.ts,
// lib/desk/book.ts), counted at a local fake endpoint that answers the core's
// calls through multicall3. Before this change one wallet-room read was three
// requests and 400 writers at once sent 1,200, 400 of them the same block;
// 50 quotes arriving while the cached book was out of date sent 50 book reads.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, toHex } from "viem";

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
const { coreAbi } = await import("../lib/abi.ts");

const T = Math.floor(Date.now() / 1000);
const PER_WRITER = 10;
const OPEN_EVERY = 3; // every third position is open, the rest settled
const MAKER_FREE = { usdc: 70_000_000_000n, btc: 150_000_000n };
const USED = new Set(); // slot nonces the fake says are used
const asked = []; // position ids asked for
const count = { block: 0, call: 0 };
let mode = "answer";

function inner(data) {
  // Multicall3's own clock, should the book read ask for its block time.
  if (data.startsWith("0x0f28c97d")) return encodeAbiParameters([{ type: "uint256" }], [BigInt(T)]);
  const { functionName, args } = decodeFunctionData({ abi: coreAbi, data });
  const r = (result) => encodeFunctionResult({ abi: coreAbi, functionName, result });
  switch (functionName) {
    case "getWriterPositionIds": {
      const base = BigInt(parseInt(args[0].slice(-6), 16)) * 1_000n;
      return r(Array.from({ length: PER_WRITER }, (_, i) => base + BigInt(i)));
    }
    case "makers":
      return r(["0x" + "5".repeat(40), MAKER_FREE.usdc, 0n, MAKER_FREE.btc, 0n, true, 10n ** 12n]);
    case "usedNonces":
      return r(USED.has(args[1]));
    case "getPosition":
      asked.push(args[0]);
      return r({
        writer: "0x" + "1".repeat(40),
        maker: "0x" + "5".repeat(40),
        isPut: true,
        strike: 50_000n * 10n ** 8n,
        qty: 100_000n, // 0.001 BTC: 50 USDC notional
        expiry: BigInt(T + 600),
        collateral: 50_000_000n,
        premium: 100_000n,
        settlementPrice: 0n,
        assigned: false,
        state: args[0] % BigInt(OPEN_EVERY) === 0n ? 1 : 2,
      });
    case "minTenor":
    case "maxTenor":
      return r(60n);
    case "paused":
      return r(false);
    default:
      return r(1n);
  }
}

function answer(data) {
  const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
  if (functionName !== "aggregate3") return inner(data);
  return encodeFunctionResult({
    abi: multicall3Abi,
    functionName,
    result: args[0].map((c) => ({ success: true, returnData: inner(c.callData) })),
  });
}

const ZERO = "0x" + "0".repeat(64);
const block = () => ({
  number: toHex(1_000n), hash: "0x" + "1".repeat(64), parentHash: ZERO, timestamp: toHex(BigInt(T)),
  nonce: "0x0000000000000000", sha3Uncles: ZERO, logsBloom: "0x" + "0".repeat(512), transactionsRoot: ZERO,
  stateRoot: ZERO, receiptsRoot: ZERO, miner: "0x" + "0".repeat(40), difficulty: "0x0", totalDifficulty: "0x0",
  extraData: "0x", size: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", baseFeePerGas: "0x1", transactions: [], uncles: [],
});

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body);
    let out;
    if (mode === "rate-limited") out = { jsonrpc: "2.0", id, error: { code: -32016, message: "over rate limit" } };
    else if (method === "eth_getBlockByNumber") {
      count.block++;
      out = { jsonrpc: "2.0", id, result: block() };
    } else if (method === "eth_call") {
      count.call++;
      out = { jsonrpc: "2.0", id, result: answer(params[0].data) };
    } else out = { jsonrpc: "2.0", id, result: "0x164ce" };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.RPC_FALLBACK_URL = "none";
process.env.BETA_FLOOR_USDC = "250";
process.env.EARN_WALLET_CAP_USDC = "1000000";
const { readBook } = await import("../lib/desk/book.ts");
const { forgetView, HEAD_MS, LimitsUnavailable, viewFor } = await import("../lib/desk/view.ts");
const { _resetHolds, admit, noncesOf } = await import("../lib/desk/admission.ts");
const { holdLimits } = await import("../lib/desk/access.ts");

const writer = (i) => "0x" + "ab".repeat(17) + i.toString(16).padStart(6, "0");
const counted = async (fn) => {
  const before = { ...count };
  await fn();
  return { block: count.block - before.block, call: count.call - before.call };
};
const nextHead = () => new Promise((r) => setTimeout(r, HEAD_MS + 50));

test("50 quotes arriving with no fresh book share one book read", async () => {
  assert.deepEqual(await counted(() => Promise.all(Array.from({ length: 50 }, () => readBook()))), { block: 0, call: 1 });
});

test("one read: the block, then one multicall for ids, maker and nonces, then the positions", async () => {
  await nextHead();
  let view;
  assert.deepEqual(await counted(async () => (view = await viewFor(writer(1)))), { block: 1, call: 2 });
  assert.equal(view.at, T);
  assert.equal(view.makerUsdcFree, MAKER_FREE.usdc);
  assert.equal(view.makerBtcFree, MAKER_FREE.btc);
  // ids 1000..1009, open when divisible by 3: 1002, 1005, 1008.
  assert.equal(view.writerOpen, 3);
  assert.equal(view.writerOpenNotional, 3n * 50_000_000n);
});

test("400 writers at once: one block read and two calls each", async () => {
  await nextHead();
  const views = Array.from({ length: 400 }, (_, i) => () => viewFor(writer(100 + i)));
  let got;
  assert.deepEqual(await counted(async () => (got = await Promise.all(views.map((v) => v())))), { block: 1, call: 800 });
  // One block for all, but each writer's own positions: ids base..base+9 with
  // base = 1000 x the writer's suffix, open when divisible by 3.
  got.forEach((view, i) => {
    const base = (100 + i) * 1000;
    const open = Array.from({ length: PER_WRITER }, (_, k) => base + k).filter((id) => id % OPEN_EVERY === 0).length;
    assert.equal(view.at, T);
    assert.equal(view.writerOpen, open, `writer ${100 + i}`);
    assert.equal(view.writerOpenNotional, BigInt(open) * 50_000_000n);
  });
  assert.ok(new Set(got.map((v) => v.writerOpen)).size > 1, "the writers differ, so a mix-up would show");
});

test("a writer with held quotes: their used nonces come back in the same multicall, in order", async () => {
  _resetHolds();
  const w = writer(9_000);
  let n = 10n;
  const limits = holdLimits("public");
  const v = { at: T, makerUsdcFree: MAKER_FREE.usdc, makerBtcFree: MAKER_FREE.btc, writerOpen: 0, writerOpenNotional: 0n, used: new Set() };
  const ask = (ticket) => ({ writer: w, maker: "0x" + "5".repeat(40), ticket, btc: 100_000n, usdc: 1_000_000n, deadline: T + 30, notional: 50_000_000n, isPut: true });
  for (const t of ["a", "b"]) admit(ask(t), v, limits, T * 1000, () => ++n);
  const slots = noncesOf(w);
  assert.equal(slots.length, 2);
  USED.add(slots[1].nonce);
  await nextHead();
  let view;
  assert.deepEqual(await counted(async () => (view = await viewFor(w))), { block: 1, call: 2 });
  assert.deepEqual([...view.used], [slots[1].nonce]);
  _resetHolds();
});

test("a settled position is read once; the ones still open every time", async () => {
  await nextHead();
  const w = writer(500);
  const first = await viewFor(w);
  forgetView(w);
  asked.length = 0;
  const again = await viewFor(w);
  assert.deepEqual([again.writerOpen, again.writerOpenNotional], [first.writerOpen, first.writerOpenNotional]);
  assert.equal(asked.length, first.writerOpen);
});

test("a refusing endpoint: the gate's error keeps what it said, without the URL", async () => {
  await nextHead();
  mode = "rate-limited";
  try {
    const err = await viewFor(writer(99_999)).then(() => assert.fail("should fail"), (e) => e);
    assert.ok(err instanceof LimitsUnavailable);
    assert.equal(err.message, "RPC Request failed. (over rate limit)");
  } finally {
    mode = "answer";
  }
});
