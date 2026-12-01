/**
 * API input handling and login scope (review findings on the network-facing
 * surface): bad WebSocket frames and aborted requests end one connection,
 * never the process; bodies are capped; account channels need a valid login
 * whatever the case of the address; a revoked session key's tokens and
 * private feeds stop at once; a malformed login timestamp is refused.
 */
import assert from "node:assert/strict";
import { connect } from "node:net";
import { once } from "node:events";
import { after, before, test } from "node:test";

import { clearingAbi } from "../shared/abi.ts";
import { loginMessage } from "../shared/orders.ts";
import { Stack, later, sleep, type Actor } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;

before(async () => {
  s = await Stack.start("api");
  ser = await s.list(later(3 * 3600), 60_000, true);
  await s.feed([{ name: ser.name, mark: 100 }]);
});
after(async () => {
  await s.stop();
});

async function alive() {
  assert.equal(s.matcher.exitCode, null, `matcher exited:\n${s.logs.join("")}`);
  assert.equal(s.matcher.signalCode, null);
  const r = await fetch(`${s.matcherUrl}/health`);
  assert.equal(r.status, 200);
}

async function raw(method: string, params: unknown, token?: string) {
  const r = await fetch(s.matcherUrl, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as any;
}

/** A WebSocket client that collects every message. */
async function socket() {
  const ws = new WebSocket(s.matcherUrl.replace("http", "ws") + "/ws");
  const got: any[] = [];
  ws.addEventListener("message", (ev) => got.push(JSON.parse(String(ev.data))));
  await new Promise((r, j) => {
    ws.addEventListener("open", r, { once: true });
    ws.addEventListener("error", j, { once: true });
  });
  const reply = async (id: number, ms = 5_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = got.find((x) => x.id === id);
      if (m) return m;
      await sleep(30);
    }
    throw new Error(`no reply ${id}`);
  };
  return { ws, got, reply, send: (o: unknown) => ws.send(typeof o === "string" ? o : JSON.stringify(o)) };
}

async function wsLogin(c: Awaited<ReturnType<typeof socket>>, a: Actor, id: number) {
  const ts = Date.now();
  const signature = await a.session!.signMessage({ message: loginMessage(a.address, a.session!.address, ts) });
  c.send({ jsonrpc: "2.0", id, method: "private/login", params: { account: a.address, signer: a.session!.address, timestamp: ts, signature } });
  const r = await c.reply(id);
  assert.ok(r.result?.token, JSON.stringify(r));
}

test("R23a a null or malformed WebSocket message does not crash the matcher", async () => {
  const c = await socket();
  c.send("null");
  c.send("42");
  c.send("[1,2]");
  c.send({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: "orderbook.x" } });
  c.send({ jsonrpc: "2.0", id: 2, method: "public/subscribe", params: { channels: [1, null, { a: 1 }] } });
  c.send({ jsonrpc: "2.0", id: 3, method: "public/unsubscribe", params: { channels: 7 } });
  assert.deepEqual((await c.reply(1)).result, []);
  assert.deepEqual((await c.reply(2)).result, []);
  assert.deepEqual((await c.reply(3)).result, []);
  c.ws.close();
  await alive();
});

test("R23b a broken WebSocket frame ends that connection, not the process", async () => {
  const sock = connect(s.port, "127.0.0.1");
  await once(sock, "connect");
  sock.write(
    "GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  await once(sock, "data"); // 101 Switching Protocols
  // A client frame without the mask bit is a protocol error for the server.
  sock.write(Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f]));
  await Promise.race([once(sock, "close"), sleep(3_000)]);
  sock.destroy();
  await sleep(300);
  await alive();
});

test("R23c an aborted POST and an oversized body are handled; the matcher keeps serving", async () => {
  const sock = connect(s.port, "127.0.0.1");
  await once(sock, "connect");
  sock.write("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{\"jsonrpc\":\"2.0\",");
  await sleep(200);
  sock.destroy(); // the client goes away mid-body
  await sleep(300);
  await alive();

  const big = await fetch(s.matcherUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(70 * 1024) });
  assert.equal(big.status, 413);
  await alive();
});

