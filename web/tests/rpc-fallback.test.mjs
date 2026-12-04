// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The keeper's endpoints (lib/desk/rpcFallback.ts), against two local JSON-RPC
// servers: the first answers the way the Flashblocks endpoint did on
// 4 December 2026 (-32016 over rate limit), the second answers properly.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { createPublicClient, encodeAbiParameters, HttpRequestError, parseAbi } from "viem";

import { errorLine, rpcTransport, rpcUrls, STANDARD_RPC } from "../lib/desk/rpcFallback.ts";

const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const abi = parseAbi(["function nextPositionId() view returns (uint256)"]);

/** A JSON-RPC server that either refuses every call or answers nextPositionId with 950. */
function rpcServer() {
  const s = { mode: "answer", calls: [], url: "", server: null };
  s.server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id, method } = JSON.parse(body);
      s.calls.push(method);
      const out =
        s.mode === "rate-limited"
          ? { jsonrpc: "2.0", id, error: { code: -32016, message: "over rate limit" } }
          : method === "eth_chainId"
            ? { jsonrpc: "2.0", id, result: "0x164ce" }
            : { jsonrpc: "2.0", id, result: encodeAbiParameters([{ type: "uint256" }], [950n]) };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  return s;
}

const flash = rpcServer();
const standard = rpcServer();
before(async () => {
  for (const s of [flash, standard]) {
    await new Promise((r) => s.server.listen(0, "127.0.0.1", r));
    s.url = `http://127.0.0.1:${s.server.address().port}`;
  }
});
after(() => [flash, standard].forEach((s) => s.server.close()));

const read = (urls) =>
  createPublicClient({ transport: rpcTransport(urls, { timeout: 2_000 }) }).readContract({
    abi,
    address: CORE,
    functionName: "nextPositionId",
  });

function reset(flashMode, standardMode) {
  flash.mode = flashMode;
  standard.mode = standardMode;
  flash.calls.length = 0;
  standard.calls.length = 0;
}

test("a rate-limited first endpoint: the keeper's read is answered by the second", async () => {
  reset("rate-limited", "answer");
  assert.equal(await read([flash.url, standard.url]), 950n);
  assert.deepEqual(flash.calls, ["eth_call"]);
  assert.deepEqual(standard.calls, ["eth_call"]);
});

test("the first endpoint answering: the second is never asked", async () => {
  reset("answer", "answer");
  assert.equal(await read([flash.url, standard.url]), 950n);
  assert.equal(standard.calls.length, 0);
});

test("a single endpoint, as before: the rate limit fails the read and the error says so", async () => {
  reset("rate-limited", "answer");
  let err;
  await read([flash.url]).catch((e) => (err = e));
  assert.ok(err, "the read should fail");
  // What /api/health and the alert used to show.
  assert.equal(err.message.split("\n")[0], "RPC Request failed.");
  // What they show now.
  assert.equal(errorLine(err), "RPC Request failed. (over rate limit)");
  // viem does not retry -32016 on the same endpoint.
  assert.deepEqual(flash.calls, ["eth_call"]);
});

test("both endpoints refusing: the read still fails, with the reason", async () => {
  reset("rate-limited", "rate-limited");
  let err;
  await read([flash.url, standard.url]).catch((e) => (err = e));
  assert.ok(err);
  assert.equal(errorLine(err), "RPC Request failed. (over rate limit)");
});

test("which endpoints the keeper uses", () => {
  const FLASH = "https://sepolia-rpc-flashblocks.giwa.io";
  // Unset or empty: GIWA's standard endpoint follows a GIWA RPC_URL.
  assert.deepEqual(rpcUrls(FLASH), [FLASH, STANDARD_RPC]);
  assert.deepEqual(rpcUrls(FLASH, ""), [FLASH, STANDARD_RPC]);
  assert.deepEqual(rpcUrls(STANDARD_RPC), [STANDARD_RPC]);
  // A local fork is not quietly sent to the public chain.
  assert.deepEqual(rpcUrls("http://127.0.0.1:8545"), ["http://127.0.0.1:8545"]);
  // Set explicitly: that list, in order, without repeats; "none" turns it off.
  assert.deepEqual(rpcUrls(FLASH, ` https://a.example , ${FLASH},https://b.example`), [FLASH, "https://a.example", "https://b.example"]);
  assert.deepEqual(rpcUrls(FLASH, "none"), [FLASH]);
});

test("errorLine keeps plain errors to their first line", () => {
  assert.equal(errorLine(new Error("settleMany reverted in 0xabc\nmore")), "settleMany reverted in 0xabc");
  assert.equal(errorLine("boom"), "boom");
});

test("errorLine leaves URLs out and keeps what the endpoint said short (/api/health is public)", () => {
  const err = new HttpRequestError({
    url: "https://rpc.example/v1/SECRETKEY",
    status: 403,
    details: "denied for https://rpc.example/v1/SECRETKEY " + "x".repeat(300),
  });
  const line = errorLine(err);
  assert.ok(line.startsWith("HTTP request failed. (denied for <url> x"));
  assert.doesNotMatch(line, /SECRETKEY|rpc\.example/);
  assert.ok(line.length <= "HTTP request failed. ()".length + 120);
});
