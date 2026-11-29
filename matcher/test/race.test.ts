import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { parseEventLogs } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import { Stack, later, sleep, type Actor } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;

before(async () => {
  s = await Stack.start("race");
  ser = await s.list(later(3 * 3600), 60_000, true);
});
after(async () => s?.stop());

const LOW = { maxPriorityFeePerGas: 1n, maxFeePerGas: 50_000_000_000n };
const HIGH = { maxPriorityFeePerGas: 40_000_000_000n, maxFeePerGas: 80_000_000_000n };

async function pending(n: number) {
  for (let i = 0; i < 80; i++) {
    const st = (await s.anvilRpc("txpool_status")) as any;
    if (Number(st.pending) >= n) return;
    await sleep(100);
  }
  throw new Error(`expected ${n} pending transactions`);
}

async function trades(fromBlock: bigint) {
  const logs = await s.pub.getLogs({ address: s.clearing, fromBlock, toBlock: "latest" });
  return parseEventLogs({ abi: clearingAbi, logs, eventName: "Trade" }) as any[];
}

async function untilStatus(a: Actor, nonce: bigint, want: string) {
  for (let i = 0; i < 80; i++) {
    const o = await s.orderStatus(a, nonce);
    if (o?.order_status === want) return o;
    await sleep(150);
  }
  return s.orderStatus(a, nonce);
}

