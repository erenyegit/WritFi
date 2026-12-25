/**
 * Regression tests for the submitter findings:
 *   R1 a broadcast whose RPC response is lost is not a revert; the hash is followed
 *   R2 a crash after the submission outcome is written is reconciled on restart
 *   R3 queued, unsent fills are re-checked against mark, band and session first
 *   R4 the manual-exit quote lists only counter orders that can fill now
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { parseEventLogs } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import { Stack, later, sleep, type Actor } from "./harness.ts";

async function tradesFor(s: Stack, fromBlock: bigint, takerNonce: bigint) {
  const logs = await s.pub.getLogs({ address: s.clearing, fromBlock, toBlock: "latest" });
  return (parseEventLogs({ abi: clearingAbi, logs, eventName: "Trade" }) as any[]).filter((e) => e.args.takerNonce === takerNonce);
}

async function fillStatus(s: Stack, a: Actor, fillId: string) {
  return (await s.rpc("private/get_trades", {}, a.token)).find((x: any) => x.fill_id === fillId)?.status;
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - t0 > ms) return v;
    await sleep(150);
  }
}

describe("R1 lost RPC responses", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r1", { proxy: true });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R1a the send reaches the chain but its response is lost: the fill confirms, it is never marked reverted", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 2, price: 100 });
    const from = await s.pub.getBlockNumber();
    s.proxyMode = "lose_send";
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    await until(async () => s.proxied.lost, (n) => n >= 1);
    assert.ok(s.proxied.lost >= 1, "the send response was dropped");
    s.proxyMode = "pass";
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
    assert.equal((await tradesFor(s, from + 1n, r.nonce)).length, 1);
    assert.equal(await s.position(t, ser.id), 1n);
    await s.rpc("private/cancel_all", {}, m.token);
  });

  test("R1b lost response while the block is not mined yet: the reserve stays held, kill -9, restart, then the fill confirms", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 1, price: 101 });
    const from = await s.pub.getBlockNumber();
    await s.anvilRpc("evm_setAutomine", [false]);
    s.proxyMode = "lose_send";
    const lostBefore = s.proxied.lost;
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 101, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    await until(async () => s.proxied.lost, (n) => n > lostBefore);
    await sleep(1_500);
    // Unknown outcome: still matched, the maker's lot is not back on the book, its reserve is held.
    assert.equal(await fillStatus(s, t, fillId), "matched");
    assert.deepEqual((await s.book(ser.name)).asks, []);
    assert.equal((await s.balance(m)).reserve, "1200.000000");
    await s.kill9AndRestart();
    s.proxyMode = "pass";
    await sleep(800);
    assert.equal(await fillStatus(s, t, fillId), "matched", "after restart the submission is still followed, not dropped as stale");
    await s.anvilRpc("evm_mine");
    await s.anvilRpc("evm_setAutomine", [true]);
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
    assert.equal((await tradesFor(s, from + 1n, r.nonce)).length, 1);
    assert.equal((await s.orderStatus(m, mk.nonce)).order_status, "filled");
  });

  test("R1c the RPC is down during simulation and signing: the fill waits and goes out when it is back", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 102 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 102, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    s.proxyMode = "down";
    await s.rpc("dev/hold_submitter", { hold: false });
    await sleep(2_500);
    assert.equal(await fillStatus(s, t, fillId), "matched", "an unreachable RPC is not a revert");
    s.proxyMode = "pass";
    await s.feed([{ name: ser.name, mark: 100 }]);
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
  });
});

describe("R2 crash after the submission outcome", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r2", { env: { MATCHER_FAULT: "exit_after_submission_outcome" } });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R2 the submission says confirmed, the process dies before the fill log: restart confirms the fill once", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 2, price: 100 });
    const from = await s.pub.getBlockNumber();
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    assert.equal(await s.matcherExited(), "SIGKILL");
    await s.kill9AndRestart({}); // restart without the fault
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
    assert.equal((await tradesFor(s, from + 1n, r.nonce)).length, 1);
    const o = await s.orderStatus(m, mk.nonce);
    assert.equal(o.filled_lots, 1);
    assert.equal(o.pending_lots, 0);
    assert.deepEqual((await s.book(ser.name)).asks.map((l: any) => [l.price, l.lots]), [[100, 1]]);
  });
});

describe("R3 pre-send check", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r3");
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R3a the band moved while the fill waited: nothing is sent, the session maker is cancelled for price_band", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const nonce0 = await s.fillerNonce();
    await s.feed([{ name: ser.name, mark: 300 }]); // floor 150 > the maker's 100
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    assert.equal(await s.fillerNonce(), nonce0, "no transaction was sent");
    assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "reverted");
    assert.equal((await s.orderStatus(m, mk.nonce)).cancel_reason, "price_band");
    assert.equal((await s.orderStatus(t, r.nonce)).cancel_reason, "ioc_remainder");
  });

  test("R3b the mark went stale while the fill waited: nothing is sent, the maker is not cancelled and its lot is back", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 1, price: 103 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 103, tif: "ioc" });
    const nonce0 = await s.fillerNonce();
    await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 20 });
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    assert.equal(await s.fillerNonce(), nonce0);
    assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "reverted");
    const o = await s.orderStatus(m, mk.nonce);
    assert.equal(o.order_status, "open");
    assert.equal(o.pending_lots, 0);
    await s.rpc("private/cancel_all", {}, m.token);
  });

  test("R3c one of two legs fails the check: the fill is amended and only the valid leg goes on chain", async () => {
    const ms = await s.trader(10_000n); // session maker, will fall out of band
    const mm = await s.trader(10_000n); // main-key maker, no session band
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const o1 = await s.order(ms, ser, { isBuy: false, lots: 1, price: 104 });
    const o2 = await s.order(mm, ser, { isBuy: false, lots: 1, price: 105, main: true });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 2, price: 105, tif: "ioc", main: true });
    assert.equal(r.fills[0].legs.length, 2);
    const from = await s.pub.getBlockNumber();
    await s.feed([{ name: ser.name, mark: 260 }]); // floor 130: the session maker's 104 is out
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    const evs = await tradesFor(s, from + 1n, r.nonce);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.maker.toLowerCase(), mm.address.toLowerCase());
    assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "confirmed");
    assert.equal((await s.orderStatus(ms, o1.nonce)).cancel_reason, "price_band");
    assert.equal((await s.orderStatus(mm, o2.nonce)).order_status, "filled");
    assert.equal(await s.position(t, ser.id), 1n);
    const tk = await s.orderStatus(t, r.nonce);
    assert.equal(tk.filled_lots, 1);
    assert.equal(tk.cancel_reason, "ioc_remainder");
  });

  test("R3d a session revoked on-chain while the fill waited: nothing is sent, the maker is retired", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 1, price: 106 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 106, tif: "ioc" });
    const nonce0 = await s.fillerNonce();
    await s.mined(await s.write(m, s.clearing, clearingAbi, "revokeSession", [m.session!.address]));
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    assert.equal(await s.fillerNonce(), nonce0);
    assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "reverted");
    await s.loginMain(m); // the revoked key's token no longer works
    assert.equal((await until(() => s.orderStatus(m, mk.nonce), (o: any) => o.order_status === "cancelled")).cancel_reason, "session_revoked");
  });
});

describe("R4 manual-exit quote", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r4");
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R4 only counter orders that can fill now are offered; none means no executable level", async () => {
    const u = await s.trader(10_000n);
    const w = await s.trader(10_000n);
    const mm = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(u, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    const q = (direction: string) => s.rpc("private/get_exit_quote", { instrument_name: ser.name, direction }, u.token);

    await s.order(w, ser, { isBuy: true, lots: 2, price: 90 }); // session bid
    assert.deepEqual((await q("sell")).levels, [{ price: 90, lots: 2, team_lots: 0 }]);
    // Mark goes stale: the session bid cannot fill, so it is not offered.
    await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 15 });
    const stale = await q("sell");
    assert.deepEqual(stale.levels, []);
    assert.equal(stale.not_executable_lots, 2);
    assert.equal(stale.mark_status, "index_stale");
    // A main-key bid is executable without a mark.
    await s.order(mm, ser, { isBuy: true, lots: 1, price: 80, main: true });
    assert.deepEqual((await q("sell")).levels, [{ price: 80, lots: 1, team_lots: 0 }]);
    // With a fresh mark at 40 (cap 80), the session bid at 90 is outside its own band.
    await s.feed([{ name: ser.name, mark: 40 }]);
    assert.deepEqual((await q("sell")).levels, [{ price: 80, lots: 1, team_lots: 0 }]);
    // The user's own order is never offered, and an exit stops at it (self-match):
    // levels behind it are not reachable.
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(u, ser, { isBuy: true, lots: 1, price: 85 });
    const own = await q("sell");
    assert.deepEqual(own.levels.map((l: any) => l.price), [90]);
    assert.equal(own.blocked_by_own_order, 85);
  });
});

describe("R6-R8 node errors and restart rebroadcast", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r6", { proxy: true, env: { MATCHER_DROP_CHECK_MS: "1500" } });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R6 the node answers receipt lookups with an error past the drop check: the landed fill is not declared dropped", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
    s.proxyMode = "receipt_error";
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    await sleep(4_000); // well past the 1.5 s drop check; the tx is mined, the nonce is used
    assert.equal(await fillStatus(s, t, fillId), "matched");
    s.proxyMode = "pass";
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
  });

  test("R7 the node fails eth_call / estimateGas with an internal error: not a revert, the fill waits and then lands", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 101 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 101, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    s.proxyMode = "call_error";
    await s.rpc("dev/hold_submitter", { hold: false });
    await sleep(2_500);
    assert.equal(await fillStatus(s, t, fillId), "matched");
    assert.notEqual((await s.orderStatus(t, r.nonce)).cancel_reason, "fill_failed");
    s.proxyMode = "pass";
    await s.feed([{ name: ser.name, mark: 100 }]);
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
  });

  test("R8 after a restart the stored raw bytes are rebroadcast: a tx that left the mempool still lands", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 102 });
    await s.anvilRpc("evm_setAutomine", [false]);
    s.proxyMode = "lose_send";
    const lost = s.proxied.lost;
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 102, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    await until(async () => s.proxied.lost, (n) => n > lost);
    const pool = (await s.anvilRpc("txpool_content")) as any;
    const filler = Object.keys(pool.pending).find((a) => a.toLowerCase() === s.actor(1).address.toLowerCase())!;
    const hash = (Object.values(pool.pending[filler]) as any[])[0].hash;
    await s.anvilRpc("anvil_dropTransaction", [hash]);
    assert.equal(Number(((await s.anvilRpc("txpool_status")) as any).pending), 0);
    s.proxyMode = "pass";
    await s.kill9AndRestart();
    await until(async () => Number(((await s.anvilRpc("txpool_status")) as any).pending), (n) => n >= 1);
    await s.anvilRpc("evm_mine");
    await s.anvilRpc("evm_setAutomine", [true]);
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
    const rc = await s.pub.getTransactionReceipt({ hash });
    assert.equal(rc.status, "success", "the very same signed transaction landed");
  });
});

describe("R9-R10 exit quote and reserve enforcement", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r9");
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R9 the exit quote stops at the user's own better order (self-match) and says so", async () => {
    const u = await s.trader(10_000n);
    const w = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(u, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    await s.order(w, ser, { isBuy: true, lots: 1, price: 90 });
    // u's own bid at 95 sits ahead of w's 90 on the side a sell exit hits.
    const own = await s.order(u, ser, { isBuy: true, lots: 1, price: 95 });
    const q = await s.rpc("private/get_exit_quote", { instrument_name: ser.name, direction: "sell" }, u.token);
    assert.deepEqual(q.levels, []);
    assert.equal(q.blocked_by_own_order, 95);
    await s.rpc("private/cancel", { nonce: own.nonce.toString() }, u.token);
    const q2 = await s.rpc("private/get_exit_quote", { instrument_name: ser.name, direction: "sell" }, u.token);
    assert.deepEqual(q2.levels, [{ price: 90, lots: 1, team_lots: 0 }]);
    assert.equal(q2.blocked_by_own_order, null);
  });

  test("R10 after a withdrawal only orders that hold cash are cancelled; a sell covered by long lots stays", async () => {
    const x = await s.trader(10n);
    const w = await s.trader(5_000n);
    await s.feed([{ name: ser.name, mark: 300 }]);
    await s.order(w, ser, { isBuy: false, lots: 2, price: 200 });
    await s.order(x, ser, { isBuy: true, lots: 2, price: 200, tif: "ioc" }); // premium 4, balance 6
    await s.settled();
    const covered = await s.order(x, ser, { isBuy: false, lots: 2, price: 500 }); // closes the long: no cash
    const bid = await s.order(x, ser, { isBuy: true, lots: 1, price: 450 }); // holds 4.5
    assert.equal((await s.balance(x)).reserve, "4.500000");
    await s.mined(await s.write(x, s.clearing, clearingAbi, "withdraw", [3_000_000n])); // chain free 3 < 4.5
    const b = await until(() => s.orderStatus(x, bid.nonce), (o: any) => o.order_status !== "open", 10_000);
    assert.equal(b.cancel_reason, "insufficient_balance");
    assert.equal((await s.orderStatus(x, covered.nonce)).order_status, "open");
  });
});

describe("R11-R12 more crash points", () => {
  test("R11 crash after the signed tx is stored, before it is sent: restart sends the stored bytes and the fill confirms", async () => {
    const s = await Stack.start("r11", { env: { MATCHER_FAULT: "exit_after_persist" } });
    try {
      const ser = await s.list(later(3 * 3600), 60_000, true);
      const m = await s.trader(10_000n);
      const t = await s.trader(10_000n);
      await s.feed([{ name: ser.name, mark: 100 }]);
      await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
      const nonce0 = await s.fillerNonce();
      const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" }).catch(() => null);
      assert.equal(await s.matcherExited(), "SIGKILL");
      assert.equal(await s.fillerNonce(), nonce0, "nothing was sent before the crash");
      await s.kill9AndRestart({});
      await s.feed([{ name: ser.name, mark: 100 }]);
      await s.settled(20_000);
      assert.equal(await s.fillerNonce(), nonce0 + 1, "exactly one transaction, the stored one");
      assert.equal(await s.position(t, ser.id), 1n);
      if (r) assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "confirmed");
    } finally {
      await s.stop();
    }
  });

  test("R12 crash right after an IOC is accepted: after restart it is cancelled, never left open", async () => {
    const s = await Stack.start("r12", { env: { MATCHER_FAULT: "exit_after_order_accepted" } });
    try {
      const ser = await s.list(later(3 * 3600), 60_000, true);
      const t = await s.trader(10_000n);
      await s.feed([{ name: ser.name, mark: 100 }]);
      const nonce = BigInt(Date.now()) * 1000n + 777n;
      await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc", nonce }).catch(() => null);
      assert.equal(await s.matcherExited(), "SIGKILL");
      await s.kill9AndRestart({});
      const o = await s.orderStatus(t, nonce);
      assert.equal(o.order_status, "cancelled");
      assert.equal(o.cancel_reason, "ioc_remainder");
      assert.equal((await s.balance(t)).reserve, "0.000000");
    } finally {
      await s.stop();
    }
  });
});

describe("R13 a permanent node error cannot block the queue", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r13", { proxy: true, env: { MATCHER_MAX_UNSIGNED_ATTEMPTS: "3" } });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R13 an unsigned fill that keeps failing pre-send is given up locally; the next fill goes through", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const mk = await s.order(m, ser, { isBuy: false, lots: 2, price: 100 });
    const nonce0 = await s.fillerNonce();
    s.proxyMode = "call_error";
    const r1 = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const st1 = await until(() => fillStatus(s, t, r1.fills[0].fill_id), (x) => x === "reverted", 20_000);
    assert.equal(st1, "reverted");
    assert.equal(await s.fillerNonce(), nonce0, "nothing was signed or sent");
    assert.equal((await s.orderStatus(m, mk.nonce)).pending_lots, 0);
    s.proxyMode = "pass";
    await s.feed([{ name: ser.name, mark: 100 }]);
    const r2 = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    assert.equal(await until(() => fillStatus(s, t, r2.fills[0].fill_id), (x) => x === "confirmed"), "confirmed");
  });
});

describe("R15-R17 deferred reserve, uncross, more than ten legs", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r15");
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R15 a maker whose leg was dropped from an amended fill still gets its deferred reserve check", async () => {
    const m1 = await s.trader(10_000n); // main-key maker, kept
    const m2 = await s.trader(2_500n); // session maker, dropped
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m2, ser, { isBuy: false, lots: 1, price: 104 });
    const other = await s.order(m2, ser, { isBuy: false, lots: 1, price: 300 }); // holds 1,200, not in the fill
    await s.order(m1, ser, { isBuy: false, lots: 1, price: 105, main: true });
    await s.rpc("dev/hold_submitter", { hold: true });
    const r = await s.order(t, ser, { isBuy: true, lots: 2, price: 105, tif: "ioc", main: true });
    assert.equal(r.fills[0].legs.length, 2);
    await s.mined(await s.write(m2, s.clearing, clearingAbi, "withdraw", [2_000_000_000n])); // chain free 500 < 1,200
    await sleep(1_200); // the indexer defers the check: m2 has a pending leg
    assert.equal((await s.orderStatus(m2, other.nonce)).order_status, "open");
    await s.feed([{ name: ser.name, mark: 260 }]); // floor 130: m2's 104 leg is dropped
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    assert.equal(await fillStatus(s, t, r.fills[0].fill_id), "confirmed");
    const o = await until(() => s.orderStatus(m2, other.nonce), (x: any) => x.order_status !== "open", 10_000);
    assert.equal(o.cancel_reason, "insufficient_balance");
  });

  test("R16 a book left crossed by a dropped leg is matched again once the mark is back", async () => {
    const sm = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const ask = await s.order(sm, ser, { isBuy: false, lots: 1, price: 98 });
    await s.rpc("dev/hold_submitter", { hold: true });
    const bid = await s.order(t, ser, { isBuy: true, lots: 1, price: 99, main: true }); // GTC
    await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 20 });
    await s.rpc("dev/hold_submitter", { hold: false });
    await s.settled();
    // The session ask could not trade without a mark: the pair is crossed and waits.
    assert.equal((await s.orderStatus(t, bid.nonce)).order_status, "open");
    assert.equal((await s.orderStatus(sm, ask.nonce)).order_status, "open");
    await s.feed([{ name: ser.name, mark: 100 }]);
    const o = await until(() => s.orderStatus(t, bid.nonce), (x: any) => x.order_status === "filled", 15_000);
    assert.equal(o.order_status, "filled");
    assert.equal((await s.orderStatus(sm, ask.nonce)).order_status, "filled");
  });

  test("R17 a GTC that crosses more than ten makers keeps matching in a second fill", async () => {
    const makers: Actor[] = [];
    for (let i = 0; i < 12; i++) makers.push(await s.trader(2_000n));
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    for (const m of makers) await s.order(m, ser, { isBuy: false, lots: 1, price: 101 });
    await s.feed([{ name: ser.name, mark: 100 }]);
    const r = await s.order(t, ser, { isBuy: true, lots: 12, price: 101 });
    assert.equal(r.fills.length, 2);
    assert.deepEqual(r.fills.map((f: any) => f.legs.length), [10, 2]);
    await s.settled(30_000);
    assert.equal(await s.position(t, ser.id), 12n);
    assert.equal((await s.orderStatus(t, r.nonce)).order_status, "filled");
  });
});

describe("R19 fee-bumped replacement", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  before(async () => {
    s = await Stack.start("r19", { env: { MATCHER_DROP_CHECK_MS: "1500" } });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R19 the node refuses the stored tx for its fee: a replacement with the same nonce at a higher fee lands", async () => {
    const m = await s.trader(10_000n);
    const t = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
    await s.anvilRpc("evm_setAutomine", [false]);
    const nonce0 = await s.fillerNonce();
    const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    const fillId = r.fills[0].fill_id;
    await until(async () => Number(((await s.anvilRpc("txpool_status")) as any).pending), (n) => n >= 1);
    const pool = (await s.anvilRpc("txpool_content")) as any;
    const filler = Object.keys(pool.pending).find((a) => a.toLowerCase() === s.actor(1).address.toLowerCase())!;
    const original = (Object.values(pool.pending[filler]) as any[])[0].hash;
    // The tx leaves the pool and the base fee jumps above its fee cap.
    await s.anvilRpc("anvil_dropTransaction", [original]);
    const block = await s.pub.getBlock({ blockTag: "latest" });
    await s.anvilRpc("anvil_setNextBlockBaseFeePerGas", [`0x${((block.baseFeePerGas ?? 1_000_000_000n) * 20n).toString(16)}`]);
    await s.anvilRpc("evm_mine");
    const replaced = await until(async () => Number(((await s.anvilRpc("txpool_status")) as any).pending), (n) => n >= 1, 40_000);
    assert.ok(replaced >= 1, "a replacement entered the pool");
    await s.anvilRpc("evm_mine");
    await s.anvilRpc("evm_setAutomine", [true]);
    assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed", 30_000), "confirmed");
    assert.equal(await s.fillerNonce(), nonce0 + 1, "one nonce used, by the replacement");
    assert.equal(await s.position(t, ser.id), 1n);
  });
});

describe("R30 the filler has no gas money", () => {
  test("R30 the matched fill waits, /health says it is stuck, nothing loops, a restart keeps it, and it lands once funded", async () => {
    const env = { MATCHER_FUNDS_RETRY_MS: "1000" };
    const s = await Stack.start("r30", { env });
    try {
      const ser = await s.list(later(3 * 3600), 60_000, true);
      const m = await s.trader(10_000n);
      const t = await s.trader(10_000n);
      await s.feed([{ name: ser.name, mark: 100 }]);
      const filler = s.actor(1).address;
      await s.anvilRpc("anvil_setBalance", [filler, "0x0"]);
      // GTC on both sides: a reverted fill would cross again. Main keys: a session
      // order is not sent without a valid mark, and a restart starts without one here.
      await s.order(m, ser, { isBuy: false, lots: 1, price: 100, main: true });
      const r = await s.order(t, ser, { isBuy: true, lots: 1, price: 100, main: true });
      const fillId = r.fills[0].fill_id;
      const health = async () => (await (await fetch(`${s.matcherUrl}/health`)).json()) as any;
      await until(health, (h) => fillId in h.stuck);
      await sleep(4_000);
      const h = await health();
      assert.match(h.stuck[fillId] ?? "", /insufficient funds/i);
      assert.equal(h.fills, 1, "matched once, not once a second");
      assert.ok(h.oldest_fill_age_s >= 4);
      const kinds = (await s.rpc("dev/log", { limit: 10_000 })).map((x: any) => x.kind);
      assert.deepEqual([kinds.filter((k: string) => k === "fill_matched").length, kinds.filter((k: string) => k === "fill_reverted").length], [1, 0]);

      await s.kill9AndRestart(env);
      assert.equal(await fillStatus(s, t, fillId), "matched");
      await s.feed([{ name: ser.name, mark: 100 }]);
      await s.anvilRpc("anvil_setBalance", [filler, "0x56BC75E2D63100000"]);
      assert.equal(await until(() => fillStatus(s, t, fillId), (x) => x === "confirmed"), "confirmed");
      assert.equal(await s.position(t, ser.id), 1n);
      assert.deepEqual((await health()).stuck, {});
    } finally {
      await s.stop();
    }
  });
});
