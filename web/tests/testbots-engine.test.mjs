// node --test web/tests
//
// The test bots' main flow (scripts/testbots/lib/engine.mjs), tick by tick,
// against a stand-in chain and site (helpers/fake-world.mjs) that take the
// bots' real signed transactions. Each case is a failure seen in review: a
// broadcast without an answer, a write mined and settled while the bot was
// down, a side switch for room, a lock lost to another process. The keys are
// Anvil's published dev keys.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { decodeFunctionData, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { createCapacity } from "../scripts/testbots/lib/capacity.mjs";
import { coreAbi } from "../scripts/testbots/lib/chain.mjs";
import { createEngine } from "../scripts/testbots/lib/engine.mjs";
import { openJournal } from "../scripts/testbots/lib/journal.mjs";
import { openPending } from "../scripts/testbots/lib/pending.mjs";
import { createFakeSite, createWorld } from "./helpers/fake-world.mjs";

// Wallet i takes profile i (lib/strategy.mjs): 0 put-sprint, 1 call-sprint, 2 switch-sprint.
const KEYS = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "testbots-engine-"));

/** One run of the bot on `dir`'s state: a restart is another start on the same dir. */
function start(world, site, dir, { index = 0, reserveUsdc = 0, reserveBtc = 0, maxOpen = 30, owns = () => true, dryRun = false } = {}) {
  const wallets = [{ index, account: privateKeyToAccount(KEYS[index]) }];
  const journal = openJournal(dir);
  const pending = openPending(dir);
  const capacity = createCapacity({ reserveUsdc, reserveBtc, maxOpen });
  const engine = createEngine({
    cfg: { align: 60, reserveUsdc, reserveBtc, maxOpen, dryRun, site: "fake", rpc: "fake", receiptWaitMs: 20, staggerMs: 0 },
    wallets,
    pub: world.pub,
    walletFor: world.walletFor,
    site,
    journal,
    pending,
    capacity,
    lock: { owns },
    consts: { minTenor: 1200n, minNotionalUsdc: 10 },
    clock: { now: () => world.time * 1000 },
    out: () => {},
  });
  return { engine, journal, pending, me: wallets[0].account.address };
}
const openedBy = (journal, me) => [...journal.positions.values()].filter((p) => p.wallet === me && p.openTx);
const timeout = () => Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" });

test("a broadcast without an answer keeps its pending record: the wallet waits for it, then records and counts it", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  const { engine, journal, pending, me } = start(world, site, tmp(), { index: 1 });
  world.fund(me, { btc: 100_000_000n });
  world.autoMine = false;
  // The node takes the transaction, but the answer never comes back.
  world.broadcast = () => ({ accept: true, error: timeout() });
  await engine.tick();
  const p = pending.get(me);
  assert.equal(p?.step, "writeOption", "the record stays: the transaction may well be out there");
  assert.equal(world.mempoolFrom(me).length, 1);

  world.broadcast = () => "accept";
  for (let i = 0; i < 3; i++) {
    world.time += 30;
    await engine.tick();
  }
  assert.equal(world.sent.length, 1, "nothing new was sent over it");

  world.mine();
  await engine.tick();
  assert.equal(pending.get(me), null);
  assert.deepEqual(openedBy(journal, me).map((x) => x.openTx), [p.tx]);
  assert.ok(site.counted.some((c) => c.tx === p.tx), "counted for Writ Points with its transaction, as the ticket does");
});

test("a broadcast the node refused leaves nothing in flight, and the wallet tries again", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  const { engine, journal, pending, me } = start(world, site, tmp(), { index: 1 });
  world.fund(me, { btc: 100_000_000n });
  world.broadcast = () => ({ accept: false, error: Object.assign(new Error("insufficient funds for gas * price + value"), { name: "RpcRequestError" }) });
  await engine.tick();
  assert.equal(pending.get(me), null);
  assert.equal(world.mempoolFrom(me).length, 0);
  assert.ok(journal.errors.some((e) => e.step === "writeOption" && /insufficient funds/.test(e.reason)));

  world.broadcast = () => "accept";
  world.time += 120;
  await engine.tick();
  assert.equal(openedBy(journal, me).length, 1);
});