test("R23d account channels need a valid login whatever the address case", async () => {
  const a = await s.trader(10_000n);
  const lc = a.address.toLowerCase();
  const c = await socket();
  c.send({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: [`0X${lc.slice(2)}.orders`, `${lc}.orders`, `0x${lc.slice(2).toUpperCase()}.balances`] } });
  assert.deepEqual((await c.reply(1)).result, [], "no account channel without a login");
  await wsLogin(c, a, 2);
  c.send({ jsonrpc: "2.0", id: 3, method: "public/subscribe", params: { channels: [`0X${lc.slice(2)}.orders`] } });
  assert.deepEqual((await c.reply(3)).result, [`0X${lc.slice(2)}.orders`], "own channel accepted in any case after login");
  const other = s.actor().address.toLowerCase();
  c.send({ jsonrpc: "2.0", id: 4, method: "public/subscribe", params: { channels: [`${other}.orders`, `0X${other.slice(2)}.orders`] } });
  assert.deepEqual((await c.reply(4)).result, [], "another account's channel is refused");
  c.ws.close();
});

test("R23e revoking a session key ends its logins and its private feed at once", async () => {
  const a = await s.trader(10_000n);
  const lc = a.address.toLowerCase();
  const c = await socket();
  await wsLogin(c, a, 1);
  c.send({ jsonrpc: "2.0", id: 2, method: "public/subscribe", params: { channels: [`${lc}.orders`] } });
  await c.reply(2);
  // The feed works before the revoke.
  const first = await s.order(a, ser, { isBuy: false, lots: 1, price: 150 });
  assert.equal(first.status, "open");
  const seen = async (pred: (m: any) => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (c.got.some(pred)) return true;
      await sleep(50);
    }
    return false;
  };
  assert.ok(await seen((m) => m.params?.channel === `${lc}.orders` && m.params.data.order_status === "open", 5_000), "order update on the private feed");
  assert.ok((await raw("private/get_balance", {}, a.token)).result, "token works before the revoke");

  await s.mined(await s.write(a, s.clearing, clearingAbi, "revokeSession", [a.session!.address]));
  // The indexer sees the revoke and cancels the key's orders; the token stops working.
  let code: number | undefined;
  for (let i = 0; i < 60 && code !== -32001; i++) {
    code = (await raw("private/get_balance", {}, a.token)).error?.code;
    if (code !== -32001) await sleep(200);
  }
  assert.equal(code, -32001, "a revoked key's token is refused");
  assert.equal((await raw("private/cancel_all", {}, a.token)).error?.code, -32001, "and cannot cancel either");
  await sleep(1_000);
  assert.ok(!(await s.book(ser.name)).asks.some((l: any) => l.price === 150), "the revoke cancelled the key's order");
  assert.ok(!c.got.some((m) => m.params?.channel === `${lc}.orders` && m.params.data.order_status === "cancelled"), "the cancel caused by the revoke is not pushed to the revoked login");
  c.ws.close();
});

