// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The positions scan behind /api/health, /api/beta/status and keeper dry runs
// (lib/desk/keeper.ts recentDue). The first one pages through every position,
// later ones read only what can have changed. Before the scan was shared every
// health call ran its own, on the keeper's endpoints, and calls at the same
// time each ran one. Counted here at a local fake endpoint, with the clock mocked.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { after, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeFunctionResult, toHex } from "viem";

const app = new URL("../lib/", import.meta.url).href;
const routes = new URL("../app/api/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith("file:")) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(fileURLToPath(url))) return next(url.href, context);
      }
    }
    if (specifier.startsWith("@/")) return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    if (specifier === "next/server") return next("next/server.js", context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if ((url.startsWith(app) || url.startsWith(routes)) && url.endsWith(".ts")) {
      const code = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
      return { format: "module", source: code, shortCircuit: true };
    }
    return next(url, context);
  },
});
const { coreAbi } = await import("../lib/abi.ts");

const T0 = Math.floor(Date.now() / 1000);
let NEXT = 2_451n; // positions 1..2450: three pages of 1,000
/** id -> expiry of the open positions; every other position is settled. */
let open = new Map();
/** id -> expiry of settled positions that expired a moment ago. */
let justSettled = new Map();
let failPages = false;
/** Refuse the page that starts at this id. */
let refusedPage = 0;
/** Refuse this many pages, then answer. */
let refusals = 0;
/** Extra ms before each answer. */
let slow = 0;
/** Set to answer pages as a node that knows only the ids below it; null: up to date. */
let pageNext = null;
/** Pages longer than this are refused, as a node with a smaller gas cap would. */
let maxPage = 1_000n;
let pages = [];
const MIN_TENOR = 1_200n;
const count = { block: 0, call: 0 };

function position(id) {
  const o = open.get(id);
  return {
    writer: "0x" + "1".repeat(40),
    maker: "0x" + "5".repeat(40),
    isPut: true,
    strike: 50_000n * 10n ** 8n,
    qty: 100_000n,
    expiry: BigInt(o ?? justSettled.get(id) ?? T0 - 86_400),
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
      const top = pageNext ?? NEXT;
      if (functionName === "getPositions") pages.push(Number(args[0]));
      if (functionName === "getPositions" && (failPages || refusals-- > 0 || Number(args[0]) === refusedPage)) {
        out = { jsonrpc: "2.0", id, error: { code: -32016, message: "over rate limit" } };
      } else if (functionName === "getPositions" && args[1] > maxPage) {
        out = { jsonrpc: "2.0", id, error: { code: -32000, message: "out of gas" } };
      } else {
        const result =
          functionName === "nextPositionId"
            ? NEXT
            : functionName === "minTenor"
              ? MIN_TENOR
            : Array.from({ length: Math.max(0, Number(args[0] + args[1] > top ? top - args[0] : args[1])) }, (_, i) =>
                position(args[0] + BigInt(i)),
              );
        out = { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: coreAbi, functionName, result }) };
      }
    } else out = { jsonrpc: "2.0", id, result: "0x164ce" };
    // A little latency, so calls made together overlap as they do on the live endpoint.
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out)), 15 + slow);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.RPC_FALLBACK_URL = "none";
mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
after(() => mock.timers.reset());
const { _resetScans, findDue, maxScanAgeMs, recentDue, runKeeper } = await import("../lib/desk/keeper.ts");

const { GET } = await import("../app/api/settlement/due/route.ts");
const { NextRequest } = await import("next/server.js");
const dueRoute = () => GET(new NextRequest("http://localhost/api/settlement/due"));
const waiting = async () => (await dueRoute()).json();

const ONE_SCAN = { block: 1, call: 2 + 3 }; // the head, nextPositionId, minTenor, three pages
const LATER_SCAN = { block: 1, call: 2 + 2 }; // the pages of the newest 1,000 ids only
const nowS = () => Math.floor(Date.now() / 1000);
const at = (s) => mock.timers.setTime(s * 1000);
const counted = async (fn) => {
  const before = { ...count };
  const value = await fn();
  return { reads: { block: count.block - before.block, call: count.call - before.call }, value };
};
const ids = (groups) => groups.flatMap((g) => g.ids.map(Number));

let clock = T0;
beforeEach(async () => {
  // A failed scan's other reader may still have a page on its way.
  await new Promise((r) => setTimeout(r, 60));
  _resetScans([5, 5]);
  open = new Map();
  justSettled = new Map();
  failPages = false;
  refusedPage = 0;
  NEXT = 2_451n;
  pageNext = null;
  maxPage = 1_000n;
  refusals = 0;
  slow = 0;
  pages = [];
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
  assert.deepEqual(renewed.reads, LATER_SCAN);
  assert.equal(renewed.value.source, "started");
});

