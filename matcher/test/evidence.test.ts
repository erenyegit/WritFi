/**
 * The P1–P7 evidence script (scripts/evidence.ts) on a local stack. One
 * settled scenario (snapshot, a trade, keeper settlement with the mock
 * oracle) is reported in several ways: it must say VERIFIED only when every
 * expected value matches exactly in token units and every requested Hermes
 * check succeeds, and NOT VERIFIED (exit 1) for a one-unit difference, an
 * amount with more than 6 decimals, an unknown account, no expectations, a
 * snapshot for other settings, or a Hermes check that fails or disagrees.
 * A separate test proves the snapshot reads all state at one block.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { USDC } from "../shared/orders.ts";
import { MATCHER_ROOT } from "../src/config.ts";
import { privateKeyToAccount } from "viem/accounts";

import { KEYS, Stack, sleep, type Actor } from "./harness.ts";

function run(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const p = spawn("node", ["scripts/evidence.ts", ...args], { cwd: MATCHER_ROOT, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code: code ?? -1, out }));
  });
}

describe("R27 evidence report on a settled scenario", () => {
  let s: Stack;
  let w: Actor;
  let l: Actor;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  let env: Record<string, string>;
  let snap = "";
  let hermes: Server;
  let hermesUrl = "";
  let hermesMode: "match" | "differ" | "refuse" = "match";
  const hermesAsked: string[] = [];
  /** Exact expectations for both accounts after the scenario, with overrides. */
  const full = (over: Record<string, unknown> = {}) => ({
    writer: { free: "1991", positions: { [ser.id]: -1 } },
    buyer: { free: "109.000000", positions: { [ser.id]: 1 } },
    ...over,
  });
  const write = (name: string, body: unknown) => {
    const f = resolve(s.dir, name);
    writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
    return f;
  };

  before(async () => {
    s = await Stack.start("evidence", { env: { PROOF_SOURCE: "mock" } });
    const chainNow = Number((await s.pub.getBlock({ blockTag: "latest" })).timestamp);
    ser = await s.list(chainNow + 3600, 60_000, true);
    w = await s.trader(2_000n);
    l = await s.trader(100n);
    env = { RPC_URL: s.rpcUrl, CLEARING_ADDRESS: s.clearing, TOKEN_ADDRESS: s.token, ACCOUNTS: `writer=${w.address},buyer=${l.address}`, EXPLORER: "https://explorer.example" };
    snap = resolve(s.dir, "before.json");
    const r = await run(["snapshot", snap], env);
    assert.equal(r.code, 0, r.out);

    await s.feed([{ name: ser.name, mark: 100 }], 61_000);
    await s.order(w, ser, { isBuy: false, lots: 1, price: 100 });
    await s.order(l, ser, { isBuy: true, lots: 1, price: 100, tif: "ioc" });
    await s.settled();
    await s.anvilRpc("evm_increaseTime", [3605]);
    await s.anvilRpc("evm_mine");
    await s.feed([], 61_000);
    // Index 61,000 against strike 60,000: the long gets 10 per lot; the writer pays it.
    for (let i = 0; i < 150; i++) {
      if ((await s.balance(w)).locked === "0.000000") break;
      await sleep(200);
    }

    // A Hermes stand-in for the settlement anchor T: same price, another price, or refused.
    hermes = createServer((req, res) => {
      hermesAsked.push(String(req.url));
      if (req.headers.authorization !== "Bearer evidence-test-key-000000") {
        res.writeHead(401).end();
        return;
      }
      if (hermesMode === "refuse") {
        res.writeHead(403).end();
        return;
      }
      const price = hermesMode === "match" ? "6100000000000" : "6100000000001";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ binary: { data: ["00"] }, parsed: [{ price: { price, expo: -8, publish_time: ser.expiry } }] }));
    });
    await new Promise<void>((r2) => hermes.listen(0, "127.0.0.1", () => r2()));
    hermesUrl = `http://127.0.0.1:${(hermes.address() as any).port}`;
  });
  after(async () => {
    hermes?.close();
    await s?.stop();
  });

  test("R27a exact expectations: VERIFIED, every step listed with exact token amounts", async () => {
    const expect = write("expected.json", full());
    const r = await run(["report", snap, "--expect", expect, "--md", resolve(s.dir, "report.md")], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\| writer \| free \| 1991\.000000 \| 1991\.000000 \| match \|/);
    assert.match(r.out, /\| buyer \| free \| 109\.000000 \| 109\.000000 \| match \|/);
    assert.match(r.out, new RegExp(`\\| writer \\| position ${ser.name} \\| -1 \\| -1 \\| match \\|`));
    assert.match(r.out, new RegExp(`\\| buyer \\| position ${ser.name} \\| 1 \\| 1 \\| match \\|`));
    assert.match(r.out, new RegExp(`\\| ${ser.name} \\| buyer \\| writer \\| buy \\| 1 \\| 100 \\| 1\\.000000 \\| \\[0x[0-9a-f]{8}…\\]\\(https://explorer\\.example/tx/0x[0-9a-f]{64}\\) \\|`));
    assert.match(r.out, new RegExp(`- ${ser.name} · normal · 61000\\.00000000 · [0-9.]+ min after T.*Hermes check not requested`));
    assert.match(r.out, new RegExp(`- ${ser.name} · buyer settled \\+10\\.000000`));
    assert.match(r.out, new RegExp(`- ${ser.name} · writer settled -10\\.000000`));
    assert.match(r.out, /## Verdict\nVERIFIED: every expected value matched\./);
    assert.match(readFileSync(resolve(s.dir, "report.md"), "utf8"), /VERIFIED/);
  });

  test("R27b a one-unit difference, more than 6 decimals, an unknown account or field: NOT VERIFIED", async () => {
    const oneUnit = await run(["report", snap, "--expect", write("e1.json", full({ buyer: { free: "109.000001", positions: { [ser.id]: 1 } } }))], env);
    assert.equal(oneUnit.code, 1);
    assert.match(oneUnit.out, /\| buyer \| free \| 109\.000001 \| 109\.000000 \| MISMATCH \|/);
    assert.match(oneUnit.out, /NOT VERIFIED:\n- buyer\.free: expected 109\.000001, actual 109\.000000 \(difference -0\.000001\)/);

    const tooFine = await run(["report", snap, "--expect", write("e2.json", full({ buyer: { free: "109.0000001", positions: { [ser.id]: 1 } } }))], env);
    assert.equal(tooFine.code, 1);
    assert.match(tooFine.out, /cannot verify buyer\.free: "109\.0000001" is not a tUSDC amount with at most 6 decimals/);

    const unknown = await run(["report", snap, "--expect", write("e3.json", full({ carol: { free: "5", positions: {} } }))], env);
    assert.equal(unknown.code, 1);
    assert.match(unknown.out, /cannot verify carol: not one of ACCOUNTS \(writer, buyer\)/);

    const field = await run(["report", snap, "--expect", write("e4.json", full({ buyer: { free: "109", positions: { [ser.id]: 1 }, balance: "109" } }))], env);
    assert.equal(field.code, 1);
    assert.match(field.out, /cannot verify buyer: unknown field\(s\) balance/);

    const series = await run(["report", snap, "--expect", write("e5.json", full({ buyer: { free: "109", positions: { [ser.id]: 1, "99": 1 } } }))], env);
    assert.equal(series.code, 1);
    assert.match(series.out, /cannot verify buyer\.positions\.99: no such series/);

    const padded = await run(["report", snap, "--expect", write("e6.json", full({ buyer: { free: "109", positions: { [`0${ser.id}`]: 1 } } }))], env);
    assert.equal(padded.code, 1);
    assert.match(padded.out, new RegExp(`cannot verify buyer\\.positions\\.0${ser.id}: no such series`));
  });

  test("R27e every account and its whole position set must be expected: omissions are NOT VERIFIED", async () => {
    const omitted = await run(["report", snap, "--expect", write("o1.json", { buyer: { free: "109", positions: { [ser.id]: 1 } } })], env);
    assert.equal(omitted.code, 1);
    assert.match(omitted.out, /cannot verify writer: no expectation in /);

    const flatClaim = await run(["report", snap, "--expect", write("o2.json", full({ buyer: { free: "109", positions: {} } }))], env);
    assert.equal(flatClaim.code, 1);
    assert.match(flatClaim.out, new RegExp(`\\| buyer \\| position ${ser.name} \\| 0 \\(not listed\\) \\| 1 \\| MISMATCH \\|`));

    const noPositions = await run(["report", snap, "--expect", write("o3.json", full({ buyer: { free: "109" } }))], env);
    assert.equal(noPositions.code, 1);
    assert.match(noPositions.out, /cannot verify buyer\.positions: missing \(use \{\} for flat\)/);

    const noFree = await run(["report", snap, "--expect", write("o4.json", full({ buyer: { positions: { [ser.id]: 1 } } }))], env);
    assert.equal(noFree.code, 1);
    assert.match(noFree.out, /cannot verify buyer\.free: missing/);

    // A failed run never leaves an earlier VERIFIED markdown report in place.
    const mdFile = resolve(s.dir, "stale.md");
    assert.equal((await run(["report", snap, "--expect", write("o5.json", full()), "--md", mdFile], env)).code, 0);
    assert.match(readFileSync(mdFile, "utf8"), /VERIFIED/);
    const mismatch = await run(["report", snap, "--expect", write("o6.json", full()), "--md", mdFile], { ...env, CLEARING_ADDRESS: s.token });
    assert.equal(mismatch.code, 1);
    assert.match(readFileSync(mdFile, "utf8"), /NOT VERIFIED: the snapshot does not match the current settings/);
  });

  test("R27g settlement transactions: their sender is shown; with KEEPER_ADDRESS it must be the keeper", async () => {
    const keeper = privateKeyToAccount(KEYS[9]).address; // the harness matcher's keeper key
    const expect = write("g1.json", full());
    const ok = await run(["report", snap, "--expect", expect], { ...env, KEEPER_ADDRESS: keeper });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, new RegExp(`- ${ser.name} · normal · .* · sent by the keeper ${keeper} · `));
    assert.match(ok.out, new RegExp(`- ${ser.name} · buyer settled \\+10\\.000000 · .* · sent by the keeper ${keeper} · `));

    const shown = await run(["report", snap, "--expect", expect], env);
    assert.equal(shown.code, 0, shown.out);
    assert.match(shown.out, new RegExp(`· sent by ${keeper} · `), "without KEEPER_ADDRESS the sender is still shown");

    const other = privateKeyToAccount(KEYS[3]).address;
    const wrong = await run(["report", snap, "--expect", expect], { ...env, KEEPER_ADDRESS: other });
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, new RegExp(`NOT the keeper: sent by ${keeper}`));
    assert.match(wrong.out, new RegExp(`normal: sent by ${keeper}, not the keeper ${other}`));
  });

  test("R27f an unreachable RPC or missing settings: the earlier VERIFIED markdown report is replaced before any call", async () => {
    const mdFile = resolve(s.dir, "rpc-down.md");
    const expect = write("f1.json", full());
    assert.equal((await run(["report", snap, "--expect", expect, "--md", mdFile], env)).code, 0);
    assert.match(readFileSync(mdFile, "utf8"), /\nVERIFIED: /);

    // A port nothing listens on: the very first RPC call fails.
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const port = (closed.address() as any).port;
    await new Promise((r) => closed.close(r));
    const down = await run(["report", snap, "--expect", expect, "--md", mdFile], { ...env, RPC_URL: `http://127.0.0.1:${port}` });
    assert.notEqual(down.code, 0);
    assert.equal(readFileSync(mdFile, "utf8"), "# Preview evidence\n\n## Verdict\nNOT VERIFIED: the report did not complete.\n");

    // The same when the settings are not even complete.
    assert.equal((await run(["report", snap, "--expect", expect, "--md", mdFile], env)).code, 0);
    const noToken = await run(["report", snap, "--expect", expect, "--md", mdFile], { ...env, TOKEN_ADDRESS: "" });
    assert.equal(noToken.code, 2);
    assert.match(readFileSync(mdFile, "utf8"), /NOT VERIFIED: the report did not complete/);
  });

  test("R27c no expectations, or a snapshot for other settings: NOT VERIFIED", async () => {
    const none = await run(["report", snap], env);
    assert.equal(none.code, 1);
    assert.match(none.out, /NOT VERIFIED:\n- no --expect file: nothing was compared/);

    const expect = write("ok.json", full());
    const otherClearing = await run(["report", snap, "--expect", expect], { ...env, CLEARING_ADDRESS: s.token });
    assert.equal(otherClearing.code, 1);
    assert.match(otherClearing.out, /NOT VERIFIED: the snapshot does not match the current settings:\n- clearing /);

    const otherAccount = await run(["report", snap, "--expect", expect], { ...env, ACCOUNTS: `writer=${l.address},buyer=${w.address}` });
    assert.equal(otherAccount.code, 1);
    assert.match(otherAccount.out, /- writer is 0x[0-9a-fA-F]{40} in the snapshot, 0x[0-9a-fA-F]{40} here/);

    const missing = await run(["report", snap, "--expect", expect], { ...env, ACCOUNTS: `buyer=${l.address}` });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /- writer is in the snapshot but not in ACCOUNTS/);
  });

  test("R27d a requested Hermes check: equal price VERIFIED; refused or different price NOT VERIFIED", async () => {
    const expect = write("ok2.json", full());
    const herm = { ...env, PYTH_API_KEY: "evidence-test-key-000000", HERMES_URL: hermesUrl };
    hermesMode = "match";
    hermesAsked.length = 0;
    const ok = await run(["report", snap, "--expect", expect], herm);
    assert.equal(ok.code, 0, ok.out);
    assert.deepEqual(hermesAsked.map((u) => u.split("?")[0]), [`/v2/updates/price/${ser.expiry}`], "a normal settlement is checked at T");
    assert.match(ok.out, /equals Hermes' first tick at the anchor/);
    assert.match(ok.out, /VERIFIED: every expected value matched and every settlement price equals Hermes\./);

    hermesMode = "differ";
    const differ = await run(["report", snap, "--expect", expect], herm);
    assert.equal(differ.code, 1);
    assert.match(differ.out, /MISMATCH: Hermes' tick at the anchor is 61000\.00000001/);

    hermesMode = "refuse";
    const refused = await run(["report", snap, "--expect", expect], herm);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /NOT VERIFIED: Hermes check failed \(hermes 403: access refused\)/);
    assert.ok(!refused.out.includes("evidence-test-key-000000"), "the key is never printed");
  });
});

