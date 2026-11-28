// node --test web/tests
//
// The test bots' safeguards, each against the failure it is there for: wallets
// acting at once on the maker's shared room, a transaction that times out or
// outlives a restart, a second process on the same wallets, and a journal line
// cut short by a crash. No chain, no network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createCapacity, makerNeed } from "../scripts/testbots/lib/capacity.mjs";
import { openJournal } from "../scripts/testbots/lib/journal.mjs";
import { isLive, STALE_AFTER_MS, takeLock } from "../scripts/testbots/lib/lock.mjs";
import { DEADLINE_MARGIN_S, GIVE_UP_AFTER_MS, judgePending, openPending, REBROADCAST_AFTER_MS } from "../scripts/testbots/lib/pending.mjs";
import { serveStatus } from "../scripts/testbots/lib/status.mjs";

const tmp = (name) => mkdtempSync(path.join(os.tmpdir(), `testbots-${name}-`));
const USDC = (n) => BigInt(Math.round(n * 1e6));
const BTC = (n) => BigInt(Math.round(n * 1e8));
const A = "0x" + "a1".repeat(20);
const B = "0x" + "b2".repeat(20);
const C = "0x" + "c3".repeat(20);
const D = "0x" + "d4".repeat(20);

// ---------------------------------------------------------------- the maker's shared room

test("four wallets at once never take the maker under the reserve", () => {
  const cap = createCapacity({ reserveUsdc: 1500, reserveBtc: 0.2, maxOpen: 30 });
  cap.observe({ block: 100, usdcFree: USDC(1550), btcFree: BTC(1), open: 0 });
  // An 18 USDC covered call each (0.0003 BTC at $60,000), premium counted at the cap's bound.
  const call = makerNeed({ isPut: false, strike: 60_000n * 10n ** 8n, qty: 30_000n }, 0n);
  assert.equal(call.usdc, 18_000_000n + 180_000n);
  const tries = [A, B, C, D].map((w) => cap.take(w, call));
  assert.deepEqual(
    tries.map((t) => t.ok),
    [true, true, false, false],
    "1550 - 2 x 18.18 = 1513.64 still clears 1500; a third would leave 1495.46",
  );
  assert.match(tries[2].why, /under the bots' reserve of 1500/);
});

test("room goes back when a write fails, and is dropped once a read after its block shows it", () => {
  const cap = createCapacity({ reserveUsdc: 1500, reserveBtc: 0.2, maxOpen: 30 });
  cap.observe({ block: 100, usdcFree: USDC(1530), btcFree: BTC(1), open: 0 });
  const need = { usdc: USDC(20), btc: 0n };
  const first = cap.take(A, need);
  assert.equal(cap.take(B, need).ok, false, "1530 - 20 - 20 = 1490");
  cap.release(first.id);
  const again = cap.take(B, need);
  assert.equal(again.ok, true, "the failed write's room is free again");
  cap.mined(again.id, 105);
  // A read from before the write's block still holds it.
  cap.observe({ block: 104, usdcFree: USDC(1530), btcFree: BTC(1), open: 0 });
  assert.equal(cap.take(C, need).ok, false);
  // The read at its block shows it in the maker's balance itself: the hold is dropped, nothing counted twice.
  cap.observe({ block: 105, usdcFree: USDC(1510), btcFree: BTC(1), open: 1 });
  assert.equal(cap.summary().heldPositions, 0);
  assert.equal(cap.take(C, { usdc: USDC(5), btc: 0n }).ok, true);
});

test("a put takes BTC, and the open-position cap counts writes in flight", () => {
  const cap = createCapacity({ reserveUsdc: 100, reserveBtc: 0.2, maxOpen: 3 });
  cap.observe({ block: 1, usdcFree: USDC(5000), btcFree: BTC(0.2009), open: 2 });
  const put = makerNeed({ isPut: true, strike: 59_000n * 10n ** 8n, qty: 30_000n }, 10_000_000_000n);
  assert.deepEqual(put, { usdc: 3_000_000n, btc: 30_000n }, "0.0003 BTC reserved, premium at most 10,000 USDC per BTC");
  assert.equal(cap.take(A, put).ok, true, "0.2009 - 0.0003 = 0.2006 clears 0.2");
  const capped = cap.take(B, { usdc: 1n, btc: 0n });
  assert.equal(capped.ok, false, "2 open + 1 in flight is the cap of 3");
  assert.match(capped.why, /--max-open limit \(3\)/);
});

test("a pending write restored after a restart counts, whatever the limits say", () => {
  const cap = createCapacity({ reserveUsdc: 1500, reserveBtc: 0.2, maxOpen: 1 });
  cap.restore(A, { usdc: USDC(18), btc: 0n });
  cap.observe({ block: 1, usdcFree: USDC(9999), btcFree: BTC(1), open: 0 });
  assert.equal(cap.take(B, { usdc: 1n, btc: 0n }).ok, false, "the restored write fills the cap of 1");
});

// ---------------------------------------------------------------- a transaction in flight

const P = { tx: "0x" + "ab".repeat(32), step: "writeOption", nonce: 7, sentAt: 1_000_000, raw: "0x02", deadline: 2_000 };
const at = (ms, chain = 1_000) => ({ nowMs: P.sentAt + ms, chainNow: chain });

test("a receipt settles a pending transaction either way", () => {
  assert.equal(judgePending(P, { receipt: { status: "success" } }, at(5_000)), "mined");
  assert.equal(judgePending(P, { receipt: { status: "reverted" } }, at(5_000)), "reverted");
});

test("without a receipt, a transaction that can still land is waited for, never sent over", () => {
  // In the mempool.
  assert.equal(judgePending(P, { latestNonce: 7, tx: { blockNumber: null } }, at(10 * 60_000)), "wait");
  // Mined, but this node has not served the receipt yet.
  assert.equal(judgePending(P, { latestNonce: 8, tx: { blockNumber: 99n } }, at(5_000)), "wait");
  // Just sent; the node may not have it yet.
  assert.equal(judgePending(P, { latestNonce: 7, tx: null }, at(REBROADCAST_AFTER_MS - 1)), "wait");
});

test("a transaction the node lost is sent again while it can land, then given up", () => {
  assert.equal(judgePending(P, { latestNonce: 7, tx: null }, at(REBROADCAST_AFTER_MS)), "rebroadcast");
  assert.equal(judgePending({ ...P, rebroadcastAt: P.sentAt + 90_000 }, { latestNonce: 7, tx: null }, at(100_000)), "wait");
  // A write whose quote's deadline has passed can never be mined: given up, its nonce used again.
  assert.equal(judgePending(P, { latestNonce: 7, tx: null }, at(REBROADCAST_AFTER_MS, P.deadline + DEADLINE_MARGIN_S + 1)), "dropped");
  // Anything else, after long enough.
  assert.equal(judgePending({ ...P, deadline: null, step: "approve usdc" }, { latestNonce: 7, tx: null }, at(GIVE_UP_AFTER_MS + 1)), "dropped");
});

test("a nonce used by a transaction nobody here sent means another sender", () => {
  assert.equal(judgePending(P, { latestNonce: 8, tx: null }, at(5_000)), "replaced");
});

test("the pending record survives a restart, and an unreadable one stops the bot instead of guessing", () => {
  const dir = tmp("pending");
  openPending(dir).set(A, P);
  assert.deepEqual(openPending(dir).get(A), P, "read back after a restart");
  const again = openPending(dir);
  again.clear(A);
  assert.equal(openPending(dir).get(A), null);
  writeFileSync(path.join(dir, "pending.json"), '{"0xa1": {"tx": "0xab", ');
  assert.throws(() => openPending(dir), /cannot be read/);
});

// ---------------------------------------------------------------- one process per state directory

test("a second process on the same wallets is refused; a lock left by a stopped one is taken over", async () => {
  const dir = tmp("lock");
  const first = await takeLock(dir);
  // The second process: another id on this machine.
  await assert.rejects(takeLock(dir, { pid: process.pid + 1 }), /Another bot process runs the wallets/);
  first.release();
  assert.equal(existsSync(first.file), false);

  // A crashed process on this machine: its pid is gone.
  const gone = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["-e", "0"]);
    p.on("exit", () => resolve(p.pid));
  });
  writeFileSync(path.join(dir, "bot.lock"), JSON.stringify({ pid: gone, host: os.hostname(), startedAt: "x", beat: Date.now() }));
  const second = await takeLock(dir);
  assert.equal(JSON.parse(readFileSync(second.file, "utf8")).pid, process.pid);
  second.release();
});

