// node --test trader/lib/jsonrpc.test.ts   (from the repository root; Node 22.6+ runs .ts directly)
//
// callRpc against a real local HTTP server: an answer, an error answer, a
// server that holds the connection open without answering, one that stalls
// after the headers, a proxy error page, a refused connection; and how an
// order's missing answer is reported (writeOutcome).
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { ApiError, callRpc, NoAnswerError, OutcomeUnknownError, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, writeOutcome } from "./jsonrpc.ts";

type Mode = "answer" | "error" | "hang" | "stall-body" | "bad-gateway" | "json-gateway";
let mode: Mode = "answer";
/** Requests the server held open, and how many of them the client closed. */
const held: IncomingMessage[] = [];
let closedByClient = 0;
let url = "";
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method } = JSON.parse(body);
    if (mode === "answer") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { method } }));
    if (mode === "error")
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: "login required" } }));
    if (mode === "bad-gateway") return void res.writeHead(502, { "content-type": "text/html" }).end("<html><body>502 Bad Gateway</body></html>");
    if (mode === "json-gateway") return void res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "Service Unavailable" }));
    // Keep the connection open and answer nothing (or only the headers and part of the body).
    held.push(req);
    res.on("close", () => closedByClient++);
    if (mode === "stall-body") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0","id":');
    }
  });
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const call = (method: string, timeoutMs = 300) => callRpc(url, method, {}, { timeoutMs, id: 1, token: "t" });

test("an answer is returned; an error answer is an ApiError, not a missing answer", async () => {
  mode = "answer";
  assert.deepEqual(await call("private/get_positions"), { method: "private/get_positions" });
  mode = "error";
  await assert.rejects(call("private/get_positions"), (e) => e instanceof ApiError && e.code === -32001 && !(e instanceof NoAnswerError));
});

test("a server that holds the connection open: the call gives up after its timeout and closes the connection", async () => {
  mode = "hang";
  const closedBefore = closedByClient;
  const t0 = Date.now();
  await assert.rejects(call("private/get_positions", 300), (e) => {
    assert.ok(e instanceof NoAnswerError);
    assert.equal(e.reason, "timeout");
    assert.equal(e.method, "private/get_positions");
    assert.equal(e.message, "no answer from the matcher within 0.3 s");
    return true;
  });
  const took = Date.now() - t0;
  assert.ok(took >= 280 && took < 1500, `gave up after ${took} ms`);
  // The held request is closed from the client side, so nothing stays open.
  for (let i = 0; i < 50 && closedByClient === closedBefore; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(closedByClient, closedBefore + 1);
});

test("headers then nothing: the body wait is bounded by the same timeout", async () => {
  mode = "stall-body";
  const t0 = Date.now();
  await assert.rejects(call("private/get_balance", 300), (e) => e instanceof NoAnswerError && e.reason === "timeout");
  assert.ok(Date.now() - t0 < 1500);
});

test("a proxy error page is not the matcher's answer, also one in JSON", async () => {
  mode = "bad-gateway";
  await assert.rejects(call("private/get_positions"), (e) => {
    assert.ok(e instanceof NoAnswerError);
    assert.equal(e.reason, "unreadable");
    assert.match(e.message, /HTTP 502/);
    return true;
  });
  // JSON with an "error" field, but not a JSON-RPC answer: not a refusal by the matcher.
  mode = "json-gateway";
  let err: unknown;
  await call("private/order").catch((e) => (err = e));
  assert.ok(err instanceof NoAnswerError && err.reason === "unreadable" && /HTTP 503/.test(err.message));
  assert.ok(writeOutcome(err, "private/order") instanceof OutcomeUnknownError);
});

test("a refused connection is a network error", async () => {
  const dead = createServer();
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
  const port = (dead.address() as AddressInfo).port;
  await new Promise<void>((r) => dead.close(() => r()));
  await assert.rejects(callRpc(`http://127.0.0.1:${port}`, "private/get_positions", {}, { timeoutMs: 2000, id: 1 }), (e) => e instanceof NoAnswerError && e.reason === "network");
});

test("an order that got no answer in time is reported as not known, never as failed", async () => {
  mode = "hang";
  let err: unknown;
  await call("private/order", 300).catch((e) => (err = e));
  const out = writeOutcome(err, "private/order");
  assert.ok(out instanceof OutcomeUnknownError);
  assert.match(out.message, /^no answer from the matcher within 0\.3 s, so whether it went through is not known: it may have\./);
  assert.match(out.message, /check them before sending it again$/);
  assert.doesNotMatch(out.message, /fail|reject|cancel/i);
  // Also a lost connection or a proxy error page in place of the order's answer.
  assert.ok(writeOutcome(new NoAnswerError("private/order", "network", "the connection to the matcher failed (x)"), "private/order") instanceof OutcomeUnknownError);
  assert.ok(writeOutcome(new NoAnswerError("private/cancel", "unreadable", "the matcher's answer could not be read (HTTP 504)"), "private/cancel") instanceof OutcomeUnknownError);
});

test("an order's own error answer stays a failure; a login with no answer on the way means the order was not sent", () => {
  const refused = new ApiError(-32003, "order account does not match login");
  assert.equal(writeOutcome(refused, "private/order"), refused);
  const login = writeOutcome(new NoAnswerError("private/login", "timeout", "no answer from the matcher within 5 s"), "private/order");
  assert.ok(login instanceof Error && !(login instanceof OutcomeUnknownError));
  assert.equal((login as Error).message, "not sent: logging in again failed (no answer from the matcher within 5 s)");
  const other = new Error("boom");
  assert.equal(writeOutcome(other, "private/order"), other);
});

test("reads give up well before writes", () => {
  assert.ok(READ_TIMEOUT_MS >= 2_000 && READ_TIMEOUT_MS <= 10_000);
  assert.ok(WRITE_TIMEOUT_MS > READ_TIMEOUT_MS);
});
