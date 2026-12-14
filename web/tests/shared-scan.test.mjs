// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The positions scan behind /api/health, /api/beta/status and keeper dry runs
// (lib/desk/keeper.ts recentDue). It pages through every position: 181 pages
// and about a minute on the live core. Before this change every health call
// ran its own, on the keeper's endpoints, and calls at the same time each ran
// one. Counted here at a local fake endpoint, with the clock mocked.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeFunctionResult, toHex } from "viem";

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

const T0 = Math.floor(Date.now() / 1000);
const NEXT = 451n; // positions 1..450: three pages of 200
/** id -> expiry of the open positions; every other position is settled. */
let open = new Map();
let failPages = false;
const count = { block: 0, call: 0 };

function position(id) {
  const o = open.get(id);
  return {
    writer: "0x" + "1".repeat(40),
    maker: "0x" + "5".repeat(40),
    isPut: true,
    strike: 50_000n * 10n ** 8n,
    qty: 100_000n,
    expiry: BigInt(o ?? T0 - 86_400),
    collateral: 50_000_000n,
    premium: 100_000n,
    settlementPrice: 0n,
    assigned: false,
    state: o === undefined ? 2 : 1,
  };
}

const ZERO = "0x" + "0".repeat(64);
const block = () => ({
  number: toHex(7_000n), hash: "0x" + "1".repeat(64), parentHash: ZERO,
  timestamp: toHex(BigInt(Math.floor(Date.now() / 1000))),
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
    if (method === "eth_getBlockByNumber") {
      count.block++;
      out = { jsonrpc: "2.0", id, result: block() };
    } else if (method === "eth_call") {
      count.call++;
      const { functionName, args } = decodeFunctionData({ abi: coreAbi, data: params[0].data });
      if (functionName === "getPositions" && failPages) {
        out = { jsonrpc: "2.0", id, error: { code: -32016, message: "over rate limit" } };
      } else {
        const result =
          functionName === "nextPositionId"
            ? NEXT
            : Array.from({ length: Number(args[0] + args[1] > NEXT ? NEXT - args[0] : args[1]) }, (_, i) =>
                position(args[0] + BigInt(i)),
              );
        out = { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: coreAbi, functionName, result }) };
      }
    } else out = { jsonrpc: "2.0", id, result: "0x164ce" };
    // A little latency, so calls made together overlap as they do on the live endpoint.
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out)), 15);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.RPC_FALLBACK_URL = "none";
mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
after(() => mock.timers.reset());
const { _resetScans, findDue, maxScanAgeMs, recentDue, runKeeper } = await import("../lib/desk/keeper.ts");

const ONE_SCAN = { block: 1, call: 1 + 3 }; // the head, nextPositionId, three pages
const nowS = () => Math.floor(Date.now() / 1000);
const at = (s) => mock.timers.setTime(s * 1000);
const counted = async (fn) => {
  const before = { ...count };
  const value = await fn();
  return { reads: { block: count.block - before.block, call: count.call - before.call }, value };
};
const ids = (groups) => groups.flatMap((g) => g.ids.map(Number));

let clock = T0;
beforeEach(() => {
  _resetScans();
  open = new Map();
  failPages = false;
  // Past the read pool's rest after the failure tests (readPool.ts restMs).
  clock += 3_600;
  at(clock);
});

test("health calls arriving together share one scan", async () => {
  const cutoff = nowS() - 600;
  const { reads, value } = await counted(() => Promise.all([recentDue(cutoff), recentDue(cutoff), recentDue(cutoff)]));
  assert.deepEqual(reads, ONE_SCAN);
  assert.deepEqual(value.map((v) => v.source), ["started", "joined", "joined"]);
  assert.equal(value[0].scan.last.by, "reads", "a reader's scan runs on the read pool, not the keeper's endpoints");
});

test("a reader joins the keeper's running scan instead of starting another", async () => {
  const { reads, value } = await counted(() => Promise.all([findDue(nowS()), recentDue(nowS() - 600)]));
  assert.deepEqual(reads, ONE_SCAN);
  assert.equal(value[1].source, "joined");
  assert.equal(value[1].scan.last.by, "keeper");
});

test("a kept scan answers with no reads until it is too old for the cutoff", async () => {
  await findDue(nowS());
  const start = nowS();
  // Health's cutoff 600 s back: the scan serves up to 600 + 60 s.
  assert.equal(maxScanAgeMs(start * 1000, start - 600), 660_000);
  at(start + 660);
  const kept = await counted(() => recentDue(nowS() - 600));
  assert.deepEqual(kept.reads, { block: 0, call: 0 });
  assert.equal(kept.value.source, "kept");
  assert.equal(kept.value.scan.last.ageSec, 660);
  assert.deepEqual(kept.value.groups, []);
  at(start + 661);
  const renewed = await counted(() => recentDue(nowS() - 600));
  assert.deepEqual(renewed.reads, ONE_SCAN);
  assert.equal(renewed.value.source, "started");
});

test("the keeper's sending scan is always new, even with a young kept scan", async () => {
  await recentDue(nowS() - 600);
  const { reads } = await counted(() => findDue(nowS()));
  assert.deepEqual(reads, ONE_SCAN);
});

test("a position not yet due when the keeper scanned is due from the kept scan later", async () => {
  const start = nowS();
  open.set(5n, start - 30); // fixed 30 s ago: inside the 60 s grace, so not due for the keeper now
  open.set(9n, start + 3_600); // open, expiring later
  const keeper = await findDue(start);
  assert.deepEqual(keeper.groups, []);
  // 640 s on, health's cutoff (600 s back) is 40 s past the scan: the position is now overdue.
  at(start + 640);
  const { reads, value } = await counted(() => recentDue(nowS() - 600));
  assert.deepEqual(reads, { block: 0, call: 0 });
  assert.equal(value.source, "kept");
  assert.deepEqual(ids(value.groups), [5]);
});

test("a dry run reads the kept scan, not the keeper's endpoints", async () => {
  open.set(7n, nowS() - 120);
  await findDue(nowS());
  const { reads, value } = await counted(() => runKeeper({ dryRun: true }));
  assert.deepEqual(reads, { block: 0, call: 0 });
  assert.equal(value.dryRun, true);
  assert.deepEqual(value.due.map((d) => d.ids), [["7"]]);
});

test("a failed first scan is unknown, never zero overdue", async () => {
  failPages = true;
  const view = await recentDue(nowS() - 600);
  assert.equal(view.groups, null);
  assert.match(view.error, /rate limit|No RPC endpoint free/);
  assert.equal(view.scan.last, null);
  assert.match(view.scan.lastError.error, /rate limit|No RPC endpoint free/);
});

test("a kept scan too old, with the new scan failing, is unknown and shows the old one's age", async () => {
  await findDue(nowS());
  const start = nowS();
  at(start + 700);
  failPages = true;
  const view = await recentDue(nowS() - 600);
  assert.equal(view.groups, null);
  assert.equal(view.source, "started");
  assert.equal(view.scan.last.ageSec, 700);
  assert.equal(view.maxAgeSec, 660);
  assert.equal(view.scan.running, null);
});

test("a failed dry run is an error, not an empty due list", async () => {
  failPages = true;
  await assert.rejects(() => runKeeper({ dryRun: true }), /no positions scan/);
});