test("another machine's lock holds while its heartbeat is fresh, and not once it stops", async () => {
  const dir = tmp("lock-remote");
  const remote = (beat) => JSON.stringify({ pid: 1, host: "another-container", startedAt: "x", beat });
  writeFileSync(path.join(dir, "bot.lock"), remote(Date.now()));
  await assert.rejects(takeLock(dir, { waitMs: 200 }), /pid 1 on another-container/);
  writeFileSync(path.join(dir, "bot.lock"), remote(Date.now() - STALE_AFTER_MS - 1));
  const mine = await takeLock(dir, { waitMs: 200 });
  mine.release();
  assert.equal(isLive({ pid: 1, host: "x", beat: Date.now() }, { now: Date.now(), host: "y" }), true);
  assert.equal(isLive(null, { now: Date.now(), host: "y" }), false);
});

test("a live process on this machine keeps its lock however late its heartbeat", async () => {
  const dir = tmp("lock-slow");
  // Alive, but its heartbeat long overdue: a process slowed down by a loaded machine, not a stopped one.
  const slow = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  try {
    await new Promise((r) => slow.once("spawn", r));
    const lock = { pid: slow.pid, host: os.hostname(), startedAt: "x", beat: Date.now() - 10 * STALE_AFTER_MS };
    writeFileSync(path.join(dir, "bot.lock"), JSON.stringify(lock));
    assert.equal(isLive(lock, { now: Date.now(), host: os.hostname() }), true);
    const t0 = Date.now();
    await assert.rejects(takeLock(dir, { waitMs: 5_000 }), new RegExp(`pid ${slow.pid} on `));
    assert.ok(Date.now() - t0 < 1_000, "refused at once, without waiting its heartbeat out");
    assert.equal(JSON.parse(readFileSync(path.join(dir, "bot.lock"), "utf8")).pid, slow.pid, "its lock is untouched");
  } finally {
    slow.kill();
  }
});