test("a write mined and settled while the bot was down is not left open after the restart", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  const dir = tmp();
  const first = start(world, site, dir, { index: 1 });
  world.fund(first.me, { btc: 100_000_000n });
  world.autoMine = false;
  await first.engine.tick();
  const p = first.pending.get(first.me);
  assert.ok(p, "in flight when the process dies");

  // While it is down: the write is mined, expires and is settled.
  world.mine();
  const [id] = world.byWriter.get(first.me.toLowerCase());
  world.time = Number(world.positions.get(id).expiry) + 120;
  world.settle(id);
  world.autoMine = true;

  const again = start(world, site, dir, { index: 1 });
  await again.engine.tick();
  const rec = again.journal.positions.get(String(id));
  assert.deepEqual([rec.state, rec.openTx], ["settled", p.tx], "journaled as opened, then settled");
  // (A rest of 0 s after the settlement writes the next one in this same tick: only this one must not be open.)
  assert.equal(again.engine.bots[0].open.has(String(id)), false, "not left among the open");

  // And it carries on: after its rest (0 to 20 s for a sprinter) it writes its next one.
  world.time += 60;
  await again.engine.tick();
  assert.equal(world.byWriter.get(first.me.toLowerCase()).length, 2);
  assert.deepEqual([...again.engine.bots[0].open.keys()], [String(world.byWriter.get(first.me.toLowerCase())[1])]);
});

test("a wallet that switches sides for room keeps the side it writes in its pending record", async () => {
  // A covered call (about 18 USDC of the maker's) does not fit over a 990 USDC reserve; a put, its premium only, does.
  const world = createWorld({ makerUsdcFree: 1_000_000_000n, makerBtcFree: 100_000_000n });
  const site = createFakeSite(world);
  const { engine, pending, me } = start(world, site, tmp(), { index: 2, reserveUsdc: 990 });
  world.fund(me, { usdc: 10_000_000_000n, btc: 100_000_000n });
  engine.bots[0].lastSide = "put"; // switch-sprint goes from put to call: a call is tried first
  world.autoMine = false;
  await engine.tick();
  const p = pending.get(me);
  assert.ok(p, "a write is in flight");
  const { args } = decodeFunctionData({ abi: coreAbi, data: parseTransaction(p.raw).data });
  assert.equal(args[0].isPut, true, "it wrote a put");
  assert.equal(BigInt(p.hold.btc), args[0].qty, "the record holds the put's BTC");
  assert.ok(BigInt(p.hold.usdc) < 1_000_000n, "and its premium, not a call's strike in USDC");
});

test("a process that has lost the lock between ticks asks for no quote, sends nothing more and stops", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  let quotes = 0;
  const rfq = site.rfq;
  site.rfq = (...a) => (quotes++, rfq(...a));
  let owned = true;
  const { engine, me } = start(world, site, tmp(), { index: 0, owns: () => owned });
  world.fund(me, { usdc: 10_000_000_000n });
  await engine.tick();
  assert.deepEqual([world.sent.length, quotes], [1, 1], "it wrote while it held the lock");
  owned = false; // another process took it
  world.time += 60; // past the put-sprinter's wait for its second slot
  await engine.tick();
  assert.equal(engine.stopping, true);
  assert.equal(world.sent.length, 1, "nothing more was sent");
  // A quote holds one of the wallet's slots on the server until it expires: none is asked for.
  assert.equal(quotes, 1, "and no quote asked for");
});

test("a lock lost in the middle of a tick stops the send itself", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  let checks = 0;
  // The tick starts as the owner; by the time the wallet sends, the lock is someone else's.
  const { engine, pending, me } = start(world, site, tmp(), { index: 0, owns: () => ++checks <= 1 });
  world.fund(me, { usdc: 10_000_000_000n });
  await engine.tick();
  assert.equal(world.sent.length, 0);
  assert.equal(pending.get(me), null);
  assert.equal(engine.stopping, true);
});

test("a dry run sends nothing: no faucet claim, no approval, no write", async () => {
  const world = createWorld();
  const site = createFakeSite(world);
  const { engine, me } = start(world, site, tmp(), { index: 1, dryRun: true });
  world.fund(me, { approved: false }); // gas only: a live run claims test BTC first
  await engine.tick();
  world.fund(me, { btc: 100_000_000n, approved: false }); // then approves it
  world.time += 700;
  await engine.tick();
  world.fund(me, { btc: 100_000_000n }); // then writes
  world.time += 700;
  await engine.tick();
  assert.equal(world.sent.length, 0);
});
