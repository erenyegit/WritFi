/**
 * The post-deploy health check (scripts/health.ts). Against the local test
 * stack it must refuse what is not preview-ready (local chain, manual feeds,
 * no keeper, open dev hooks, a terminal built for a local matcher). Against a
 * stand-in that answers like a healthy preview it must pass every check.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";

import { privateKeyToAccount } from "viem/accounts";
import { WebSocketServer } from "ws";

import { MATCHER_ROOT } from "../src/config.ts";
import { KEYS, Stack, later } from "./harness.ts";

let s: Stack;
const servers: Server[] = [];

before(async () => {
  s = await Stack.start("health");
  const ser = await s.list(later(3 * 3600), 60_000, true);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const m = await s.trader(10_000n);
  await s.order(m, ser, { isBuy: false, lots: 1, price: 120 });
  await s.order(m, ser, { isBuy: true, lots: 1, price: 80 });
});
after(async () => {
  for (const x of servers) x.close();
  await s.stop();
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, server };
}

/** A terminal page whose script chunk names the given matcher URL. */
async function trader(matcher: string) {
  const { url } = await serve((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<html><head><title>Writ Trader · Testnet</title><script src="/_next/static/chunks/main-1.js"></script></head></html>`);
    }
    res.writeHead(200, { "content-type": "application/javascript" });
    res.end(`var cfg={matcherUrl:"${matcher}"};`);
  });
  return url;
}

function run(env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const p = spawn("node", ["scripts/health.ts"], { cwd: MATCHER_ROOT, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code: code ?? -1, out }));
  });
}

test("R25a the local test stack is reported as not preview-ready, check by check", async () => {
  const r = await run({ MATCHER_URL: s.matcherUrl, RPC_URL: s.rpcUrl, TRADER_URL: await trader("http://127.0.0.1:8790") });
  assert.equal(r.code, 1);
  assert.match(r.out, /\[FAIL\] health\s+the matcher runs against a local chain/);
  assert.match(r.out, /\[FAIL\] feeds\s+index manual/);
  assert.match(r.out, /\[FAIL\] keeper\s+no keeper/);
  assert.match(r.out, /\[FAIL\] series\s+1 open · 0 with a valid Pyth\/Deribit mark/);
  // The stack's maker is not the team maker (the deployment's maker is), so none of the depth is labelled.
  assert.match(r.out, /\[WARN\] book\s+1 of 1 open series have both bids and asks · none of the depth is TEAM_MAKER_ADDRESS's/);
  assert.match(r.out, /\[PASS\] websocket/);
  assert.match(r.out, /\[FAIL\] dev hooks\s+dev\/set_feed answered/);
  assert.match(r.out, /\[PASS\] chain\s+chain 91342 · clearing has code/);
  assert.match(r.out, /\[FAIL\] trader .*built with a local matcher URL/);
  // No relayer keys on this stack: zero-ETH join is off, and that is not preview-ready.
  assert.match(r.out, /\[FAIL\] relayer gas\s+relayer disabled/);
});

test("R25b a healthy preview stand-in passes every check; R25c a skipped or warned check is not healthy; R25e a stuck relayer queue fails", async () => {
  const head = Number(await s.pub.getBlockNumber());
  const filler = privateKeyToAccount(KEYS[1]).address;
  const keeper = privateKeyToAccount(KEYS[9]).address;
  const relayJoin = privateKeyToAccount(KEYS[7]).address;
  const relayRevoke = privateKeyToAccount(KEYS[8]).address;
  const name = "BTC-29NOV26-60000-C";
  // team_lots on every level: a number when the matcher knows the team maker, null when it does not.
  let teamLots: number | null = 5;
  const idle = () => ({
    enabled: true,
    join_sender: relayJoin,
    revoke_sender: relayRevoke,
    queue: { join: 0, revoke: 0 },
    in_flight: { join: null as string | null, revoke: null as string | null },
    in_flight_age_s: { join: null as number | null, revoke: null as number | null },
    oldest_queued_age_s: { join: null as number | null, revoke: null as number | null },
    recovering: false,
    last_error: null as string | null,
    budget: { day: "2026-12-01", used_eth: "0.0001", total_eth: "0.01" },
  });
  let relayer = idle();
  // Laid over the healthy /health answer and instrument list.
  let extra: Record<string, unknown> = {};
  let lateSeries: unknown[] = [];
  const { url, server } = await serve(async (req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const t = Math.floor(Date.now() / 1000);
    if (req.method === "GET" && req.url === "/health") {
      return json({
        ok: true,
        local: false,
        clearing: s.clearing,
        filler,
        index_source: "pyth",
        index: { value: 60000, time: t - 1, source: "pyth" },
        iv_fetched_at: t - 20,
        feed_error: null,
        queue: 0,
        in_flight: 0,
        recovering: false,
        keeper: { address: keeper, proof_source: "hermes", last_error: null },
        relayer,
        stuck: {},
        indexer_cursor: String(head),
        ...extra,
      });
    }
    let body = "";
    for await (const c of req) body += c;
    const msg = JSON.parse(body || "{}");
    const result: Record<string, unknown> = {
      "public/get_all_instruments": [{ instrument_name: name, state: "open", cutoff: t + 3600, expiry: t + 3660 }, ...lateSeries],
      "public/get_ticker": { instrument_name: name, mark_status: "ok", iv_source: "deribit_exact", index_source: "pyth" },
      "public/get_order_book": { bids: [{ price: 90, lots: 5, team_lots: teamLots }], asks: [{ price: 110, lots: 5, team_lots: teamLots }] },
    };
    if (msg.method === "dev/set_feed") return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "local only" } });
    json({ jsonrpc: "2.0", id: msg.id, result: result[msg.method] ?? null });
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) =>
    ws.on("message", () => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "subscription", params: { channel: `orderbook.${name}`, data: { publish_id: 7 } } }))),
  );
  const traderUrl = await trader(url);
  const r = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  assert.equal(r.code, 0, r.out);
  for (const check of ["health", "feeds", "submitter", "keeper", "series", "book", "websocket", "dev hooks", "chain", "filler gas", "keeper gas", "relayer gas", "trader"]) {
    assert.match(r.out, new RegExp(`\\[PASS\\] ${check}\\s`), `${check}:\n${r.out}`);
  }
  assert.match(r.out, /\[PASS\] book\s+1 of 1 open series have both bids and asks · team maker depth labelled on 1/);
  assert.match(r.out, new RegExp(`\\[PASS\\] relayer gas\\s+join ${relayJoin} [0-9.]+ ETH · revoke ${relayRevoke} [0-9.]+ ETH .*budget 0\\.0001 of 0\\.01 ETH used today`));
  assert.match(r.out, /All 13 checks PASS\.\nResult: healthy \(exit 0\)\./);

  // R25c: what the runbook calls "every line PASS" is what the exit code checks.
  const noTrader = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl });
  assert.equal(noTrader.code, 1);
  assert.match(noTrader.out, /\[SKIP\] trader\s+TRADER_URL not set: the terminal was not checked/);
  assert.match(noTrader.out, /not met: trader SKIP\.\nResult: NOT HEALTHY \(exit 1\)\./);

  await s.anvilRpc("anvil_setBalance", [filler, "0x5543DF729C000"]); // 0.0015 ETH: a warning is not a pass
  const lowGas = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  await s.anvilRpc("anvil_setBalance", [filler, "0x21E19E0C9BAB2400000"]);
  assert.equal(lowGas.code, 1);
  assert.match(lowGas.out, /\[WARN\] filler gas .*0\.0015 ETH/);
  assert.match(lowGas.out, /not met: filler gas WARN/);

  // Either relayer key low is enough: below 0.002 ETH warns, below 0.001 ETH fails.
  await s.anvilRpc("anvil_setBalance", [relayRevoke, "0x5543DF729C000"]); // 0.0015 ETH
  const lowRelay = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  await s.anvilRpc("anvil_setBalance", [relayRevoke, "0x38D7EA4C68000"]); // 0.001 ETH: still not below the fail line
  await s.anvilRpc("anvil_setBalance", [relayJoin, "0x2386F26FC1000"]); // 0.000625 ETH
  const emptyRelay = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  await s.anvilRpc("anvil_setBalance", [relayJoin, "0x21E19E0C9BAB2400000"]);
  await s.anvilRpc("anvil_setBalance", [relayRevoke, "0x21E19E0C9BAB2400000"]);
  assert.equal(lowRelay.code, 1);
  assert.match(lowRelay.out, /\[WARN\] relayer gas .*revoke 0x[0-9a-fA-F]{40} 0\.0015 ETH/);
  assert.match(lowRelay.out, /not met: relayer gas WARN/);
  assert.equal(emptyRelay.code, 1);
  assert.match(emptyRelay.out, /\[FAIL\] relayer gas .*join 0x[0-9a-fA-F]{40} 0\.000625 ETH/);

  // R25e the relayer's queues: recovering or a last error warns; a request in flight
  // on one key for over 5 minutes fails, and the line says which and how long.
  relayer = { ...idle(), last_error: "revoke: rebroadcast refused (max fee per gas less than block base fee)" };
  const lastError = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  relayer = { ...idle(), recovering: true };
  const recovering = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  relayer = { ...idle(), queue: { join: 0, revoke: 3 }, in_flight: { join: null, revoke: `0x${"ab".repeat(32)}` }, in_flight_age_s: { join: null, revoke: 400 }, oldest_queued_age_s: { join: null, revoke: 420 } };
  const stuck = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  relayer = { ...idle(), queue: { join: 1, revoke: 0 }, in_flight: { join: `0x${"cd".repeat(32)}`, revoke: null }, in_flight_age_s: { join: 12, revoke: null }, oldest_queued_age_s: { join: 12, revoke: null } };
  const busy = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  relayer = idle();
  assert.equal(lastError.code, 1);
  assert.match(lastError.out, /\[WARN\] relayer gas .*last error: revoke: rebroadcast refused/);
  assert.match(lastError.out, /not met: relayer gas WARN/);
  assert.equal(recovering.code, 1);
  assert.match(recovering.out, /\[WARN\] relayer gas .*· recovering/);
  assert.equal(stuck.code, 1);
  assert.match(stuck.out, /\[FAIL\] relayer gas .*revoke request in flight for 400 s \(fail above 300\) · revoke queue 3 \(oldest 420 s\)/);
  assert.equal(busy.code, 0, busy.out);
  assert.match(busy.out, /\[PASS\] relayer gas .*join queue 1 \(oldest 12 s\)/);

  // R25f one fill without a result for over 5 minutes fails although nothing is "stuck".
  const check = async (over: Record<string, unknown>) => {
    extra = over;
    const r = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
    extra = {};
    return r;
  };
  const slow = await check({ in_flight: "fill-9", in_flight_age_s: 400, oldest_fill_age_s: 401, queue: 1 });
  assert.equal(slow.code, 1);
  assert.match(slow.out, /\[FAIL\] submitter .*oldest fill without a result 401 s \(fail above 300\)/);
  assert.equal((await check({ in_flight: "fill-9", in_flight_age_s: 3, oldest_fill_age_s: 4, queue: 1 })).code, 0);

  // R25g a series that expired and is not finalized fails, from the keeper's status and from the list alone.
  const k = { address: keeper, proof_source: "hermes", last_error: null };
  const open = await check({ keeper: { ...k, unfinalized: { 12: 700 } } });
  assert.match(open.out, /\[FAIL\] keeper .*series 12 not finalized 700 s after its expiry/);
  assert.equal((await check({ keeper: { ...k, unfinalized: { 12: 60 }, settling_age_s: { 11: 60 } } })).code, 0, "a settlement on its way is healthy");
  const past = Math.floor(Date.now() / 1000) - 700;
  lateSeries = [{ instrument_name: "BTC-LATE", state: "open", cutoff: past - 60, expiry: past }];
  const late = await check({});
  lateSeries = [];
  assert.equal(late.code, 1);
  assert.match(late.out, /\[FAIL\] series\s+expired and not finalized: BTC-LATE \(\d+ s\)/);
  const down = await check({ ok: false, down: ["feeds", "keeper"] });
  assert.match(down.out, /\[FAIL\] health\s+HTTP 200 · down: feeds, keeper/);

  // Unlabelled depth is a warning, and the note says which setting is wrong.
  teamLots = null;
  const unset = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  assert.equal(unset.code, 1);
  assert.match(unset.out, /\[WARN\] book .*TEAM_MAKER_ADDRESS is not set on the matcher/);
  teamLots = 0;
  const wrong = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: traderUrl });
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /\[WARN\] book .*must be the maker's main account, not its session key/);
  teamLots = 5;
  wss.close();
});

test("R25d checks that could not run count as not met", async () => {
  // /health answers 503 with no JSON: everything that depends on it is reported as not run.
  const { url } = await serve((req, res) => {
    if (req.url === "/health") {
      res.writeHead(503);
      return res.end("down");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }));
  });
  const r = await run({ MATCHER_URL: url, RPC_URL: s.rpcUrl, TRADER_URL: url });
  assert.equal(r.code, 1);
  assert.match(r.out, /\[FAIL\] health\s/);
  for (const check of ["feeds", "submitter", "keeper", "chain", "filler gas", "keeper gas", "relayer gas"]) {
    assert.match(r.out, new RegExp(`\\[FAIL\\] ${check}\\s+not run: an earlier check failed`), check);
  }
  assert.match(r.out, /Result: NOT HEALTHY \(exit 1\)\./);
});
