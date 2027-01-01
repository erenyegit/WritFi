// node --test web/tests
//
// scripts/week-positions.mjs against a chain and a site made up here: it sends
// each opening and settlement once with its block's time, says how far it has
// read only after what was in it, and without --send sends nothing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "./early-harness.mjs";
import { encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";

const { deployment } = await import("../lib/deployments.ts");

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/week-positions.mjs");
const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const WRITER = `0x${"a1".repeat(20)}`;
const abi = parseAbi([
  "event OptionWritten(uint256 indexed id, address indexed writer, address indexed maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium)",
  "event OptionSettled(uint256 indexed id, address indexed writer, uint64 settlementPrice, bool assigned, uint128 intrinsicUsdc, bool viaFallback)",
]);
const EXPIRY = 1_800_000_000;
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const log = (eventName, id, block) => ({
  address: CORE, blockNumber: hex(block), blockHash: `0x${"1".repeat(64)}`, transactionHash: `0x${"2".repeat(64)}`, transactionIndex: "0x0", logIndex: "0x0", removed: false,
  topics: encodeEventTopics({ abi, eventName, args: { id: BigInt(id), writer: WRITER, ...(eventName === "OptionWritten" ? { maker: WRITER } : {}) } }),
  data: eventName === "OptionWritten"
    ? encodeAbiParameters(["bool", "uint64", "uint64", "uint64", "uint128", "uint128"].map((type) => ({ type })), [true, 1n, 1n, BigInt(EXPIRY), 1n, 1n])
    : encodeAbiParameters(["uint64", "bool", "uint128", "bool"].map((type) => ({ type })), [1n, false, 0n, false]),
});
const LOGS = [log("OptionWritten", 5, 103), log("OptionWritten", 6, 117), log("OptionSettled", 5, 121)];

let most = Infinity, asked = 0;
let rpc, site, chainId, late, posts, refuse, busy = 0;
const listen = (fn) => new Promise((done) => {
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const [status, answer] = fn(JSON.parse(body), req);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  }).listen(0, "127.0.0.1", () => done(s));
});
before(async () => {
  rpc = await listen((r) => {
    const time = (n) => 1_700_100_000 + n + (n > 115 ? late : 0);
    const [p] = r.params ?? [];
    const result = {
      eth_chainId: () => hex(chainId),
      eth_blockNumber: () => hex(130),
      eth_getBlockByNumber: () => ({ number: p, timestamp: hex(time(Number(p))), transactions: [] }),
      eth_getLogs: () => (asked++, LOGS.filter((l) => Number(l.blockNumber) >= Number(p.fromBlock) && Number(l.blockNumber) <= Number(p.toBlock))),
    }[r.method]();
    if (r.method === "eth_getLogs" && Number(p.toBlock) - Number(p.fromBlock) + 1 > most) return [200, { jsonrpc: "2.0", id: r.id, error: { code: -32602, message: "query exceeds max results 20000, retry with a smaller range" } }];
    return [200, { jsonrpc: "2.0", id: r.id, result }];
  });
  site = await listen((body, req) => {
    posts.push([req.url, req.headers.authorization, body]);
    return busy-- > 0 ? [429, { error: "busy" }] : refuse ? [400, { error: "no" }] : [200, {}];
  });
});
after(() => { rpc.close(); site.close(); });

