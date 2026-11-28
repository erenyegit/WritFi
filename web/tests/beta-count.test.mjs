// Runs scripts/beta-count.mjs against a fake JSON-RPC serving made-up
// positions, and checks every number it prints. Nothing touches a real chain.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeFunctionResult, getAddress, parseAbi, toHex } from "viem";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "beta-count.mjs");
const abi = parseAbi([
  "function nextPositionId() view returns (uint256)",
  "function getPositions(uint256 fromId, uint256 count) view returns ((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium, uint64 settlementPrice, bool assigned, uint8 state)[])",
  "function getWriterPositionIds(address writer) view returns (uint256[])",
]);

const NOW = 1_800_000_000n;
const HEAD = 5_000n;
const OPEN = 1;
const SETTLED = 2;
const fake = (d) => getAddress("0x" + d.repeat(40));
const TEAM = "0x9264B212Db4ba4378AC0FbB6a3dA32d047770B6B";
const MAKER = "0xD8654bB768b3D37bCf0f4211743a8149481E1eEa";
const A = fake("1"); // invited: one expired and open, one settled and assigned
const B = fake("2"); // not invited: one not expired yet
const C = fake("3"); // invited, but wrote #3 before the baseline: not a first position
const D = fake("4"); // invited, wrote nothing

const pos = (writer, isPut, strikeUsd, qty, expiry, state, assigned = false, priceUsd = 0) => ({
  writer, maker: MAKER, isPut, strike: BigInt(strikeUsd) * 10n ** 8n, qty: BigInt(qty), expiry,
  collateral: 0n, premium: 0n, settlementPrice: BigInt(priceUsd) * 10n ** 8n, assigned, state,
});
const positions = new Map([
  [1n, pos(TEAM, true, 74000, 500000, NOW - 999999n, SETTLED, false, 75518)],
  [2n, pos(TEAM, true, 74000, 500000, NOW - 999999n, SETTLED, false, 75518)],
  [3n, pos(C, true, 61400, 20000, NOW - 99999n, SETTLED, true, 61039)],
  [4n, pos(TEAM, true, 62200, 20000, NOW - 99999n, SETTLED, true, 61039)],
  [5n, pos(TEAM, false, 61700, 20000, NOW - 99999n, SETTLED, false, 61039)],
  [6n, pos(TEAM, false, 60900, 20000, NOW - 99999n, SETTLED, true, 61039)],
  [7n, pos(A, true, 61000, 100000, NOW - 600n, OPEN)],
  [8n, pos(A, false, 61500, 100000, NOW - 1200n, SETTLED, true, 61600)],
  [9n, pos(B, true, 60800, 100000, NOW + 900n, OPEN)],
  [10n, pos(TEAM, true, 61200, 20000, NOW - 600n, OPEN)],
  [11n, pos(C, true, 61100, 100000, NOW - 1800n, SETTLED, false, 61300)],
]);
const NEXT = 12n;
const byWriter = (w) => [...positions].filter(([, p]) => p.writer === w).map(([id]) => id);

function answer(req) {
  if (req.method === "eth_blockNumber") return toHex(HEAD);
  if (req.method === "eth_getBlockByNumber") {
    return { number: toHex(HEAD), timestamp: toHex(NOW), hash: "0x" + "ab".repeat(32), parentHash: "0x" + "cd".repeat(32), transactions: [] };
  }
  if (req.method !== "eth_call") throw new Error("unexpected " + req.method);
  const { functionName, args } = decodeFunctionData({ abi, data: req.params[0].data });
  if (functionName === "nextPositionId") return encodeFunctionResult({ abi, functionName, result: NEXT });
  if (functionName === "getWriterPositionIds") return encodeFunctionResult({ abi, functionName, result: byWriter(getAddress(args[0])) });
  const [from, count] = args;
  const page = [];
  for (let id = from === 0n ? 1n : from; id < from + count && id < NEXT; id++) page.push(positions.get(id));
  return encodeFunctionResult({ abi, functionName, result: page });
}

