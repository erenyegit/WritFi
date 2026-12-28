// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// A public quote from the request to the signature (lib/desk/gate.ts quoteFor)
// against a small fake chain, with every price source refused but Coinbase's
// place taken by a fixed spot. What one stranger can do to another wallet's
// quotes, and which expiries are quoted.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, toHex } from "viem";

const app = new URL("../lib/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/server") return next("next/server.js", context);
    if (specifier.startsWith("@/")) return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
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

const nowS = () => Math.floor(Date.now() / 1000);
const used = new Set();
let openInterest = 0n;

function inner(data) {
  if (data.startsWith("0x0f28c97d")) return encodeAbiParameters([{ type: "uint256" }], [BigInt(nowS())]);
  const { functionName, args } = decodeFunctionData({ abi: coreAbi, data });
  const r = (result) => encodeFunctionResult({ abi: coreAbi, functionName, result });
  switch (functionName) {
    case "getWriterPositionIds": return r([]);
    case "makers": return r(["0x" + "5".repeat(40), 1_000_000_000_000n, 0n, 1_000_000_000n, 0n, true, 0n]);
    case "usedNonces": return r(used.has(args[1]));
    case "minTenor": return r(600n);
    case "maxTenor": return r(30n * 86_400n);
    case "minPositionNotional": return r(10_000_000n);
    case "maxPositionNotional": return r(100_000_000_000n);
    case "maxTotalNotional": return r(1_000_000_000_000n);
    case "totalOpenNotional": return r(openInterest);
    case "paused": return r(false);
    default: throw new Error(functionName);
  }
}
const ZERO = "0x" + "0".repeat(64);
const block = () => ({
  number: toHex(1_000n), hash: "0x" + "1".repeat(64), parentHash: ZERO, timestamp: toHex(BigInt(nowS())),
  nonce: "0x0000000000000000", sha3Uncles: ZERO, logsBloom: "0x" + "0".repeat(512), transactionsRoot: ZERO,
  stateRoot: ZERO, receiptsRoot: ZERO, miner: "0x" + "0".repeat(40), difficulty: "0x0", totalDifficulty: "0x0",
  extraData: "0x", size: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", baseFeePerGas: "0x1", transactions: [], uncles: [],
});
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body);
    let result = "0x164ce";
    if (method === "eth_getBlockByNumber") result = block();
    if (method === "eth_call") {
      const call = params[0];
      if (call.to.toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11") {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
        const rows = args[0].map((c) => ({ success: true, returnData: inner(c.callData) }));
        result = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: rows });
      } else result = inner(call.data);
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.RPC_FALLBACK_URL = "none";
process.env.DERIBIT_URL = "http://127.0.0.1:1";
process.env.QUOTER_PRIVATE_KEY = "0x" + "22".repeat(32); // a test value: no funds anywhere
process.env.BETA_FLOOR_BTC = "0.05";
process.env.EARN_WALLET_CAP_USDC = "2000";
// Held quotes wait a quote lifetime after a start (gate.ts): this process "started" long ago.
process.uptime = () => 3_600;
const { NextRequest } = await import("next/server.js");
const { quoteFailure, quoteFor } = await import("../lib/desk/gate.ts");
const { _resetHolds } = await import("../lib/desk/admission.ts");
const { forgetView } = await import("../lib/desk/view.ts");
const { assertListed, QuoteError } = await import("../lib/desk/quote.ts");
const { MIN_LEAD_SEC, upcomingExpiries } = await import("../lib/expiry.ts");

const SPOT = 100_000;
const W = (c) => "0x" + c.repeat(40);
const VICTIM = W("a");
let client = 0;
const from = (ip) => new NextRequest("http://writ.test/api/quote", { headers: { "x-forwarded-for": ip } });
const ask = (writer, strikeUsd, qtyBtc = 0.02) => ({ writer, isPut: true, strikeUsd, qtyBtc, expiry: upcomingExpiries(nowS())[0] });
const quote = (ip, q) => quoteFor(from(ip), q, SPOT, "quote");

beforeEach(() => {
  _resetHolds();
  used.clear();
  openInterest = 0n;
  forgetView(VICTIM);
  client++;
});