test("R23g a socket that logs in as another account (a wallet switch) stops getting the first account's feed", async () => {
  const a = await s.trader(10_000n);
  const b = await s.trader(10_000n);
  const la = a.address.toLowerCase();
  const lb = b.address.toLowerCase();
  const c = await socket();
  await wsLogin(c, a, 1);
  c.send({ jsonrpc: "2.0", id: 2, method: "public/subscribe", params: { channels: [`${la}.orders`] } });
  assert.deepEqual((await c.reply(2)).result, [`${la}.orders`]);
  const seen = async (pred: (m: any) => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (c.got.some(pred)) return true;
      await sleep(50);
    }
    return false;
  };
  const first = await s.order(a, ser, { isBuy: false, lots: 1, price: 151 });
  assert.equal(first.status, "open");
  assert.ok(await seen((m) => m.params?.channel === `${la}.orders` && m.params.data.order_status === "open", 5_000), "A's feed works while A is logged in");

  await wsLogin(c, b, 3);
  c.send({ jsonrpc: "2.0", id: 4, method: "public/subscribe", params: { channels: [`${lb}.orders`] } });
  assert.deepEqual((await c.reply(4)).result, [`${lb}.orders`]);
  const before = c.got.length;
  const second = await s.order(a, ser, { isBuy: false, lots: 1, price: 152 });
  assert.equal(second.status, "open");
  const mine = await s.order(b, ser, { isBuy: false, lots: 1, price: 153 });
  assert.equal(mine.status, "open");
  assert.ok(await seen((m) => m.params?.channel === `${lb}.orders` && m.params.data.order_status === "open", 5_000), "B's own feed works");
  await sleep(500);
  assert.ok(!c.got.slice(before).some((m) => m.params?.channel === `${la}.orders`), "nothing of A's is pushed to the socket now logged in as B");
  c.ws.close();
});

test("R23h a refused login on a socket ends its earlier login: no account data is pushed after it", async () => {
  const a = await s.trader(10_000n);
  const la = a.address.toLowerCase();
  const c = await socket();
  await wsLogin(c, a, 1);
  c.send({ jsonrpc: "2.0", id: 2, method: "public/subscribe", params: { channels: [`${la}.orders`] } });
  assert.deepEqual((await c.reply(2)).result, [`${la}.orders`]);
  // Another account's login that fails (here a stale timestamp) replaces A's.
  const b = await s.trader(1_000n);
  c.send({ jsonrpc: "2.0", id: 3, method: "private/login", params: { account: b.address, signer: b.session!.address, timestamp: 1, signature: "0x" + "11".repeat(65) } });
  assert.ok((await c.reply(3)).error, "the login is refused");
  const before = c.got.length;
  assert.equal((await s.order(a, ser, { isBuy: false, lots: 1, price: 154 })).status, "open");
  await sleep(800);
  assert.ok(!c.got.slice(before).some((m) => m.params?.channel === `${la}.orders`), "A's feed stopped with the refused login");
  c.send({ jsonrpc: "2.0", id: 4, method: "public/subscribe", params: { channels: [`${la}.orders`] } });
  assert.deepEqual((await c.reply(4)).result, [], "and A's channel needs a new login");
  c.ws.close();
});

test("R23f a non-numeric login timestamp is refused", async () => {
  const a = await s.trader(1_000n);
  for (const timestamp of ["abc", "1e400", null, 1.5]) {
    const r = await raw("private/login", { account: a.address, signer: a.session!.address, timestamp, signature: "0x" + "11".repeat(65) });
    assert.equal(r.error?.message, "stale login timestamp", `timestamp ${JSON.stringify(timestamp)}`);
  }
  await alive();
});

test("R26 the service log has one event line per order step, with ids and reasons and no signature", async () => {
  const a = await s.trader(5_000n);
  const o = await s.order(a, ser, { isBuy: true, lots: 2, price: 90 });
  await s.rpc("private/cancel", { nonce: o.nonce.toString() }, a.token);
  await sleep(300);
  const id = `${a.address.toLowerCase()}:${o.nonce}`;
  const events = s.logs
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("[event] "))
    .map((l) => JSON.parse(l.slice(8)));
  const mine = events.filter((e) => e.order_id === id);
  assert.deepEqual(mine.map((e) => e.kind), ["order_accepted", "order_closed"]);
  assert.equal(mine[0].side, "buy");
  assert.equal(mine[0].lots, "2");
  assert.equal(mine[0].signed_by, "session");
  assert.equal(mine[1].status, "cancelled");
  assert.ok(mine[0].seq < mine[1].seq && mine[0].at <= mine[1].at, "time-ordered");
  assert.ok(!s.logs.join("").includes(o.signature.slice(2, 66)), "no signature in the log");
});