test("a lock with this process's own id goes by its heartbeat: a container restarted as pid 1 waits it out, then takes it", async () => {
  const dir = tmp("lock-pid1");
  const file = path.join(dir, "bot.lock");
  // pid 1 exists on any machine (init, launchd), so whether it is alive tells nothing here.
  const lock = (beat) => JSON.stringify({ pid: 1, host: os.hostname(), startedAt: "the run before", token: "old", beat });
  // A fresh heartbeat may be another container with this hostname, still running: never taken at once.
  writeFileSync(file, lock(Date.now()));
  await assert.rejects(takeLock(dir, { pid: 1, waitMs: 300 }), /pid 1 on /);
  // Silent for nearly 90 s, as after a crash: the restart waits out the rest, then takes it.
  writeFileSync(file, lock(Date.now() - STALE_AFTER_MS + 600));
  const t0 = Date.now();
  const again = await takeLock(dir, { pid: 1, waitMs: 5_000 });
  assert.ok(Date.now() - t0 >= 500, "it waited for the heartbeat to stop");
  assert.notEqual(JSON.parse(readFileSync(file, "utf8")).startedAt, "the run before");
  again.release();
  assert.equal(existsSync(file), false);
});

test("an owner knows its lock by its own token: taken over by a newer process with the same id and machine, it stops", async () => {
  const dir = tmp("lock-token");
  const older = await takeLock(dir, { pid: 1, host: "box" });
  // Frozen for more than 90 s, then taken over by a newer container with the same hostname, also pid 1.
  writeFileSync(older.file, JSON.stringify({ ...JSON.parse(readFileSync(older.file, "utf8")), beat: Date.now() - STALE_AFTER_MS - 1 }));
  const newer = await takeLock(dir, { pid: 1, host: "box", waitMs: 200 });
  assert.equal(older.owns(), false, "the older learns it has lost the lock");
  assert.equal(older.beat(), false);
  older.release();
  assert.equal(newer.owns(), true, "and leaves the newer's lock alone");
  newer.release();
});

test("an owner whose lock was taken over renews nothing and releases nothing", async () => {
  const dir = tmp("lock-lost");
  const mine = await takeLock(dir);
  assert.equal(mine.owns(), true);
  assert.equal(mine.beat(), true);
  // Taken over, say from another container after this one's heartbeat stopped.
  const theirs = JSON.stringify({ pid: 4242, host: "another-container", startedAt: "y", beat: Date.now() });
  writeFileSync(mine.file, theirs);
  assert.equal(mine.owns(), false);
  assert.equal(mine.beat(), false, "it learns it at its next heartbeat, and the bot stops");
  mine.release();
  assert.equal(readFileSync(mine.file, "utf8"), theirs, "the other's lock stays as it was");
});

// ---------------------------------------------------------------- the journal after a crash

test("a journal line cut short by a crash loses nothing written after it", () => {
  const dir = tmp("journal");
  const file = path.join(dir, "journal.jsonl");
  const good = JSON.stringify({ t: "2026-11-28T00:00:00.000Z", type: "opened", wallet: A, id: "1", isPut: true });
  // The crash cut the second line mid-record, with no newline after it.
  writeFileSync(file, `${good}\n{"t":"2026-11-28T00:01:00.000Z","type":"opened","wallet":"${A}","id":"2","isP`);
  const j = openJournal(dir);
  assert.equal(j.skipped, 1);
  j.append({ type: "opened", wallet: A, id: "3", isPut: false, openTx: "0x" + "cd".repeat(32) });
  j.append({ type: "settled", wallet: A, id: "3", assigned: false, outcome: "expired" });

  const back = openJournal(dir);
  assert.equal(back.skipped, 1, "only the cut line is lost");
  assert.deepEqual([...back.positions.keys()].sort(), ["1", "3"]);
  assert.equal(back.positions.get("3").state, "settled");
  assert.equal(back.positions.get("3").openTx, "0x" + "cd".repeat(32));
});

// ---------------------------------------------------------------- the status page

test("the status page answers a malformed request with 400, and the bot goes on", async () => {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  const server = serveStatus({ host: "127.0.0.1", port, token: "t0k", snapshot: () => ({ ok: true }) });
  await once(server, "listening");
  // A raw request line, as anyone who can reach the port may send it: new URL() throws on this path.
  const raw = (target) =>
    new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => s.end(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let out = "";
      s.on("data", (d) => (out += d)).on("end", () => resolve(out)).on("error", reject);
    });
  try {
    assert.match(await raw("//x:99999/"), /^HTTP\/1\.1 400/);
    assert.match(await raw("/status.json"), /^HTTP\/1\.1 401/);
    assert.match(await raw("/status.json?token=t0k"), /^HTTP\/1\.1 200/);
  } finally {
    server.close();
  }
});