test("a stranger's quotes in a wallet's name do not turn the wallet away", async () => {
  const theirs = await quote(`9.9.${client}.1`, ask(VICTIM, 99_000));
  const own = await quote(`9.9.${client}.2`, ask(VICTIM, 98_000));
  assert.equal(own.quote.nonce, theirs.quote.nonce, "only one of the two can land");
});

test("a new question right after a trade is not signed with the nonce the trade used", async () => {
  const ip = `9.9.${client}.1`;
  const first = await quote(ip, ask(VICTIM, 99_000));
  // It lands; the reads kept for this wallet are from before that.
  used.add(BigInt(first.quote.nonce));
  const next = await quote(ip, ask(VICTIM, 98_000));
  assert.notEqual(next.quote.nonce, first.quote.nonce);
});

test("one client cannot hold quotes for wallet after wallet; another client is not affected", async (t) => {
  const ip = `9.9.${client}.1`;
  process.env.QUOTE_WRITERS_PER_IP = "5"; // read at each request
  t.after(() => delete process.env.QUOTE_WRITERS_PER_IP);
  for (const c of ["1", "2", "3", "4", "5"]) await quote(ip, ask(W(c), 99_000, 0.001));
  await assert.rejects(quote(ip, ask(W("6"), 99_000, 0.001)), (e) => e instanceof QuoteError && e.status === 429);
  await quote(ip, ask(W("1"), 98_000, 0.001)); // a wallet it already asked for
  await quote(`9.9.${client}.2`, ask(W("6"), 99_000, 0.001));
});

test("quotes that fit the open-interest cap one by one are not signed past it together", async () => {
  openInterest = 1_000_000_000_000n - 3_000_000_000n; // 3,000 USDC of room
  forgetView(W("7"));
  forgetView(W("8"));
  // The book is kept for some seconds; let this one be read again.
  await new Promise((r) => setTimeout(r, 4_100));
  await quote(`9.9.${client}.1`, ask(W("7"), 99_000));
  await assert.rejects(quote(`9.9.${client}.2`, ask(W("8"), 99_000)), (e) => {
    assert.equal(e.reason ?? e.code, "market_full");
    return true;
  });
  // And with no room at all, what the writer reads.
  openInterest = 1_000_000_000_000n;
  await new Promise((r) => setTimeout(r, 4_100));
  const refusal = await quote(`9.9.${client}.3`, ask(W("9"), 99_000)).then(() => null, (e) => e);
  const answer = quoteFailure(refusal, "fallback");
  assert.equal(answer.status, 409);
  const body = await answer.json();
  assert.equal(body.code, "market_full");
  assert.match(body.error, /^Earn is full right now\. New positions are expected to reopen after the \d+ \w+ settlement\. Your open positions are not affected\.$/);
});

test("a Friday is quoted while the board lists it, and not once it has left", () => {
  const friday = upcomingExpiries(nowS())[0];
  const q = { writer: VICTIM, isPut: true, strikeUsd: 99_000, qtyBtc: 0.02, expiry: friday };
  assert.equal(assertListed(q, SPOT, friday - MIN_LEAD_SEC), false);
  assert.equal(assertListed(q, SPOT, friday - MIN_LEAD_SEC + 1_800), false, "a page may still show it for a while");
  assert.throws(() => assertListed(q, SPOT, friday - MIN_LEAD_SEC + 7_200), /listed 08:00 UTC fixings/);
  assert.throws(() => assertListed(q, SPOT, friday - 6 * 3_600), /listed 08:00 UTC fixings/);
});

test("the Friday 08:00 slot is a short test like any other in its last hour, with the test's size cap", () => {
  const friday = upcomingExpiries(nowS())[0];
  const q = { writer: VICTIM, isPut: true, strikeUsd: 99_000, qtyBtc: 0.001, expiry: friday };
  assert.equal(assertListed(q, SPOT, friday - 1_800), true);
  assert.throws(() => assertListed({ ...q, qtyBtc: 0.02 }, SPOT, friday - 1_800), /test position is at most/);
});
