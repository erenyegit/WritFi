// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// The test bots' own parts that need no chain: the keystore, and how a wallet
// picks its expiry, strike and size. The keys below are Anvil's published dev
// keys, never real ones.
import assert from "node:assert/strict";
import { test } from "node:test";

import { privateKeyToAccount } from "viem/accounts";

import { normalizeKey, seal, unseal, WrongPassphrase } from "../scripts/testbots/lib/keystore.mjs";
import { pickQty, pickShortExpiry, pickStrike, profileFor, PROFILES } from "../scripts/testbots/lib/strategy.mjs";

const DEV_KEYS = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const PASS = "a passphrase long enough";

test("the keystore gives back every key, in order, only with its passphrase", async () => {
  const store = await seal(DEV_KEYS, PASS);
  const text = JSON.stringify(store);
  for (const k of DEV_KEYS) assert.ok(!text.includes(k.slice(2)), "no key in the clear");
  assert.deepEqual(
    store.wallets.map((w) => w.address),
    DEV_KEYS.map((k) => privateKeyToAccount(k).address),
  );
  const back = await unseal(store, PASS);
  assert.deepEqual(
    back.map((w) => w.key),
    DEV_KEYS,
  );
  await assert.rejects(unseal(store, "not the passphrase at all"), WrongPassphrase);
});

test("an entry moved to another address does not open", async () => {
  const store = await seal(DEV_KEYS.slice(0, 2), PASS);
  // The address is the cipher's associated data: swapping it fails the tag.
  [store.wallets[0].address, store.wallets[1].address] = [store.wallets[1].address, store.wallets[0].address];
  await assert.rejects(unseal(store, PASS), WrongPassphrase);
});

test("keys are read with or without 0x, and nothing else passes", () => {
  assert.equal(normalizeKey(DEV_KEYS[0].slice(2).toUpperCase()), DEV_KEYS[0]);
  assert.equal(normalizeKey(` ${DEV_KEYS[0]}\n`), DEV_KEYS[0]);
  assert.equal(normalizeKey("0x1234"), null);
  assert.equal(normalizeKey("0x" + "0".repeat(64)), null);
  assert.equal(normalizeKey("0x" + "g".repeat(64)), null);
});

const NOW = 1_800_000_000; // a whole multiple of 300
const MIN_TENOR = 1200;

test("the sprinters take the earliest expiry the contract and the quote service allow, on the grid", () => {
  const fastest = PROFILES.find((p) => p.tenor === "fastest");
  const t = pickShortExpiry(fastest, { now: NOW + 7, minTenor: MIN_TENOR, align: 300 });
  // minTenor 1200 + the service's 120 + our 60 = 1380 out at least, then up to the 5-minute grid.
  assert.equal(t % 300, 0);
  assert.ok(t >= NOW + 7 + 1380 && t < NOW + 7 + 1380 + 300, `got ${t - NOW}s out`);
  const everyMinute = pickShortExpiry(fastest, { now: NOW + 7, minTenor: MIN_TENOR, align: 60 });
  assert.equal(everyMinute, Math.ceil((NOW + 7 + 1380) / 60) * 60);
});

test("the others spread their expiries within the hour, never past it", () => {
  const varied = PROFILES.find((p) => p.tenor === "varied");
  for (let i = 0; i < 200; i++) {
    const t = pickShortExpiry(varied, { now: NOW, minTenor: MIN_TENOR, align: 300 });
    assert.equal(t % 300, 0);
    assert.ok(t >= NOW + 1380 && t <= NOW + 3600 - 60, `got ${t - NOW}s out`);
  }
});

test("short strikes are out of the money and inside the 2% band, in tens of dollars", () => {
  const spot = 61_234.5;
  for (let i = 0; i < 500; i++) {
    const put = pickStrike("put", spot, { short: true });
    const call = pickStrike("call", spot, { short: true });
    assert.ok(put < spot && put >= spot * 0.98 && put % 10 === 0, `put ${put}`);
    assert.ok(call > spot && call <= spot * 1.02 && call % 10 === 0, `call ${call}`);
  }
});

test("sizes are whole lots within the beta's cap and above the contract's minimum notional", () => {
  // At $60,000, 0.0001 BTC is $6 of notional, under the contract's 10 USDC.
  for (let i = 0; i < 200; i++) {
    const q = pickQty(60_000, { maxQtyBtc: 0.0003, minNotionalUsdc: 10 });
    assert.ok(q === 0.0002 || q === 0.0003, `got ${q}`);
  }
  assert.equal(pickQty(30_000, { maxQtyBtc: 0.0003, minNotionalUsdc: 10 }), null, "no size fits: the wallet waits");
});

test("profiles follow the keystore order, so a restart keeps each wallet's behaviour", () => {
  assert.equal(profileFor(0).name, profileFor(PROFILES.length).name);
  assert.ok(PROFILES.some((p) => p.slots === 2), "some wallets hold two at once");
  assert.ok(PROFILES.some((p) => p.side === "alternate" || p.side === "random"), "some switch sides");
  assert.ok(PROFILES.some((p) => p.side === "put") && PROFILES.some((p) => p.side === "call"));
});
