/**
 * The preview preflight (scripts/preflight.ts) against local stand-ins for
 * Hermes and Deribit, and a real PythAccumulatorAdapter on anvil with the
 * pinned guardian set, fed the three real signed Pyth updates from O1. It
 * must pass with good inputs, fail with a refused key, a proof the adapter
 * rejects, or an unreachable Deribit, and never print a secret.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, test } from "node:test";

import { createPublicClient, createWalletClient, decodeAbiParameters, encodeAbiParameters, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { CHAIN_ID } from "../shared/orders.ts";
import { MATCHER_ROOT } from "../src/config.ts";
import { KEYS, sleep } from "./harness.ts";

const API_KEY = "preflight-test-key-0123456789abcdef";
const ANCHORS = [1795950000, 1795952700, 1795953600];
const PRICES = ["58461.68", "58955.07", "59037.57"];

let anvil: ChildProcess;
let mock: Server;
let rpcUrl = "";
let mockUrl = "";
let adapter = "";
const blobs = new Map<number, string>();

function oneProof(name: string): string {
  const src = readFileSync(resolve(MATCHER_ROOT, "../contracts/test/orderbook/OracleProofFork.t.sol"), "utf8");
  const hex = src.match(new RegExp(`${name} = hex"([0-9a-f]+)"`))![1];
  const [updates] = decodeAbiParameters([{ type: "bytes[]" }], `0x${hex}` as Hex);
  return (updates as Hex[])[0].slice(2);
}

before(async () => {
  ["PROOF_A", "PROOF_B", "PROOF_C"].forEach((n, i) => blobs.set(ANCHORS[i], oneProof(n)));

  const port = 30_000 + Math.floor(Math.random() * 20_000);
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawn("anvil", ["--chain-id", String(CHAIN_ID), "--port", String(port), "--silent"], { stdio: "ignore" });
  const chain = { id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  for (let i = 0; i < 60; i++) {
    try {
      await pub.getChainId();
      break;
    } catch {
      await sleep(150);
    }
  }
  // The adapter as the O1 test builds it: Pyth's pinned guardians, 60 s window, 1% confidence.
  const art = JSON.parse(readFileSync(resolve(MATCHER_ROOT, "../contracts/out/PythAccumulatorAdapter.sol/PythAccumulatorAdapter.json"), "utf8"));
  const deployer = privateKeyToAccount(KEYS[0]);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(rpcUrl) });
  const args = encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint32" }, { type: "address[]" }, { type: "uint16" }, { type: "bytes32" }, { type: "uint64" }, { type: "uint64" }, { type: "address" }],
    [
      "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
      1,
      [
        "0x41534bB176E461A3fb30479400f210549eCCE638",
        "0x6502987B62F21Cab7eb5cCd8f0173084b60d5B41",
        "0x44A3e8F6a382412CF6BB90A3F8106e68977476C9",
        "0x13Edc776d3063549fdB0702Af182Edc905A539d4",
        "0x3af088854bB768065f4929e5BbdfA4Cbb04C9aF9",
      ],
      26,
      "0x507974686e6574507974686e6574507974686e6574507974686e657450797468",
      60n,
      100n,
      deployer.address,
    ],
  );
  const hash = await wallet.sendTransaction({ data: (art.bytecode.object + args.slice(2)) as Hex });
  adapter = (await pub.waitForTransactionReceipt({ hash })).contractAddress!;

  // Hermes and Deribit stand-ins that answer like the real services.
  mock = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    // Under /broken-index the Deribit index (and its server time) answers 500.
    const brokenIndex = url.pathname.startsWith("/broken-index/");
    if (brokenIndex) url.pathname = url.pathname.slice("/broken-index".length);
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.startsWith("/hermes/")) {
      if (req.headers.authorization !== `Bearer ${API_KEY}`) return json(401, { error: "unauthorized" });
      const t = url.pathname.split("/").pop()!;
      const now = Math.floor(Date.now() / 1000);
      if (t === "latest") return json(200, { parsed: [{ price: { price: "6001234000000", expo: -8, publish_time: now } }] });
      const anchor = Number(t);
      // One second past A: Hermes would hand out the tick at A, which is before the anchor.
      const blobAt = blobs.has(anchor) ? anchor : anchor === ANCHORS[0] + 1 ? ANCHORS[0] : null;
      if (blobAt == null) return json(404, { error: "not found" });
      return json(200, { binary: { encoding: "hex", data: [blobs.get(blobAt)] }, parsed: [{ price: { publish_time: blobAt } }] });
    }
    if (url.pathname === "/api/v2/public/get_book_summary_by_currency") {
      const rows: unknown[] = [];
      const day = new Date();
      day.setUTCHours(8, 0, 0, 0);
      for (let d = 1; d <= 30; d++) {
        const e = new Date(day.getTime() + d * 86_400_000);
        if (d > 2 && e.getUTCDay() !== 5) continue;
        const code = `${e.getUTCDate()}${["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][e.getUTCMonth()]}${String(e.getUTCFullYear()).slice(2)}`;
        for (const k of [54_000, 56_000, 58_000, 60_000, 62_000, 64_000, 66_000]) {
          rows.push({ instrument_name: `BTC-${code}-${k}-C`, mark_iv: 48 + Math.abs(k - 60_000) / 2_000, creation_timestamp: Date.now() });
        }
      }
      return json(200, { result: rows });
    }
    if (url.pathname === "/api/v2/public/get_index_price") return brokenIndex ? json(500, { error: "internal" }) : json(200, { result: { index_price: 60010 }, usOut: Date.now() * 1000 });
    json(404, {});
  });
  await new Promise<void>((r) => mock.listen(0, "127.0.0.1", () => r()));
  mockUrl = `http://127.0.0.1:${(mock.address() as any).port}`;
});

after(async () => {
  anvil?.kill("SIGKILL");
  await new Promise((r) => mock?.close(r));
});

function run(env: Record<string, string>, args: string[] = []): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const p = spawn("node", ["scripts/preflight.ts", ...args], {
      cwd: MATCHER_ROOT,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code: code ?? -1, out }));
  });
}

const base = () => ({
  RPC_URL: rpcUrl,
  HERMES_URL: `${mockUrl}/hermes`,
  DERIBIT_URL: mockUrl,
  PYTH_API_KEY: API_KEY,
  FILLER_PRIVATE_KEY: KEYS[1],
  KEEPER_PRIVATE_KEY: KEYS[2],
});

function noSecrets(out: string) {
  assert.ok(!out.includes(API_KEY), "the API key never appears");
  for (const k of [KEYS[1], KEYS[2]]) {
    assert.ok(!out.includes(k) && !out.includes(k.slice(2)), "a private key never appears");
  }
}

test("R24a preflight passes with reachable services; proofs verified by the real adapter", async () => {
  const r = await run({ ...base(), ORDERBOOK_ADAPTER: adapter }, ["--anchors", ANCHORS.join(",")]);
  noSecrets(r.out);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\[PASS\] rpc\s+chain 91342/);
  assert.match(r.out, /\[PASS\] pyth index\s+BTC\/USD 60012\.34/);
  ANCHORS.forEach((a) => assert.match(r.out, new RegExp(`\\[PASS\\] hermes t=${a}\\s+tick 0 s after the anchor`)));
  assert.match(r.out, new RegExp(`\\[PASS\\] adapter .*${ANCHORS.map((a, i) => `t=${a}: verified ${PRICES[i].replace(".", "\\.")}`).join(" · ")}`));
  assert.match(r.out, /\[PASS\] deribit iv\s+\d+ expiries/);
  assert.match(r.out, /\[PASS\] mark weekly .*status ok/);
  assert.match(r.out, /\[PASS\] mark short .*\(deribit_front\).*status ok/);
  assert.match(r.out, /\[SKIP\] key owner\s+not set here \(informational\)/);
  assert.match(r.out, /Required: 13 of 13 passed\./);
  assert.match(r.out, /Informational, not counted as passed: key owner SKIP, key deployer SKIP, key maker SKIP\./);
  assert.match(r.out, /Result: required checks passed \(exit 0\); read the informational lines above\./);
  assert.doesNotMatch(r.out, /All .*passed\./, "never 'all passed' while something was skipped");
});

test("R24d a missing, shared or unfunded matcher key, or no adapter yet: shown for what it is", async () => {
  const missing = await run({ ...base(), KEEPER_PRIVATE_KEY: "" });
  assert.equal(missing.code, 1);
  assert.match(missing.out, /\[FAIL\] key keeper\s+KEEPER_PRIVATE_KEY is not set; the matcher needs it/);
  assert.match(missing.out, /not met: key keeper/);
  assert.match(missing.out, /Result: NOT READY \(exit 1\)\./);

  const shared = await run({ ...base(), KEEPER_PRIVATE_KEY: KEYS[1] });
  assert.equal(shared.code, 1);
  assert.match(shared.out, /\[FAIL\] key keeper .*same address as FILLER_PRIVATE_KEY/);

  // Whatever the order of the roles, a matcher key shared with the maker is flagged on the matcher's line.
  const sharedWithMaker = await run({ ...base(), MAKER_PRIVATE_KEY: KEYS[1] });
  assert.equal(sharedWithMaker.code, 1);
  assert.match(sharedWithMaker.out, /\[FAIL\] key filler .*same address as MAKER_PRIVATE_KEY/);

  const empty = await run({ ...base(), KEEPER_PRIVATE_KEY: "0x" + "7".repeat(64) });
  assert.equal(empty.code, 1);
  assert.match(empty.out, /\[FAIL\] key keeper .*below 0\.001 ETH/);

  // Before the contract deploy (step 3): required checks pass, the adapter is listed as not checked.
  const pre = await run(base(), ["--anchors", ANCHORS.join(",")]);
  assert.equal(pre.code, 0, pre.out);
  assert.match(pre.out, /\[SKIP\] adapter\s+ORDERBOOK_ADAPTER is not set: step 5 sets it after the contract deploy \(informational\)/);
  assert.match(pre.out, /Informational, not counted as passed: .*adapter SKIP/);
});

test("R24b a proof the adapter rejects, a refused key and an unreachable Deribit fail; secrets stay hidden", async () => {
  const late = await run({ ...base(), ORDERBOOK_ADAPTER: adapter }, ["--anchors", String(ANCHORS[0] + 1)]);
  noSecrets(late.out);
  assert.equal(late.code, 1);
  assert.match(late.out, /\[FAIL\] hermes t=1795950001\s+tick -1 s after the anchor \(outside the 60 s window\)/);
  assert.match(late.out, /\[FAIL\] adapter .*t=1795950001: REJECTED/);

  const refused = await run({ ...base(), PYTH_API_KEY: "wrong-key-for-the-test-000000" });
  assert.ok(!refused.out.includes("wrong-key-for-the-test-000000"));
  assert.equal(refused.code, 1);
  assert.match(refused.out, /\[FAIL\] pyth index .*pyth 401/);
  assert.match(refused.out, /\[FAIL\] hermes 7 d ago .*hermes 401: access refused/);

  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
  const freePort = (closed.address() as any).port;
  await new Promise((r) => closed.close(r));
  const down = await run({ ...base(), DERIBIT_URL: `http://127.0.0.1:${freePort}` });
  noSecrets(down.out);
  assert.equal(down.code, 1);
  assert.match(down.out, /\[FAIL\] deribit iv .*network error ECONNREFUSED/);
  assert.match(down.out, /\[FAIL\] mark weekly\s+no Deribit IV to price with/);

  const noKey = await run({ ...base(), PYTH_API_KEY: "" });
  assert.match(noKey.out, /\[FAIL\] pyth index\s+PYTH_API_KEY is not set/);
});

test("R24c an RPC URL with a key in its path is shown only as its origin", async () => {
  const secretPath = "abcdefghijklmnopqrstuvwxyz012345";
  const r = await run({ ...base(), RPC_URL: `http://127.0.0.1:9/v2/${secretPath}` });
  assert.ok(!r.out.includes(secretPath), r.out);
  assert.match(r.out, /\[FAIL\] rpc\s+http:\/\/127\.0\.0\.1:9: /);
});

test("R24e a clock that could not be compared is not a passed clock; the index comparison is always shown", async () => {
  const r = await run({ ...base(), DERIBIT_URL: `${mockUrl}/broken-index` }, ["--anchors", ANCHORS.join(",")]);
  assert.equal(r.code, 1);
  assert.match(r.out, /\[PASS\] deribit iv/);
  assert.match(r.out, /\[WARN\] index compare\s+Deribit index answered HTTP 500 \(informational\)/);
  assert.match(r.out, /\[FAIL\] clock\s+this server minus chain -?\d+ s, Deribit not measured/);
  assert.match(r.out, /Required: 11 of 12 passed · not met: clock\./);
});
