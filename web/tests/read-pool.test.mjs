// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The server's read endpoints (lib/desk/readPool.ts), against local JSON-RPC
// servers that answer, refuse the way the Flashblocks endpoint did on
// 12 December 2026 (-32016 over rate limit), revert, lag a block, or fail
// with HTTP 503. A refusing endpoint rests while the next answers; a metered
// one is used only within its budget.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createPublicClient, encodeAbiParameters, parseAbi } from "viem";

// readPool.ts imports rpcFallback.ts without an extension, as Next resolves it.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith("file:")) {
      const url = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, context);
    }
    return next(specifier, context);
  },
});
const { failure, meteredAt, meteredPerMinFromEnv, ReadPool, readPoolUrls, readUrlsFromEnv } = await import("../lib/desk/readPool.ts");

const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const abi = parseAbi(["function nextPositionId() view returns (uint256)"]);

function rpcServer(answer) {
  const s = { mode: "answer", calls: 0, url: "", server: null };
  s.server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id } = JSON.parse(body);
      s.calls++;
      if (s.mode === "http-503") return res.writeHead(503).end("busy");
      const error = {
        "rate-limited": { code: -32016, message: "over rate limit" },
        revert: { code: 3, message: "execution reverted", data: "0x" },
        behind: { code: -32000, message: "header not found" },
      }[s.mode];
      const out = error
        ? { jsonrpc: "2.0", id, error }
        : { jsonrpc: "2.0", id, result: encodeAbiParameters([{ type: "uint256" }], [answer]) };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  return s;
}

const flash = rpcServer(1n);
const standard = rpcServer(2n);
const keyed = rpcServer(3n);
const all = [flash, standard, keyed];
before(async () => {
  for (const s of all) {
    await new Promise((r) => s.server.listen(0, "127.0.0.1", r));
    s.url = `http://127.0.0.1:${s.server.address().port}`;
  }
});
after(() => all.forEach((s) => s.server.close()));

function setup(modes, { meteredPerMin = 0, restMs = 5_000 } = {}) {
  all.forEach((s, i) => {
    s.mode = modes[i] ?? "answer";
    s.calls = 0;
  });
  const clock = { t: 1_000_000 };
  // Local servers stand in for GIWA's hosts: only the third is metered here.
  const pool = new ReadPool(all.map((s) => s.url), {
    timeout: 2_000,
    restMs,
    meteredPerMin,
    metered: (_url, i) => i === 2,
    now: () => clock.t,
  });
  const client = createPublicClient({ transport: pool.transport() });
  const read = () => client.readContract({ abi, address: CORE, functionName: "nextPositionId" });
  const calls = () => all.map((s) => s.calls);
  return { pool, clock, read, calls };
}

const failed = (p) => p.then(() => assert.fail("the read should fail"), (e) => e);

test("a rate-limited first endpoint rests: the next reads go straight to the second", async () => {
  const { read, calls, clock } = setup(["rate-limited", "answer"]);
  assert.equal(await read(), 2n);
  assert.deepEqual(calls(), [1, 1, 0]);
  assert.equal(await read(), 2n);
  assert.equal(await read(), 2n);
  assert.deepEqual(calls(), [1, 3, 0], "the refusing endpoint is not asked again while it rests");
  clock.t += 5_001;
  flash.mode = "answer";
  assert.equal(await read(), 1n, "after its rest it is asked first again");
  assert.deepEqual(calls(), [2, 3, 0]);
});

test("an answer every endpoint would give (a revert) is returned, not sent down the list", async () => {
  const { read, calls, pool } = setup(["revert", "answer"]);
  const err = await failed(read());
  assert.match(err.message, /revert/i);
  assert.deepEqual(calls(), [1, 0, 0]);
  assert.equal(pool.stats().endpoints[0].restingMs, 0, "a revert does not rest the endpoint");
});

test("an endpoint without the block yet: the next answers, and the first is not rested", async () => {
  const { read, calls, pool } = setup(["behind", "answer"]);
  assert.equal(await read(), 2n);
  assert.deepEqual(calls(), [1, 1, 0]);
  assert.equal(pool.stats().endpoints[0].restingMs, 0);
});

test("HTTP 503 is a refusal: rest, next endpoint, no retry on the same one", async () => {
  const { read, calls, pool } = setup(["http-503", "answer"]);
  assert.equal(await read(), 2n);
  assert.deepEqual(calls(), [1, 1, 0]);
  assert.ok(pool.stats().endpoints[0].restingMs > 0);
});