/** A proxy in front of anvil that mines the waiting block right after it answers the first eth_blockNumber. */
async function minerProxy(s: Stack) {
  const state = { armed: true };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const r = await fetch(s.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
    const text = await r.text();
    if (state.armed && JSON.parse(body).method === "eth_blockNumber") {
      state.armed = false;
      await s.anvilRpc("evm_mine");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, state, url: `http://127.0.0.1:${(server.address() as any).port}` };
}

test("R28 snapshot and report read every value at the block they record, even if a block lands in between", async () => {
  const s = await Stack.start("evidence-pin");
  const proxies: Server[] = [];
  try {
    const a = await s.trader(1_000n);
    await s.mined(await s.write(s.owner, s.token, tokenAbi, "transfer", [a.address, 1_000n * USDC]));
    await s.mined(await s.write(a, s.token, tokenAbi, "approve", [s.clearing, 1_000n * USDC]));
    const base = { CLEARING_ADDRESS: s.clearing, TOKEN_ADDRESS: s.token, ACCOUNTS: `alice=${a.address}` };

    // Snapshot: a deposit of 500 waits in the mempool and is mined right after
    // the snapshot reads the block number, before any balance is read.
    await s.anvilRpc("evm_setAutomine", [false]);
    await s.write(a, s.clearing, clearingAbi, "deposit", [500n * USDC]);
    const p1 = await minerProxy(s);
    proxies.push(p1.server);
    const file = resolve(s.dir, "pinned.json");
    const r = await run(["snapshot", file], { ...base, RPC_URL: p1.url });
    assert.equal(r.code, 0, r.out);
    assert.equal(p1.state.armed, false, "the deposit was mined during the snapshot");
    // Uncached: viem keeps a block number for 4 s, and on a fast run the one from the setup is still there.
    const head = await s.pub.getBlockNumber({ cacheTime: 0 });
    const snap = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(snap.block, Number(head) - 1, "the snapshot's block is the one before the deposit");
    // Positive control: the head really differs.
    assert.equal(await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "balance", args: [a.address] }), 1_500n * USDC);
    assert.equal(snap.accounts.alice.balance, (1_000n * USDC).toString(), "clearing balance of that block");
    assert.equal(snap.accounts.alice.wallet, (1_000n * USDC).toString(), "wallet of that block");
    assert.equal(snap.accounts.alice.eth, (await s.pub.getBalance({ address: a.address, blockNumber: head - 1n })).toString(), "ETH of that block (the deposit paid gas after it)");
    assert.notEqual(snap.accounts.alice.eth, (await s.pub.getBalance({ address: a.address })).toString());

    // Report: another 250 is mined right after the report reads its block
    // number. The report must stop at that block: balance 1,500, the first
    // deposit listed, the second not.
    await s.write(a, s.clearing, clearingAbi, "deposit", [250n * USDC]);
    const p2 = await minerProxy(s);
    proxies.push(p2.server);
    const expect = resolve(s.dir, "pin-expected.json");
    writeFileSync(expect, JSON.stringify({ alice: { free: "1500", positions: {} } }));
    const rep = await run(["report", file, "--expect", expect], { ...base, RPC_URL: p2.url });
    assert.equal(p2.state.armed, false, "the second deposit was mined during the report");
    assert.equal(rep.code, 0, rep.out);
    assert.match(rep.out, new RegExp(`From block ${snap.block} \\(.*\\) to ${Number(head)} `));
    assert.match(rep.out, /Deposited · alice 500\.000000 tUSDC/);
    assert.doesNotMatch(rep.out, /250\.000000 tUSDC/, "the deposit after the report's block is not in it");
    assert.equal(await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "balance", args: [a.address] }), 1_750n * USDC);
  } finally {
    await s.anvilRpc("evm_setAutomine", [true]).catch(() => undefined);
    for (const p of proxies) p.close();
    await s.stop();
  }
});