let server;
let url;
let dir;
before(async () => {
  server = http.createServer((q, s) => {
    let b = "";
    q.on("data", (d) => (b += d)).on("end", () => {
      const req = JSON.parse(b);
      const one = (r) => {
        try {
          return { jsonrpc: "2.0", id: r.id, result: answer(r) };
        } catch (e) {
          return { jsonrpc: "2.0", id: r.id, error: { code: -32601, message: e.message } };
        }
      };
      s.writeHead(200, { "content-type": "application/json" });
      s.end(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
  dir = mkdtempSync(path.join(tmpdir(), "count-"));
});
after(() => server.close());

const count = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn("node", [SCRIPT, ...args], { env: { ...process.env, RPC_URL: url } });
    let o = "";
    let e = "";
    p.stdout.on("data", (d) => (o += d));
    p.stderr.on("data", (d) => (e += d));
    p.on("close", (code) => (code === 0 ? resolve(o) : reject(new Error(`exit ${code}: ${e}`))));
  });

const baseline = (participants) => {
  const f = path.join(dir, `baseline-${participants.length}.json`);
  writeFileSync(f, JSON.stringify({ startBlock: 4000, startedAt: "fake", startPositionId: 7, team: [{ address: TEAM, role: "team" }], participants }));
  return f;
};

test("counts first wallets once, positions by state, and keeps the team out", async () => {
  const out = await count([baseline([A, C, D])]);
  assert.match(out, /first position \| 2 \(invited 1, not on the list 1\) \|/);
  assert.match(out, /Outside positions written \| 4 \|/);
  assert.match(out, /\| Expired \| 3 \|/);
  assert.match(out, /Expired and settled \| 2 \|/);
  assert.match(out, /Expired, still open \| 1 \|/);
  assert.match(out, /Not expired yet \| 1 \|/);
  assert.match(out, /\| 8 \| `0x1{40}` \| yes \| call \| .* \| settled at \$61,600, assigned \|/);
  assert.match(out, /\| 11 \| `0x3{40}` \| yes \| put \| .* \| settled at \$61,300, kept \|/);
  assert.ok(!/\| 10 \| `0x9264/.test(out), "a team position stays out of the outside table");
  assert.match(out, /\| #7, #10 \|/, "but it is listed as waiting for settlement");
  assert.match(out, /no position yet: `0x4{40}`$/m);
});

test("a widened snapshot's members count as invited, a kept one off its ranking included", async () => {
  const cohort = path.join(dir, "cohort-widened.json");
  writeFileSync(
    cohort,
    JSON.stringify({
      cohortId: "lb-test-plus1",
      snapshotAt: "2026-11-26T09:00:00.000Z",
      size: 1,
      rule: "test rule",
      keep: { file: "current-writers.txt", count: 2 },
      counts: { kept: 2, selected: 1 },
      // B was kept from the list before, but is not in this export's ranking.
      members: [A, B, D],
      ranking: [
        { rank: 1, wallet: A, selected: true, kept: true },
        { rank: 2, wallet: D, selected: true },
      ],
    }),
  );
  const out = await count([baseline([]), "--cohort", cohort]);
  assert.match(out, /Cohort lb-test-plus1: snapshot 2026-11-26T09:00:00.000Z, 2 kept from current-writers\.txt and the top 1 of the rest/);
  assert.match(out, /3 wallets invited/);
  // B is off the ranking, but a member: invited, not "not on the list".
  assert.match(out, /first position \| 2 \(invited 2, not on the list 0\) \|/);
});

test("takes the invited wallets from a cohort snapshot and names it", async () => {
  const cohort = path.join(dir, "cohort.json");
  writeFileSync(
    cohort,
    JSON.stringify({
      cohortId: "lb-test-top2",
      snapshotAt: "2026-11-24T09:00:00.000Z",
      size: 2,
      rule: "test rule",
      ranking: [
        { rank: 1, wallet: A, selected: true },
        { rank: 2, wallet: D, selected: true },
        { rank: 3, wallet: B, selected: false },
      ],
    }),
  );
  const out = await count([baseline([]), "--cohort", cohort]);
  assert.match(out, /Cohort lb-test-top2: snapshot 2026-11-24T09:00:00.000Z, top 2/);
  assert.match(out, /2 wallets invited/);
  // B ranked but was not selected: it counts as outside, not invited.
  assert.match(out, /first position \| 2 \(invited 1, not on the list 1\) \|/);
  assert.match(out, /\| 9 \| `0x2{40}` \| no \|/);
});

test("internal test wallets are left out of every count and reported apart", async () => {
  // B is ours: its open position #9 leaves the outside counts and the table.
  const list = path.join(dir, "internal.txt");
  writeFileSync(list, `INTERNAL_WRITERS=${B.toLowerCase()}\n`);
  const out = await count([baseline([A, C, D]), "--internal", list]);
  assert.match(out, /1 internal test wallets left out/);
  assert.match(out, /first position \| 1 \(invited 1, not on the list 0\) \|/);
  assert.match(out, /Outside positions written \| 3 \|/);
  assert.match(out, /Not expired yet \| 0 \|/);
  assert.ok(!/\| 9 \| `0x2{40}`/.test(out), "an internal position stays out of the outside table");
  assert.match(out, /Internal test wallets, not counted above: 1 positions from 1 of 1 wallets \(0 settled, 1 open\)\./);
});