const run = (args = [], over = {}, now = "2027-01-04T12:00:00Z") => new Promise((done) => {
  posts = [];
  const url = (s) => `http://127.0.0.1:${s.address().port}`;
  const p = spawn(process.execPath, [SCRIPT, "--site", url(site), "--from-block", "101", "--range", "10", "--confirmations", "5", "--pause", "0", "--busy", "5", "--now", now, ...args], {
    env: { PATH: process.env.PATH, WEEK_RPC_URL: url(rpc), EARLY_WEEK_TOKEN: "t".repeat(40), ...over },
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", (code) => done({ code, out }));
});

test("it reads the deployed contract", () => {
  assert.deepEqual([deployment.chainId, deployment.core], [91342, CORE]);
});

for (const [name, gap] of [["a block a second", 0], ["a pause in the chain", 40]]) {
  test(`each opening and settlement with its block's time, then how far it has read: ${name}`, async () => {
    [chainId, late, refuse] = [91342, gap, false];
    const { code, out } = await run(["--send"]);
    assert.equal(code, 0, out);
    assert.ok(posts.every(([u, auth, b]) => u === "/api/early/week/positions" && auth === `Bearer ${"t".repeat(40)}` && b.contract === CORE && b.chainId === 91342));
    const T = 1_700_100_000;
    assert.deepEqual(posts.map(([, , { chainId: _, contract: __, ...b }]) => b), [
      { positions: [{ id: "5", writer: posts[0][2].positions[0].writer, openedAt: T + 103, expiry: EXPIRY }] },
      { from: T + 100, through: T + 110 },
      { positions: [{ id: "6", writer: posts[0][2].positions[0].writer, openedAt: T + 117 + gap, expiry: EXPIRY }] },
      { from: T + 110, through: T + 120 + gap },
      { endings: [{ id: "5", ended: "settled", endedAt: T + 121 + gap }] },
      { from: T + 120 + gap, through: T + 125 + gap },
    ]);
    assert.equal(posts[0][2].positions[0].writer.toLowerCase(), WRITER);
    assert.match(out, /"next":"126"/);
  });
}

test("without --send nothing is sent; a refusal, another chain or no endpoint stops it", async () => {
  [chainId, late, refuse] = [91342, 0, false];
  assert.equal((await run()).code, 0);
  assert.equal(posts.length, 0);
  refuse = true;
  const r = await run(["--send"]);
  assert.notEqual(r.code, 0);
  assert.equal(posts.length, 1, "it does not go past what was refused");
  chainId = 1;
  assert.notEqual((await run(["--send"])).code, 0);
  assert.equal(posts.length, 0);
  assert.equal((await run(["--send"], { WEEK_RPC_URL: "" })).code, 2);
});

test("a stretch that holds more than the endpoint gives is read in smaller ones, with nothing missed", async () => {
  [chainId, late, refuse] = [91342, 0, false];
  most = 3;
  const { code, out } = await run(["--send"]);
  most = Infinity;
  assert.equal(code, 0, out);
  const all = posts.map(([, , b]) => b);
  assert.deepEqual([all.flatMap((b) => b.positions ?? []).map((p) => p.id), all.flatMap((b) => b.endings ?? []).map((e) => e.id)], [["5", "6"], ["5"]]);
  const read = all.filter((b) => b.from);
  assert.deepEqual([read[0].from, read.at(-1).through], [1_700_100_100, 1_700_100_125]);
  for (let i = 1; i < read.length; i++) assert.equal(read[i].from, read[i - 1].through);
  // Not one block of it can be read: it stops.
  most = 0;
  asked = 0;
  assert.notEqual((await run(["--send"])).code, 0);
  most = Infinity;
  assert.ok(posts.length === 0 && asked < 30);
});

test("a busy site is asked again, and not for ever", async () => {
  [chainId, late, refuse] = [91342, 0, false];
  await run(["--send"]);
  const once = posts.length;
  busy = 3;
  assert.deepEqual([(await run(["--send"])).code, posts.length], [0, once + 3]);
  busy = 1000;
  assert.notEqual((await run(["--send"])).code, 0);
  assert.equal(posts.length, 10);
  busy = 0;
});

test("with a state file the next run goes on from where the last one got to", async () => {
  [chainId, late, refuse] = [91342, 0, false];
  const state = path.join(mkdtempSync(path.join(tmpdir(), "week-feed-")), "next");
  assert.equal((await run(["--state", state])).code, 0);
  assert.throws(() => readFileSync(state), "nothing was sent, so nothing is kept");
  refuse = true;
  assert.notEqual((await run(["--state", state, "--send"])).code, 0);
  assert.throws(() => readFileSync(state));
  refuse = false;
  assert.equal((await run(["--state", state, "--send"])).code, 0);
  assert.equal(readFileSync(state, "utf8"), "126");
  assert.deepEqual([(await run(["--state", state, "--send"])).code, posts.length], [0, 0], "nothing new yet");
  writeFileSync(state, "121");
  await run(["--state", state, "--send"]);
  assert.deepEqual(posts.map(([, , b]) => b.endings?.length ?? 0), [1, 0]);
});

test("around Friday's settlement it reads and sends nothing", async () => {
  [chainId, late, refuse] = [91342, 0, false];
  const at = async (now) => {
    const { code, out } = await run(["--send"], {}, now);
    assert.equal(code, 0, out);
    return [posts.length > 0, /settlement hour/.test(out)];
  };
  assert.deepEqual(await at("2027-01-08T07:29:59Z"), [true, false]);
  assert.deepEqual(await at("2027-01-08T07:30:00Z"), [false, true]);
  assert.deepEqual(await at("2027-01-08T08:59:59Z"), [false, true]);
  assert.deepEqual(await at("2027-01-08T09:00:00Z"), [true, false]);
  assert.deepEqual(await at("2027-01-07T08:00:00Z"), [true, false]);
});