test("S3 a reverted fill: the failing maker is cancelled, the other maker's lots return with their priority", async () => {
  const m1 = await s.trader(5_000n);
  const m2 = await s.trader(1_250n);
  const t = await s.trader(5_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const o1 = await s.order(m1, ser, { isBuy: false, lots: 1, price: 100 });
  const o2 = await s.order(m2, ser, { isBuy: false, lots: 1, price: 100 });
  const later1 = await s.order(m1, ser, { isBuy: false, lots: 1, price: 100 }); // queued behind o1 and o2
  const before = await s.chainBalance(t);
  await s.rpc("dev/hold_submitter", { hold: true });
  const r = await s.order(t, ser, { isBuy: true, lots: 2, price: 100, tif: "ioc" });
  assert.equal(r.fills[0].legs.length, 2);
  // m2 withdraws its collateral on-chain before the fill is sent.
  await s.mined(await s.write(m2, s.clearing, clearingAbi, "withdraw", [1_000_000_000n]));
  await s.rpc("dev/hold_submitter", { hold: false });
  await s.settled();
  const f = (await s.rpc("private/get_trades", {}, t.token)).find((x: any) => x.fill_id === r.fills[0].fill_id);
  assert.equal(f.status, "reverted");
  assert.deepEqual(await s.chainBalance(t), before);
  assert.equal((await untilStatus(m2, o2.nonce, "cancelled")).cancel_reason, "insufficient_balance");
  assert.equal((await s.orderStatus(t, r.nonce)).cancel_reason, "ioc_remainder");
  // o1 is back, still ahead of later1.
  const probe = await s.trader(5_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const p = await s.order(probe, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
  assert.equal(p.fills[0].legs[0].maker_order_id.endsWith(`:${o1.nonce}`), true);
  await s.settled();
  assert.equal((await s.orderStatus(m1, later1.nonce)).filled_lots, 0);

  // A maker cancelled while its leg was pending does not come back after a revert.
  const m3 = await s.trader(5_000n);
  const m4 = await s.trader(1_250n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  await s.rpc("private/cancel_all", {}, m1.token);
  const o3 = await s.order(m3, ser, { isBuy: false, lots: 1, price: 99 });
  await s.order(m4, ser, { isBuy: false, lots: 1, price: 99 });
  await s.rpc("dev/hold_submitter", { hold: true });
  await s.order(t, ser, { isBuy: true, lots: 2, price: 99, tif: "ioc" });
  await s.rpc("private/cancel", { nonce: o3.nonce.toString() }, m3.token);
  await s.mined(await s.write(m4, s.clearing, clearingAbi, "withdraw", [1_000_000_000n]));
  await s.rpc("dev/hold_submitter", { hold: false });
  await s.settled();
  assert.equal((await s.orderStatus(m3, o3.nonce)).order_status, "cancelled");
  assert.deepEqual((await s.book(ser.name)).asks, []);
});

test("S4 kill -9 between broadcast and receipt: no duplicate fill, same book after restart", async () => {
  const m = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const mk = await s.order(m, ser, { isBuy: false, lots: 3, price: 105 });
  const from = await s.pub.getBlockNumber();
  await s.anvilRpc("evm_setAutomine", [false]);
  const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 105, tif: "ioc" });
  await pending(1); // the signed fill is in the mempool; its receipt is not
  const bookBefore = await s.book(ser.name);
  await s.kill9AndRestart();
  await s.anvilRpc("evm_mine");
  await s.anvilRpc("evm_setAutomine", [true]);
  await s.settled();
  const evs = (await trades(from + 1n)).filter((e) => e.args.takerNonce === r.nonce);
  assert.equal(evs.length, 1, "exactly one Trade on chain");
  const f = (await s.rpc("private/get_trades", {}, t.token)).find((x: any) => x.fill_id === r.fills[0].fill_id);
  assert.equal(f.status, "confirmed");
  assert.equal((await s.orderStatus(m, mk.nonce)).filled_lots, 1);
  assert.deepEqual((await s.book(ser.name)).asks, bookBefore.asks);
  assert.equal(await s.position(t, ser.id), 1n);
  await s.rpc("private/cancel_all", {}, m.token);
});

test("S24 fill vs revoke: chain order decides; the off-chain cancel survives kill -9", async () => {
  // (a) The fill lands first: it stands; the revoke only stops later matches.
  const a = await s.trader(10_000n);
  const t = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const first = await s.order(a, ser, { isBuy: false, lots: 1, price: 110 });
  const restingA = await s.order(a, ser, { isBuy: false, lots: 1, price: 130 });
  const from = await s.pub.getBlockNumber();
  await s.anvilRpc("evm_setAutomine", [false]);
  const r1 = await s.order(t, ser, { isBuy: true, lots: 1, price: 110, tif: "ioc" });
  await pending(1);
  await s.write(a, s.clearing, clearingAbi, "revokeSession", [a.session!.address], LOW);
  await pending(2);
  await s.anvilRpc("evm_mine");
  await s.anvilRpc("evm_setAutomine", [true]);
  await s.settled();
  await s.loginMain(a); // the revoked key's token no longer works
  assert.equal((await trades(from + 1n)).filter((e) => e.args.takerNonce === r1.nonce).length, 1);
  assert.equal((await s.orderStatus(a, first.nonce)).order_status, "filled");
  assert.equal((await untilStatus(a, restingA.nonce, "cancelled")).cancel_reason, "session_revoked");
  assert.equal((await s.order(a, ser, { isBuy: false, lots: 1, price: 120 })).reason, "session_invalid");

  // (b) The revoke lands first: the fill reverts, the other maker's lots return.
  const b = await s.trader(10_000n);
  const c = await s.trader(10_000n);
  const u = await s.trader(10_000n);
  await s.feed([{ name: ser.name, mark: 100 }]);
  const ob = await s.order(b, ser, { isBuy: false, lots: 1, price: 111 });
  const oc = await s.order(c, ser, { isBuy: false, lots: 1, price: 112, main: true });
  await s.rpc("dev/hold_submitter", { hold: true });
  const r2 = await s.order(u, ser, { isBuy: true, lots: 2, price: 112, tif: "ioc" });
  assert.equal(r2.fills[0].legs.length, 2);
  const from2 = await s.pub.getBlockNumber();
  await s.anvilRpc("evm_setAutomine", [false]);
  await s.write(b, s.clearing, clearingAbi, "revokeSession", [b.session!.address], HIGH);
  await pending(1);
  await s.rpc("dev/hold_submitter", { hold: false });
  await pending(2);
  await s.anvilRpc("evm_mine");
  await s.anvilRpc("evm_setAutomine", [true]);
  await s.settled();
  assert.equal((await trades(from2 + 1n)).filter((e) => e.args.takerNonce === r2.nonce).length, 0, "the fill reverted");
  const f = (await s.rpc("private/get_trades", {}, u.token)).find((x: any) => x.fill_id === r2.fills[0].fill_id);
  assert.equal(f.status, "reverted");
  await s.loginMain(b);
  assert.equal((await untilStatus(b, ob.nonce, "cancelled")).cancel_reason, "session_revoked");
  assert.equal((await s.orderStatus(c, oc.nonce)).order_status, "open");
  assert.deepEqual((await s.book(ser.name)).asks.map((l: any) => [l.price, l.lots]), [[112, 1], [130, 0]].filter((x) => x[1] > 0));

  // Restart with SIGKILL: the off-chain cancels and the revoked key stay as they were.
  await s.kill9AndRestart();
  // The revoked session keys cannot log in again; read the accounts with their main keys.
  await assert.rejects(s.login(b));
  await assert.rejects(s.login(a));
  b.session = undefined;
  a.session = undefined;
  await s.login(b);
  await s.login(a);
  assert.equal((await s.orderStatus(b, ob.nonce)).order_status, "cancelled");
  assert.equal((await s.orderStatus(a, restingA.nonce)).order_status, "cancelled");
  assert.equal((await s.orderStatus(c, oc.nonce)).order_status, "open");
  assert.deepEqual((await s.book(ser.name)).asks.map((l: any) => [l.price, l.lots]), [[112, 1]]);
});