test("the keeper's sending scan is always new, even with a young kept scan", async () => {
  await recentDue(nowS() - 600);
  const { reads } = await counted(() => findDue(nowS()));
  assert.deepEqual(reads, LATER_SCAN);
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

test("while the new scan fails, the kept one still answers for as long as it can miss nothing", async () => {
  const start = nowS();
  open.set(5n, start - 30);
  await findDue(start);
  failPages = true;
  // A position written after the scan began expires 20 minutes later at the earliest (two are left as a margin).
  at(start + 660 + 1_080);
  const last = await recentDue(nowS() - 600);
  assert.equal(last.source, "kept");
  assert.deepEqual(ids(last.groups), [5]);
  assert.match(last.scan.lastError.error, /rate limit|No RPC endpoint free/);
  at(start + 660 + 1_081);
  assert.equal((await recentDue(nowS() - 600)).groups, null);
});

test("a kept scan too old, with the new scan failing, is unknown and shows the old one's age", async () => {
  await findDue(nowS());
  const start = nowS();
  at(start + 1_800);
  failPages = true;
  const view = await recentDue(nowS() - 600);
  assert.equal(view.groups, null);
  assert.equal(view.source, "started");
  assert.equal(view.scan.last.ageSec, 1_800);
  assert.equal(view.maxAgeSec, 660 + 1_080);
  assert.equal(view.scan.running, null);
});

test("a failed dry run is an error, not an empty due list", async () => {
  failPages = true;
  await assert.rejects(() => runKeeper({ dryRun: true }), /no positions scan/);
});

/* ---------------------------------------------- reading only what can change */

const scanAt = async (s) => {
  at(s);
  pages = [];
  const { groups } = await findDue(s);
  return { due: ids(groups), pages: [...pages].sort((a, b) => a - b) };
};

test("after a full scan, a scan reads only the newest ids", async () => {
  const start = nowS();
  open.set(5n, start + 86_400);
  assert.deepEqual((await scanAt(start)).pages, [1, 1001, 2001]);
  assert.deepEqual((await scanAt(start + 60)).pages, [1001, 2001], "the last 1,000 ids again, nothing older");
  const { scan } = await recentDue(start - 600);
  assert.equal(scan.last.scanned, 2_450);
  assert.equal(scan.last.open, 1, "a position no page was read for is still counted open");
});

test("an old position is read again once it has expired, and is due", async () => {
  const start = nowS();
  open.set(5n, start + 300);
  await scanAt(start);
  assert.deepEqual(await scanAt(start + 330), { due: [], pages: [1, 1001, 2001] }, "expired, inside the grace");
  assert.deepEqual((await scanAt(start + 400)).due, [5]);
});

test("a position someone else settled is dropped, and its page is read once more to be sure", async () => {
  const start = nowS();
  open.set(5n, start + 300);
  open.set(6n, start + 300);
  await scanAt(start);
  open.delete(5n);
  assert.deepEqual((await scanAt(start + 400)).due, [6]);
  open.delete(6n);
  assert.deepEqual((await scanAt(start + 460)).due, []);
  assert.deepEqual((await scanAt(start + 480)).pages, [1001, 2001], "too soon for the second look");
  assert.deepEqual(await scanAt(start + 520), { due: [], pages: [1, 1001, 2001] }, "the second look");
  assert.deepEqual((await scanAt(start + 580)).pages, [1001, 2001]);
});

test("a settlement in a block that is replaced later does not hide the position", async () => {
  const start = nowS();
  open.set(5n, start + 100);
  await scanAt(start);
  open.delete(5n);
  assert.deepEqual((await scanAt(start + 200)).due, []);
  open.set(5n, start + 100);
  assert.deepEqual((await scanAt(start + 260)).due, [5]);
});

test("nor does one the first scan of a process saw", async () => {
  const start = nowS();
  justSettled.set(5n, start - 100);
  assert.deepEqual((await scanAt(start)).due, []);
  justSettled.clear();
  open.set(5n, start - 100);
  assert.deepEqual((await scanAt(start + 60)).due, [5]);
});

test("positions written since the last scan are found", async () => {
  const start = nowS();
  await scanAt(start);
  NEXT = 5_001n;
  open.set(3_700n, start + 100);
  open.set(5_000n, start + 100);
  assert.deepEqual((await scanAt(start + 200)).due, [3_700, 5_000]);
});

test("ids a lagging node did not have yet are read by the next scan", async () => {
  const start = nowS();
  open.set(2_440n, start + 100);
  pageNext = 2_301n; // nextPositionId says 2451, the pages come from a node at 2301
  assert.deepEqual((await scanAt(start)).due, []);
  NEXT = 9_001n;
  pageNext = null;
  assert.deepEqual((await scanAt(start + 200)).due, [2_440]);
});

test("a lagging node on a later scan loses no position", async () => {
  const start = nowS();
  open.set(2_440n, start + 100);
  await scanAt(start);
  pageNext = 1_201n;
  await scanAt(start + 200);
  pageNext = null;
  assert.deepEqual((await scanAt(start + 260)).due, [2_440]);
});

test("an id given out again with another expiry is corrected", async () => {
  const start = nowS();
  open.set(2_450n, start + 86_400);
  await scanAt(start);
  open.set(2_450n, start + 100);
  assert.deepEqual((await scanAt(start + 200)).due, [2_450]);
});

test("a node that refuses long pages is read in short ones, with nothing missed", async () => {
  const start = nowS();
  maxPage = 200n;
  for (const id of [1n, 200n, 201n, 1_000n, 1_001n, 2_450n]) open.set(id, start - 120);
  assert.deepEqual((await scanAt(start)).due, [1, 200, 201, 1_000, 1_001, 2_450]);
});

test("a failed scan forgets nothing: the next one still finds what is due", async () => {
  const start = nowS();
  open.set(5n, start + 100);
  await scanAt(start);
  failPages = true;
  at(start + 200);
  await assert.rejects(() => findDue(start + 200));
  failPages = false;
  assert.deepEqual((await scanAt(start + 300)).due, [5]);
});

test("every six hours a scan reads the whole book again", async () => {
  const start = nowS();
  await scanAt(start);
  assert.deepEqual((await scanAt(start + 6 * 3_600 - 1)).pages, [1001, 2001]);
  assert.deepEqual((await scanAt(start + 6 * 3_600)).pages, [1, 1001, 2001]);
});

test("a full scan that fails does not keep what is due from being found", async () => {
  const start = nowS();
  const later = start + 6 * 3_600;
  open.set(2_450n, later - 100);
  await scanAt(start);
  refusedPage = 1; // the whole book cannot be read, the newest ids can
  const first = await scanAt(later);
  assert.ok(first.pages.includes(1), "it was asked for");
  assert.deepEqual(first.due, [2_450]);
  assert.deepEqual(await scanAt(later + 60), { due: [2_450], pages: [1001, 2001] }, "but not again by every scan");
  refusedPage = 0;
  assert.deepEqual((await scanAt(later + 1_860)).pages, [1, 1001, 2001]);
});

test("a page refused for now is asked for again, and the scan completes", async () => {
  const start = nowS();
  open.set(5n, start - 120);
  open.set(2_450n, start - 120);
  refusals = 2;
  assert.deepEqual((await scanAt(start)).due, [5, 2_450]);
});

test("a position that expires while the scan runs is due when it ends", async () => {
  const start = nowS();
  open.set(5n, start - 58); // two seconds short of the grace
  slow = 60;
  const run = findDue();
  await new Promise((r) => setTimeout(r, 40));
  at(start + 5);
  assert.deepEqual(ids((await run).groups), [5]);
});

test("a reader does not wait for a long scan: unknown, never empty, and answered once it is done", async () => {
  const start = nowS();
  open.set(5n, start - 900);
  slow = 80;
  const early = await recentDue(start - 600, 30);
  assert.equal(early.groups, null);
  assert.match(early.error, /still running/);
  const done = await recentDue(start - 600);
  assert.deepEqual(ids(done.groups), [5]);
});

test("the waiting list names a position a minute after its fixing, as its Settle button does", async () => {
  const start = nowS();
  open.set(5n, start - 59);
  assert.deepEqual((await waiting()).groups, []);
  at(start + 1);
  assert.deepEqual((await waiting()).groups, [{ expiry: start - 59, count: 1, ids: ["5"] }]);
});

test("a scan that takes over a minute still answers, and the next readers use it", async () => {
  const start = nowS();
  open.set(5n, start - 900);
  slow = 60;
  const first = recentDue(start + 65);
  await new Promise((r) => setTimeout(r, 40));
  at(start + 65);
  assert.deepEqual(ids((await first).groups), [5]);
  slow = 0;
  at(start + 95);
  const { reads, value } = await counted(() => recentDue(nowS()));
  assert.deepEqual(reads, { block: 0, call: 0 });
  assert.deepEqual(ids(value.groups), [5]);
  at(start + 5 * 65 + 1);
  assert.equal((await recentDue(nowS())).source, "started", "not for ever: others settle too");
});

test("the waiting list is an error, never empty, when the positions cannot be read", async () => {
  failPages = true;
  assert.equal((await dueRoute()).status, 503);
});
