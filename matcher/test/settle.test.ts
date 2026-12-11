/**
 * Step 6: keeper settlement (S18), cut-off (S9), listing floor (S17) and the
 * maker pulling quotes on a stale mark (S10).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { tokenAbi } from "../shared/abi.ts";
import { USDC } from "../shared/orders.ts";
import { MATCHER_ROOT } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { Stack, sleep } from "./harness.ts";

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - t0 > ms) return v;
    await sleep(200);
  }
}

const chainNow = async (s: Stack) => Number((await s.pub.getBlock({ blockTag: "latest" })).timestamp);
const inst = async (s: Stack, name: string) => ((await s.rpc("public/get_all_instruments")) as any[]).find((x) => x.instrument_name === name);

describe("S18 keeper settlement and pending balances", () => {
  let s: Stack;
  before(async () => {
    s = await Stack.start("s18", { env: { PROOF_SOURCE: "mock" } });
  });
  after(async () => s?.stop());

  test("S18 finalized but unprocessed: pending_credit / pending_release show, then the keeper processes them into free", async () => {
    const T = (await chainNow(s)) + 3600;
    const ser = await s.list(T, 60_000, true);
    const w = await s.trader(2_000n);
    const l = await s.trader(100n);
    await s.feed([{ name: ser.name, mark: 100 }], 61_000);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(l, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    await s.rpc("dev/hold_keeper", { settle: true });
    // Jump the chain past T; the keeper records the first tick at T (index 61,000: payoff 10 per lot).
    await s.anvilRpc("evm_increaseTime", [3605]);
    await s.anvilRpc("evm_mine");
    await s.feed([], 61_000);
    const fin = await until(() => inst(s, ser.name), (x) => x?.state === "finalized", 30_000);
    assert.equal(fin?.state, "finalized");
    const bl = await until(() => s.balance(l), (b: any) => b.pending_credit !== "0.000000");
    assert.equal(bl.pending_credit, "10.000000");
    const bw = await s.balance(w);
    assert.equal(bw.pending_release, "1190.000000");
    assert.equal(bw.locked, "1200.000000");
    const freeW = Number(bw.free);
    await s.rpc("dev/hold_keeper", { settle: false });
    const after1 = await until(() => s.balance(l), (b: any) => b.pending_credit === "0.000000");
    assert.equal(after1.pending_credit, "0.000000");
    assert.equal(Number(after1.balance), 99 + 10);
    const aw = await until(() => s.balance(w), (b: any) => b.locked === "0.000000");
    assert.equal(aw.pending_release, "0.000000");
    assert.equal(Number(aw.free), freeW + 1_190);
    const proofs = await s.rpc("dev/proofs");
    assert.equal(proofs.length, 1);
    assert.equal(proofs[0].kind, "normal");
    assert.equal(Number(proofs[0].anchor), T);
    assert.ok(proofs[0].update_hash.startsWith("0x"));
  });
});

describe("keeper fallback and cancel paths", () => {
  let s: Stack;
  before(async () => {
    s = await Stack.start("keeper-paths", { env: { PROOF_SOURCE: "mock" } });
  });
  after(async () => s?.stop());

  test("no normal price: the fallback at F is recorded, not final; at D the series finalizes with it", async () => {
    const T = (await chainNow(s)) + 3600;
    const ser = await s.list(T, 60_000, true);
    const w = await s.trader(2_000n);
    const l = await s.trader(100n);
    await s.feed([{ name: ser.name, mark: 100 }], 62_000);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(l, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    await s.rpc("dev/hold_keeper", { fail_kinds: ["normal"] });
    await s.anvilRpc("evm_increaseTime", [3600 + 300 + 5]);
    await s.anvilRpc("evm_mine");
    const rec = await until(() => inst(s, ser.name), (x) => x?.fallback_recorded === true);
    assert.equal(rec.state, "open", "a recorded fallback does not finalize");
    await s.anvilRpc("evm_increaseTime", [7 * 86_400]);
    await s.anvilRpc("evm_mine");
    const fin = await until(() => inst(s, ser.name), (x) => x?.state === "finalized");
    assert.equal(fin.state, "finalized");
    assert.equal(fin.settlement_price, 62_000);
    const bl = await until(() => s.balance(l), (b: any) => Number(b.balance) > 99);
    assert.equal(Number(bl.balance), 99 + 20);
    const proofs = (await s.rpc("dev/proofs")) as any[];
    assert.deepEqual(proofs.map((p) => p.kind), ["fallback"]);
    assert.equal(Number(proofs[0].anchor), T + 300);
  });

  test("no proof at all: at D the series is cancelled; collateral released, long gets nothing, premiums stay", async () => {
    const T = (await chainNow(s)) + 3600;
    const ser = await s.list(T, 60_000, true);
    const w = await s.trader(2_000n);
    const l = await s.trader(100n);
    await s.feed([{ name: ser.name, mark: 100 }], 62_000);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(l, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    await s.rpc("dev/hold_keeper", { fail_kinds: ["normal", "fallback"] });
    await s.anvilRpc("evm_increaseTime", [3600 + 7 * 86_400 + 5]);
    await s.anvilRpc("evm_mine");
    const c = await until(() => inst(s, ser.name), (x) => x?.state === "cancelled");
    assert.equal(c.state, "cancelled");
    const bw = await until(() => s.balance(w), (b: any) => b.locked === "0.000000");
    assert.equal(bw.locked, "0.000000");
    assert.equal(Number(bw.balance), 2_001);
    assert.equal(Number((await s.balance(l)).balance), 99);
  });
});

describe("S9, S17, S10 on a live clock", () => {
  let s: Stack;
  before(async () => {
    s = await Stack.start("s9");
  });
  after(async () => s?.stop());

  test("S17 the listing floor: a call below half the index is never offered", async () => {
    await s.feed([], 60_000);
    const T = (await chainNow(s)) + 3 * 3600;
    const low = await s.list(T, 29_000, true).catch(() => null);
    const ok = await s.list(T, 30_000, true);
    const all = (await s.rpc("public/get_all_instruments")) as any[];
    assert.ok(all.some((x) => x.instrument_name === ok.name));
    assert.ok(!all.some((x) => x.strike === 29_000 && x.option_type === "call"));
    void low;
  });

  test("S10 the team maker pulls every quote when the mark goes stale", async () => {
    const T = (await chainNow(s)) + 3 * 3600;
    const ser = await s.list(T, 61_000, true);
    const maker = s.actor(2);
    await s.anvilRpc("anvil_setBalance", [maker.address, "0x56BC75E2D63100000"]);
    await s.mined(await s.write(s.owner, s.token, tokenAbi, "transfer", [maker.address, 600_000n * USDC]));
    await s.feed([{ name: ser.name, mark: 100 }]);
    const child = spawn("node", ["src/maker.ts"], {
      cwd: resolve(MATCHER_ROOT, "../maker"),
      env: { ...process.env, DEPLOYMENT_FILE: resolve(s.dir, "deployment.json"), MATCHER_URL: s.matcherUrl, RPC_URL: s.rpcUrl },
      stdio: "ignore",
    });
    try {
      const keepFresh = setInterval(() => void s.feed([{ name: ser.name, mark: 100 }]), 2_000);
      const quoted = await until(() => s.book(ser.name), (b: any) => b.bids.length > 0 && b.asks.length > 0, 40_000);
      clearInterval(keepFresh);
      assert.ok(quoted.bids.length > 0 && quoted.asks.length > 0, "maker quoted both sides");
      await s.feed([{ name: ser.name, mark: 100 }], 60_000, { indexAge: 30 });
      const empty = await until(() => s.book(ser.name), (b: any) => b.bids.length === 0 && b.asks.length === 0, 20_000);
      assert.deepEqual([empty.bids, empty.asks], [[], []]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("S9 matching stops at C - 5 s and open orders expire at C", async () => {
    // Wall clock, not the last block's time: matching and expiry run on the wall clock.
    const T = Math.floor(Date.now() / 1000) + 76;
    const ser = await s.list(T, 60_000, true);
    const m = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const resting = await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
    assert.equal(resting.status, "open");
    const stop = T - 60 - 5;
    while (Date.now() / 1000 < stop + 0.5) await sleep(250);
    await s.feed([{ name: ser.name, mark: 100 }]);
    const late = await s.order(m, ser, { isBuy: false, lots: 1, price: 101 });
    assert.equal(late.reason, "trading_closed");
    while (Date.now() / 1000 < T - 60 + 1.5) await sleep(250);
    const o = await until(() => s.orderStatus(m, resting.nonce), (x: any) => x.order_status === "expired", 5_000);
    assert.equal(o.order_status, "expired");
    assert.equal(o.cancel_reason, "cutoff");
  });
});

describe("keeper settles holders whose fills are missing from the log", () => {
  let s: Stack;
  before(async () => {
    s = await Stack.start("lost-log", { env: { PROOF_SOURCE: "mock" } });
  });
  after(async () => s?.stop());

  test("the log and holders table are lost after the trade (as on 2026-12-06): the backfill finds both sides and the keeper settles them", async () => {
    const T = (await chainNow(s)) + 3600;
    const ser = await s.list(T, 60_000, true);
    const w = await s.trader(2_000n);
    const l = await s.trader(100n);
    await s.feed([{ name: ser.name, mark: 100 }], 61_000);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(l, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    assert.equal(await s.position(l, ser.id), 1n);
    const tradeBlock = await s.pub.getBlockNumber();
    await until(() => s.rpc("dev/status"), (st: any) => BigInt(st.indexer_cursor) >= tradeBlock);

    // Stop the matcher and lose its off-chain record of the trade: no orders or fills
    // in the log, no holder rows, while the indexer cursor stays past the trade.
    s.matcher.kill("SIGKILL");
    await new Promise((r) => s.matcher.once("exit", r));
    const db = await Db.open(resolve(s.dir, "db"));
    const cursor = await db.getMeta<string>("indexer_cursor");
    assert.ok(cursor && BigInt(cursor) >= tradeBlock);
    await db.pg.exec("delete from log; delete from submissions; delete from series_holders;");
    await db.setMeta("holders_backfill", { cursor: "0", target: cursor });
    await db.close();

    await s.startMatcher(s.matcherEnv);
    await s.feed([], 61_000);
    await s.anvilRpc("evm_increaseTime", [3605]);
    await s.anvilRpc("evm_mine");
    const fin = await until(() => inst(s, ser.name), (x) => x?.state === "finalized", 30_000);
    assert.equal(fin?.state, "finalized");
    // Payoff 10 per lot at index 61,000: the long gets 10, the short's 1,200 is released less 10.
    const bl = await until(() => s.chainBalance(l), (b) => b.balance === 109_000_000n, 30_000);
    assert.equal(bl.balance, 109_000_000n);
    const bw = await until(() => s.chainBalance(w), (b) => b.locked === 0n, 30_000);
    assert.equal(bw.locked, 0n);
    const st = await s.rpc("dev/status");
    assert.equal(st.holders_backfill, "done");
    assert.equal(st.holders_complete, true);
    const ks = await until(() => s.rpc("dev/status"), (x: any) => Object.keys(x.keeper.settling).length === 0, 15_000);
    assert.deepEqual(ks.keeper.settling, {}, "every finalized series done: nothing left, and the list was complete");
    assert.equal(st.fills, 0, "the log really had no fill for it");
  });
});
