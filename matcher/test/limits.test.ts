/**
 * The network-facing limits on a local stack: a client that floods orders,
 * logins or sockets is refused without cost to the matcher, and another
 * address is not affected. Loopback is a trusted proxy, so X-Forwarded-For
 * picks the client address here.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { WebSocket as Client } from "ws";

import { loginMessage, orderToJson } from "../shared/orders.ts";
import { Stack, later, sleep, type Actor } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;
before(async () => {
  s = await Stack.start("limits", { env: { MATCHER_ORDERS_PER_IP_S: "15", MATCHER_LOGINS_PER_IP_MIN: "5", MATCHER_RELAY_PER_IP_MIN: "3", MATCHER_SOCKETS_PER_IP: "3" } });
  ser = await s.list(later(3 * 3600), 60_000, true);
  await s.feed([{ name: ser.name, mark: 100 }]);
});
after(async () => s?.stop());

async function raw(method: string, params: unknown, ip: string, token?: string) {
  const r = await fetch(s.matcherUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(r.status, 200);
  return (await r.json()) as any;
}
async function login(a: Actor, ip: string) {
  const ts = Date.now();
  const signature = await a.wallet.account!.signMessage!({ message: loginMessage(a.address, a.address, ts) });
  return raw("private/login", { account: a.address, signer: a.address, timestamp: ts, signature }, ip);
}
const order = (a: Actor, nonce: bigint, lots = 0n) => ({
  order: orderToJson({ account: a.address, signer: a.address, seriesId: BigInt(ser.id), isBuy: true, lots, limitPrice: 1n, tif: 0, reduceOnly: false, nonce, epoch: 0n, expiry: BigInt(later(3600)) }),
  signature: `0x${"00".repeat(65)}`,
});
const rows = async () => (await s.rpc("dev/log", { limit: 1_000_000 })).length as number;

test("L1 a flood of junk orders writes nothing; each answer keeps the shape of a rejection", async () => {
  const a = s.actor();
  const { token } = (await login(a, "198.51.100.1")).result;
  const before = await rows();
  const seen: Record<string, number> = {};
  const end = Date.now() + 3_000;
  let n = 1n;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      while (Date.now() < end) {
        const nonce = n++;
        const { result } = await raw("private/order", order(a, nonce), "198.51.100.1", token);
        seen[result.reason] = (seen[result.reason] ?? 0) + 1;
        assert.equal(result.status, "rejected");
        assert.deepEqual(result.fills, []);
        assert.equal(result.order.order_status, "rejected");
        assert.equal(result.order.cancel_reason, result.reason);
        assert.equal(result.order.nonce, String(nonce));
      }
    }),
  );
  assert.deepEqual(Object.keys(seen).sort(), ["bad_amount", "rate_limited"]);
  assert.ok(seen.bad_amount <= 40, `10 a second get as far as a check: ${seen.bad_amount}`);
  assert.ok(seen.rate_limited > 100);
  assert.equal(await rows(), before);
  assert.equal((await s.rpc("dev/status")).orders, 0);
});

test("L2 many accounts behind one address share its order limit; another address is free", async () => {
  const accts = [s.actor(), s.actor(), s.actor()];
  const tokens = [];
  for (const [i, a] of accts.entries()) tokens.push((await login(a, `198.51.100.${10 + i}`)).result.token);
  const burst = await Promise.all(accts.flatMap((a, i) => Array.from({ length: 9 }, (_, j) => raw("private/order", order(a, BigInt(j + 1)), "203.0.113.7", tokens[i]))));
  const reasons = burst.map((r) => r.result.reason);
  assert.equal(reasons.filter((r) => r === "bad_amount").length, 15);
  assert.equal(reasons.filter((r) => r === "rate_limited").length, 12);
  await sleep(1_100);
  assert.equal((await raw("private/order", order(accts[0], 50n), "203.0.113.8", tokens[0])).result.reason, "bad_amount");
});

test("L3 logins are limited per address, before any chain read; a malformed signature is a login error", async () => {
  const ip = "198.51.100.2";
  const bad = await raw("private/login", { account: s.actor().address, signer: s.actor().address, timestamp: Date.now(), signature: "0x12" }, ip);
  assert.deepEqual([bad.error.code, bad.error.message], [-32002, "bad login signature"]);
  for (let i = 0; i < 4; i++) assert.ok((await login(s.actor(), ip)).result?.token);
  assert.equal((await login(s.actor(), ip)).error.code, -32005);
  assert.ok((await login(s.actor(), "198.51.100.3")).result?.token);
});

test("L4 relay_info with an account is limited per address; without one it is not", async () => {
  const ip = "198.51.100.4";
  const ask = () => raw("public/relay_info", { account: s.owner.address }, ip);
  for (let i = 0; i < 3; i++) assert.ok((await ask()).result.account);
  assert.equal((await ask()).error.code, -32018, "temporary, which the terminal retries");
  assert.ok((await raw("public/relay_info", {}, ip)).result);
});

test("L5 sockets are limited per address, and channels per socket", async () => {
  const open = (ip: string) => {
    const ws = new Client(`${s.matcherUrl.replace("http", "ws")}/ws`, { headers: { "x-forwarded-for": ip } });
    return new Promise<{ ws: Client; code: number | null }>((done) => {
      ws.on("close", (code) => done({ ws, code }));
      ws.on("open", () => setTimeout(() => done({ ws, code: null }), 300));
    });
  };
  const mine = [];
  for (let i = 0; i < 3; i++) mine.push(await open("198.51.100.5"));
  assert.deepEqual(mine.map((x) => x.code), [null, null, null]);
  assert.equal((await open("198.51.100.5")).code, 1013);
  const other = await open("198.51.100.6");
  assert.equal(other.code, null);
  mine[0].ws.close();
  await sleep(300);
  assert.equal((await open("198.51.100.5")).code, null, "a closed socket makes room");
  const answer = new Promise<any>((done) => other.ws.on("message", (raw) => done(JSON.parse(String(raw)))));
  other.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: Array.from({ length: 600 }, (_, i) => `trades.X${i}`) } }));
  assert.equal((await answer).result.length, 500);
  for (const x of [...mine, other]) x.ws.terminate();
});

test("L6 client_order_id is a short string", async () => {
  const a = s.actor();
  const { token } = (await login(a, "198.51.100.7")).result;
  for (const tag of ["x".repeat(129), { a: 1 }]) assert.equal((await raw("private/order", { ...order(a, 5n), client_order_id: tag }, "198.51.100.7", token)).error.code, -32602);
  assert.equal((await raw("private/order", { ...order(a, 5n), client_order_id: "x".repeat(128) }, "198.51.100.7", token)).result.reason, "bad_amount");
});

test("L7 a restarted matcher takes the orders of a session key off the book when the key ends", async () => {
  const a = s.actor();
  await s.fund(a, 10_000n);
  await s.withSession(a, 25);
  assert.equal((await s.order(a, ser, { isBuy: true, lots: 3, price: 90 })).status, "open");
  // Nothing else may tell the restarted matcher of the session: neither a login of
  // the user nor its event in the blocks the indexer reads again.
  (s as any).sessionActors.pop();
  await s.anvilRpc("anvil_mine", ["0x14"]);
  const head = await s.pub.getBlockNumber();
  for (let i = 0; i < 50 && BigInt((await s.rpc("dev/status")).indexer_cursor) < head; i++) await sleep(100);
  await s.kill9AndRestart();
  assert.equal((await s.book(ser.name)).bids.length, 1);
  let bids = 1;
  for (let i = 0; i < 80 && bids; i++) {
    await sleep(500);
    bids = (await s.book(ser.name)).bids.length;
  }
  assert.equal(bids, 0);
});