test("budget 0 (the default): reads never reach the metered endpoint, even with both others refusing", async () => {
  const { read, calls, pool } = setup(["rate-limited", "rate-limited", "answer"]);
  const err = await failed(read());
  assert.match(err.message + " " + (err.details ?? ""), /over rate limit/);
  assert.deepEqual(calls(), [1, 1, 0]);
  assert.deepEqual(pool.stats().endpoints.map((e) => e.role), ["primary", "fallback"]);
  // Both resting now: the next read fails at once, without a request, and says why.
  const again = await failed(read());
  assert.deepEqual(calls(), [1, 1, 0]);
  assert.equal(again.shortMessage, "No RPC endpoint free.");
  assert.equal(
    again.details,
    "primary resting (RPC Request failed. (over rate limit)), fallback resting (RPC Request failed. (over rate limit))",
  );
  assert.doesNotMatch(again.message, /127\.0\.0\.1|http:/, "no URL in what is logged");
});

test("budget 3 a minute: the metered endpoint answers 3 reads, then none until the budget refills", async () => {
  const { read, calls, clock, pool } = setup(["rate-limited", "rate-limited", "answer"], { meteredPerMin: 3, restMs: 60_000 });
  for (let i = 0; i < 3; i++) assert.equal(await read(), 3n);
  assert.deepEqual(calls(), [1, 1, 3]);
  const err = await failed(read());
  assert.match(err.details, /metered over its 3\/min budget/);
  assert.deepEqual(calls(), [1, 1, 3], "no request past the budget");
  clock.t += 20_000; // a third of a minute: one more
  assert.equal(await read(), 3n);
  await failed(read());
  assert.deepEqual(calls(), [1, 1, 4]);
  const metered = pool.stats().endpoints[2];
  assert.equal(metered.role, "metered");
  assert.equal(metered.sent, 4);
  assert.equal(pool.stats().meteredPerMin, 3);
});

test("the budget counts every metered attempt, failed ones too", async () => {
  // restMs 0: only the budget stops the metered endpoint here, not a rest.
  const { read, calls, clock } = setup(["rate-limited", "rate-limited", "rate-limited"], { meteredPerMin: 3, restMs: 0 });
  for (let i = 0; i < 5; i++) await failed(read());
  assert.equal(calls()[2], 3, "three refused attempts spend the three requests");
  keyed.mode = "behind";
  clock.t += 20_000;
  await failed(read());
  await failed(read());
  assert.equal(calls()[2], 4, "an answer from behind the head spends one too");
});

test("reads at the same moment cannot overspend the budget", async () => {
  const { read, calls } = setup(["rate-limited", "rate-limited", "answer"], { meteredPerMin: 3, restMs: 0 });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => read()));
  assert.equal(calls()[2], 3);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
});

test("with the free endpoints answering, the metered one is never used", async () => {
  const { read, calls } = setup(["answer", "answer", "answer"], { meteredPerMin: 100 });
  for (let i = 0; i < 5; i++) await read();
  assert.deepEqual(calls(), [5, 0, 0]);
});

test("which endpoints are metered, and the budget setting", () => {
  assert.equal(meteredAt("https://sepolia-rpc-flashblocks.giwa.io", 0), false);
  assert.equal(meteredAt("https://sepolia-rpc.giwa.io", 1), false);
  assert.equal(meteredAt("https://giwa-sepolia.g.example.com/v2/KEY", 2), true);
  assert.equal(meteredAt("https://keyed.example/rpc", 0), false, "RPC_URL itself is never budgeted");
  assert.equal(meteredPerMinFromEnv(undefined), 0);
  assert.equal(meteredPerMinFromEnv(""), 0);
  assert.equal(meteredPerMinFromEnv("abc"), 0);
  assert.equal(meteredPerMinFromEnv("-5"), 0);
  assert.equal(meteredPerMinFromEnv("120.7"), 120);
});

test("failure: what each answer means for the endpoint", async () => {
  const one = (mode) => {
    flash.mode = mode;
    return failed(new ReadPool([flash.url], { timeout: 2_000 }).request({ method: "eth_call", params: [] }));
  };
  assert.equal(failure(await one("rate-limited")), "refused");
  assert.equal(failure(await one("http-503")), "refused");
  assert.equal(failure(await one("revert")), "final");
  assert.equal(failure(await one("behind")), "behind");
  assert.equal(failure(new Error("fetch failed")), "refused");
});

// RPC_READ_URL: a provider for the server's reads only, asked first, never budgeted.

