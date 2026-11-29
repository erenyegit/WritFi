import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { clearingAbi } from "../shared/abi.ts";
import { Stack, later, sleep } from "./harness.ts";

let s: Stack;
let ser: Awaited<ReturnType<Stack["list"]>>;

before(async () => {
  s = await Stack.start("reserve");
  ser = await s.list(later(3 * 3600), 60_000, true); // call K = 60,000: collateral 1,200 per lot
});
after(async () => s?.stop());

const usd = (b: any) => ({ reserve: Number(b.reserve), locked: Number(b.locked), free: Number(b.free), balance: Number(b.balance) });

test("S11 C1 reserve, lock and free at every step", async () => {
  const A = await s.trader(7_200n);
  const B = await s.trader(40n);
  const C = await s.trader(30n);
  const D = await s.trader(1_200n);
  const fresh = () => s.feed([{ name: ser.name, mark: 1_200 }]);
  await fresh();

  const aSell = await s.order(A, ser, { isBuy: false, lots: 6, price: 1_000 });
  assert.deepEqual(usd(await s.balance(A)), { reserve: 7_200, locked: 0, free: 0, balance: 7_200 });

  await s.order(B, ser, { isBuy: true, lots: 4, price: 1_000, tif: "ioc" });
  await s.settled();
  assert.deepEqual(usd(await s.balance(A)), { reserve: 2_400, locked: 4_800, free: 40, balance: 7_240 });
  assert.equal(usd(await s.balance(B)).reserve, 0);

  await s.rpc("private/cancel", { nonce: aSell.nonce.toString() }, A.token);
  assert.deepEqual(usd(await s.balance(A)), { reserve: 0, locked: 4_800, free: 2_440, balance: 7_240 });

  await fresh();
  await s.order(B, ser, { isBuy: false, lots: 2, price: 1_500 }); // closes B's long: no collateral
  assert.equal(usd(await s.balance(B)).reserve, 0);
  await s.order(C, ser, { isBuy: true, lots: 2, price: 1_500, tif: "ioc" });
  await s.settled();

  await fresh();
  await s.order(D, ser, { isBuy: false, lots: 1, price: 1_200 });
  assert.deepEqual(usd(await s.balance(D)), { reserve: 1_200, locked: 0, free: 0, balance: 1_200 });
  await s.order(A, ser, { isBuy: true, lots: 1, price: 1_200, tif: "ioc", reduceOnly: true });
  await s.settled();
  assert.deepEqual(usd(await s.balance(A)), { reserve: 0, locked: 3_600, free: 3_628, balance: 7_228 });

  await fresh();
  await s.order(C, ser, { isBuy: false, lots: 1, price: 1_100 });
  await s.order(A, ser, { isBuy: true, lots: 1, price: 1_100, tif: "ioc", reduceOnly: true });
  await s.settled();
  assert.deepEqual(usd(await s.balance(A)), { reserve: 0, locked: 2_400, free: 4_817, balance: 7_217 });
  assert.equal(usd(await s.balance(B)).balance, 30);
  assert.equal(usd(await s.balance(C)).balance, 11);
  assert.deepEqual(usd(await s.balance(D)), { reserve: 0, locked: 1_200, free: 12, balance: 1_212 });
});

test("S11 a short with zero free cash closes with reduce-only IOC; two orders cannot share one lot", async () => {
  const E = await s.trader(1_200n);
  const X = await s.trader(100n);
  const Y = await s.trader(5_000n);
  await s.feed([{ name: ser.name, mark: 1_200 }]);
  await s.order(E, ser, { isBuy: false, lots: 1, price: 1_000 });
  await s.order(X, ser, { isBuy: true, lots: 1, price: 1_000, tif: "ioc" });
  await s.settled();
  await s.mined(await s.write(E, s.clearing, clearingAbi, "withdraw", [10_000_000n]));
  for (let i = 0; i < 40 && usd(await s.balance(E)).free !== 0; i++) await sleep(150);
  assert.equal(usd(await s.balance(E)).free, 0);

  await s.feed([{ name: ser.name, mark: 1_200 }]);
  await s.order(Y, ser, { isBuy: false, lots: 2, price: 1_500 });
  await s.rpc("dev/hold_submitter", { hold: true });
  const first = await s.order(E, ser, { isBuy: true, lots: 1, price: 1_500, tif: "ioc", reduceOnly: true });
  assert.equal(first.fills.length, 1, "accepted with no extra cash: the released lot covers the premium");
  const second = await s.order(E, ser, { isBuy: true, lots: 1, price: 1_500, tif: "ioc", reduceOnly: true });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "nothing_to_close");
  await s.rpc("dev/hold_submitter", { hold: false });
  await s.settled();
  const e = await s.chainBalance(E);
  assert.equal(e.balance, 1_185_000_000n);
  assert.equal(e.locked, 0n);
});
