/**
 * Listen address. With HOST=0.0.0.0 (container setup) a separate process
 * reaches HTTP and WebSocket on a non-loopback address; dev hooks still
 * answer only to loopback peers. With the default (127.0.0.1) the same
 * address is refused.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { test } from "node:test";

import { Stack, later } from "./harness.ts";

const lanIp = Object.values(networkInterfaces())
  .flat()
  .find((x) => x && x.family === "IPv4" && !x.internal)?.address;

// Runs in its own process: a client that knows nothing but the matcher URL.
const CLIENT = `
const [base, inst] = process.argv.slice(1);
const out = {};
const post = async (method, params = {}) => {
  const r = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return r.json();
};
try {
  out.health = (await fetch(base + "/health")).status;
  out.instruments = (await post("public/get_all_instruments")).result?.map((x) => x.instrument_name);
  out.devHttp = (await post("dev/set_feed", { index: 1 })).error?.message ?? "answered";
  out.privNoLogin = (await post("private/get_balance")).error?.code;
  const ws = new WebSocket(base.replace("http", "ws") + "/ws");
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws error")); });
  const got = [];
  ws.onmessage = (ev) => got.push(JSON.parse(String(ev.data)));
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: ["orderbook." + inst] } }));
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "public/get_ticker", params: { instrument_name: inst } }));
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "dev/log", params: {} }));
  const until = Date.now() + 5000;
  while (Date.now() < until && got.length < 4) await new Promise((r) => setTimeout(r, 50));
  ws.close();
  out.wsSnapshot = got.find((m) => m.method === "subscription")?.params?.data?.publish_id;
  out.wsTicker = got.find((m) => m.id === 2)?.result?.instrument_name;
  out.wsDev = got.find((m) => m.id === 3)?.error?.message ?? "answered";
} catch (err) {
  out.error = String(err?.cause?.code ?? err?.message ?? err);
}
console.log(JSON.stringify(out));
`;

function client(base: string, inst: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const p = spawn("node", ["--input-type=module", "-e", CLIENT, base, inst], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", () => {
      try {
        resolve(JSON.parse(out.trim().split("\n").pop()!));
      } catch {
        reject(new Error(`client failed: ${out}${err}`));
      }
    });
  });
}

test("R22 HOST=0.0.0.0: HTTP and WebSocket from a separate process on a non-loopback address; dev hooks stay loopback-only", { skip: lanIp ? false : "no non-loopback IPv4 address" }, async () => {
  const s = await Stack.start("host", { env: { HOST: "0.0.0.0" } });
  try {
    const ser = await s.list(later(3 * 3600), 60_000, true);
    await s.feed([{ name: ser.name, mark: 100 }]); // loopback peer: dev hooks work

    const remote = await client(`http://${lanIp}:${s.port}`, ser.name);
    assert.equal(remote.error, undefined, JSON.stringify(remote));
    assert.equal(remote.health, 200);
    assert.ok(remote.instruments.includes(ser.name));
    assert.equal(remote.devHttp, "local only", "dev hooks refuse a non-loopback peer over HTTP");
    assert.equal(remote.wsDev, "local only", "dev hooks refuse a non-loopback peer over WebSocket");
    assert.equal(remote.privNoLogin, -32001);
    assert.equal(typeof remote.wsSnapshot, "number", "orderbook snapshot over WebSocket");
    assert.equal(remote.wsTicker, ser.name);

    // Default listen address: the same non-loopback address is refused, loopback works.
    await s.kill9AndRestart({});
    const refused = await client(`http://${lanIp}:${s.port}`, ser.name);
    assert.equal(refused.error, "ECONNREFUSED", JSON.stringify(refused));
    const local = await client(`http://127.0.0.1:${s.port}`, ser.name);
    assert.equal(local.health, 200);
    assert.equal(local.wsTicker, ser.name);
  } finally {
    await s.stop();
  }
});