function dedicatedSetup(modes, { meteredPerMin = 0 } = {}) {
  all.forEach((s, i) => {
    s.mode = modes[i] ?? "answer";
    s.calls = 0;
  });
  const clock = { t: 1_000_000 };
  // keyed stands in for the dedicated provider, then flash and standard as GIWA's hosts.
  const urls = readPoolUrls([keyed.url], flash.url, standard.url);
  const pool = new ReadPool(urls, {
    timeout: 2_000,
    meteredPerMin,
    dedicated: [keyed.url],
    metered: (url) => !url.includes("127.0.0.1"),
    now: () => clock.t,
  });
  const client = createPublicClient({ transport: pool.transport() });
  const read = () => client.readContract({ abi, address: CORE, functionName: "nextPositionId" });
  return { pool, clock, read, calls: () => [keyed.calls, flash.calls, standard.calls] };
}

test("a dedicated read endpoint is asked first; GIWA's hosts are not asked while it answers", async () => {
  const { read, calls, pool } = dedicatedSetup(["answer", "answer", "answer"]);
  assert.equal(await read(), 3n);
  assert.equal(await read(), 3n);
  assert.deepEqual(calls(), [2, 0, 0]);
  assert.deepEqual(pool.stats().endpoints.map((e) => e.role), ["dedicated", "primary", "fallback"]);
});

test("a dedicated endpoint out of quota rests, and the reads go on to GIWA's hosts as before", async () => {
  // all = [flash, standard, keyed]; keyed is the dedicated one here.
  const { read, calls, clock, pool } = dedicatedSetup(["answer", "answer", "rate-limited"]);
  assert.equal(await read(), 1n);
  assert.equal(await read(), 1n);
  assert.deepEqual(calls(), [1, 2, 0], "asked once, then left alone while it rests");
  assert.equal(pool.stats().endpoints[0].refused, 1);
  clock.t += 5_001;
  keyed.mode = "answer";
  assert.equal(await read(), 3n, "after its rest it is asked first again");
});

test("a dedicated endpoint is never budgeted, even at budget 0", async () => {
  const { read, calls } = dedicatedSetup(["rate-limited", "rate-limited", "answer"], { meteredPerMin: 0 });
  assert.equal(await read(), 3n);
  assert.deepEqual(calls(), [1, 0, 0]);
});

test("RPC_READ_URL: which endpoints, in which order", () => {
  assert.deepEqual(readUrlsFromEnv(undefined), []);
  assert.deepEqual(readUrlsFromEnv(""), []);
  assert.deepEqual(readUrlsFromEnv(" https://a.example/k , https://b.example/k,,https://a.example/k "), ["https://a.example/k", "https://b.example/k"]);
  const flashUrl = "https://sepolia-rpc-flashblocks.giwa.io";
  // Unset: the same list as the keeper's, as before.
  assert.deepEqual(readPoolUrls([], flashUrl, undefined), [flashUrl, "https://sepolia-rpc.giwa.io"]);
  assert.deepEqual(readPoolUrls(["https://giwa-sepolia.nodit.io/KEY"], flashUrl, "https://sepolia-rpc.giwa.io,https://giwa-sepolia.g.alchemy.com/v2/KEY"), [
    "https://giwa-sepolia.nodit.io/KEY",
    flashUrl,
    "https://sepolia-rpc.giwa.io",
    "https://giwa-sepolia.g.alchemy.com/v2/KEY",
  ]);
  // With the default metered rule: the dedicated one is not metered, RPC_URL is primary, the keeper's keyed provider stays budgeted.
  const urls = readPoolUrls(["https://giwa-sepolia.nodit.io/KEY"], flashUrl, "https://sepolia-rpc.giwa.io,https://giwa-sepolia.g.alchemy.com/v2/KEY");
  const pool = new ReadPool(urls, { timeout: 1_000, meteredPerMin: 1, dedicated: ["https://giwa-sepolia.nodit.io/KEY"] });
  assert.deepEqual(pool.stats().endpoints.map((e) => e.role), ["dedicated", "primary", "fallback", "metered"]);
  assert.doesNotMatch(JSON.stringify(pool.stats()), /KEY|nodit|alchemy/, "stats carry no URL or key");
  const off = new ReadPool(urls, { timeout: 1_000, dedicated: ["https://giwa-sepolia.nodit.io/KEY"] });
  assert.deepEqual(off.stats().endpoints.map((e) => e.role), ["dedicated", "primary", "fallback"], "budget 0 still leaves the keeper's provider out");
});
