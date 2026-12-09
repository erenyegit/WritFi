/**
 * The reference maker as a separate process against a real matcher: it must
 * keep quoting across the end of its API login and a matcher kill -9 (both
 * drop its token), renew a session key close to expiry, and stop, without
 * creating a new key, once its key is revoked.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { USDC, type Hex } from "../shared/orders.ts";
import { MATCHER_ROOT } from "../src/config.ts";
import { Stack, later, sleep } from "./harness.ts";

test("R21 maker: re-login after token expiry and matcher kill -9; session renewal; a revoked key stops it", async () => {
  const s = await Stack.start("maker", { env: { LOGIN_TTL_S: "6" } });
  let maker: ChildProcess | null = null;
  const out: string[] = [];
  try {
    const mk = s.actor();
    await s.anvilRpc("anvil_setBalance", [mk.address, "0x56BC75E2D63100000"]);
    await s.mined(await s.write(s.owner, s.token, tokenAbi, "transfer", [mk.address, 600_000n * USDC]));
    const ser = await s.list(later(4 * 3600), 60_000, true);

    // A session key that ends in two hours: the maker must renew it on its first login.
    const sessionKey = generatePrivateKey();
    const sessionAddr = privateKeyToAccount(sessionKey).address;
    const sessionFile = resolve(s.dir, "maker-session.json");
    writeFileSync(sessionFile, JSON.stringify({ clearing: s.clearing, key: sessionKey }));
    const chainNow = Number((await s.pub.getBlock({ blockTag: "latest" })).timestamp);
    await s.mined(await s.write(mk, s.clearing, clearingAbi, "authorizeSession", [sessionAddr, BigInt(chainNow + 7200)]));

    await s.feed([{ name: ser.name, mark: 100 }]);
    maker = spawn("node", ["src/maker.ts"], {
      cwd: resolve(MATCHER_ROOT, "../maker"),
      env: {
        ...process.env,
        RPC_URL: s.rpcUrl,
        MATCHER_URL: s.matcherUrl,
        CLEARING_ADDRESS: s.clearing,
        TOKEN_ADDRESS: s.token,
        MAKER_PRIVATE_KEY: mk.key,
        DEPLOYMENT_FILE: resolve(s.dir, "no-deployment.json"),
        MAKER_SESSION_FILE: sessionFile,
        MAKER_INTERVAL_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    maker.stdout!.on("data", (d) => out.push(String(d)));
    maker.stderr!.on("data", (d) => out.push(String(d)));
    const log = () => out.join("");
    const count = (re: RegExp) => (log().match(re) ?? []).length;

    // The maker quotes asks at m + 6% and m + 12%. Re-quoting needs an
    // accepted login (cancels, then new orders), so seeing the new levels
    // proves the calls went through. The feed is pinned again on every poll to
    // keep the index fresh.
    const quotedAround = async (m: number, ms: number) => {
      const half = Math.max(1, Math.round(m * 0.06));
      const want = [m + half, m + 2 * half];
      const deadline = Date.now() + ms;
      let last: unknown = null;
      while (Date.now() < deadline) {
        await s.feed([{ name: ser.name, mark: m }]).catch(() => undefined);
        const book = await s.book(ser.name).catch(() => null);
        if (book) {
          const asks = book.asks.map((l: any) => l.price);
          last = asks;
          if (asks.length === 2 && want.every((p) => asks.includes(p))) return;
        }
        await sleep(300);
      }
      assert.fail(`maker did not re-quote around ${m}; asks ${JSON.stringify(last)}\n${log()}`);
    };

    await quotedAround(100, 30_000);
    const [exp] = (await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "sessions", args: [mk.address, sessionAddr] })) as [bigint, boolean];
    assert.ok(Number(exp) > chainNow + 5 * 86_400, "the short session was renewed on chain");
    assert.match(log(), /session key authorized until/);

    // Logins last 6 s here. Over ~20 s the maker logs in again several times
    // and still answers every mark move.
    const loginsBefore = count(/logged in until/g);
    for (const m of [120, 150, 190]) {
      await quotedAround(m, 15_000);
      await sleep(4_000);
    }
    assert.ok(count(/logged in until/g) >= loginsBefore + 2, `expected new logins after expiry:\n${log()}`);

    // kill -9 the matcher: every token is gone. First restart with hour-long
    // logins, so the maker then holds a token it has no reason to renew.
    await s.kill9AndRestart({ LOGIN_TTL_S: "3600" });
    await quotedAround(240, 30_000);
    // Second kill -9: the maker's next private call is refused with "login
    // required"; it logs in again, repeats the call and goes on.
    const refusedBefore = count(/login not accepted, logging in again/g);
    const loginsBeforeRestart = count(/logged in until/g);
    await s.kill9AndRestart({ LOGIN_TTL_S: "3600" });
    await quotedAround(300, 30_000);
    assert.ok(count(/login not accepted, logging in again/g) > refusedBefore, `expected a refused token after restart:\n${log()}`);
    assert.ok(count(/logged in until/g) > loginsBeforeRestart);
    assert.equal(maker.exitCode, null, "the maker is still running");
    assert.doesNotMatch(log(), /\[maker\] private\/\S+: login required/, "a refused call is repeated after the new login, never given up");

    // Revoke the key on chain: its orders are cancelled, the maker stops
    // quoting and does not authorize a different key.
    await s.mined(await s.write(mk, s.clearing, clearingAbi, "revokeSession", [sessionAddr]));
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !/session key was revoked/.test(log())) {
      await s.feed([{ name: ser.name, mark: 360 }]).catch(() => undefined);
      await sleep(300);
    }
    assert.match(log(), /session key was revoked; quoting stopped/);
    await sleep(1_500);
    const book = await s.book(ser.name);
    assert.equal(book.asks.length + book.bids.length, 0, "no maker orders rest after the revoke");
    assert.equal(JSON.parse(readFileSync(sessionFile, "utf8")).key, sessionKey, "the session file still holds the revoked key");
    assert.ok(existsSync(sessionFile));
    const authorized = await s.pub.getContractEvents({ address: s.clearing, abi: clearingAbi, eventName: "SessionAuthorized", fromBlock: 0n });
    const keys = new Set(authorized.filter((e: any) => e.args.account.toLowerCase() === mk.address.toLowerCase()).map((e: any) => e.args.key.toLowerCase()));
    assert.deepEqual([...keys], [sessionAddr.toLowerCase()], "the maker never authorized another key");
  } finally {
    maker?.kill("SIGKILL");
    await s.stop();
  }
});

test("R21b maker without gas: a failed session renewal and a failed deposit are logged, quoting goes on with what is deposited", async () => {
  const s = await Stack.start("maker-nogas");
  let maker: ChildProcess | null = null;
  const out: string[] = [];
  try {
    const mk = s.actor();
    await s.fund(mk, 100_000n); // 100k already in the clearing account (below the maker's 250k top-up line)
    await s.mined(await s.write(s.owner, s.token, tokenAbi, "transfer", [mk.address, 400_000n * USDC])); // more in the wallet
    const ser = await s.list(later(4 * 3600), 60_000, true);
    const sessionKey = generatePrivateKey();
    const sessionAddr = privateKeyToAccount(sessionKey).address;
    const sessionFile = resolve(s.dir, "maker-session.json");
    writeFileSync(sessionFile, JSON.stringify({ clearing: s.clearing, key: sessionKey }));
    const chainNow = Number((await s.pub.getBlock({ blockTag: "latest" })).timestamp);
    const shortExpiry = chainNow + 7200; // under a day: the maker will try to renew
    await s.mined(await s.write(mk, s.clearing, clearingAbi, "authorizeSession", [sessionAddr, BigInt(shortExpiry)]));
    await s.anvilRpc("anvil_setBalance", [mk.address, "0x0"]); // no gas for approve, deposit or renewal

    maker = spawn("node", ["src/maker.ts"], {
      cwd: resolve(MATCHER_ROOT, "../maker"),
      env: {
        ...process.env,
        RPC_URL: s.rpcUrl,
        MATCHER_URL: s.matcherUrl,
        CLEARING_ADDRESS: s.clearing,
        TOKEN_ADDRESS: s.token,
        MAKER_PRIVATE_KEY: mk.key,
        DEPLOYMENT_FILE: resolve(s.dir, "no-deployment.json"),
        MAKER_SESSION_FILE: sessionFile,
        MAKER_INTERVAL_MS: "500",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    maker.stdout!.on("data", (d) => out.push(String(d)));
    maker.stderr!.on("data", (d) => out.push(String(d)));
    const log = () => out.join("");

    const deadline = Date.now() + 30_000;
    let asks: number[] = [];
    while (Date.now() < deadline) {
      await s.feed([{ name: ser.name, mark: 100 }]).catch(() => undefined);
      asks = ((await s.book(ser.name).catch(() => ({ asks: [] }))).asks ?? []).map((l: any) => l.price);
      if (asks.includes(106) && asks.includes(112)) break;
      await sleep(300);
    }
    assert.deepEqual(asks.sort((x, y) => x - y), [106, 112], `the maker quotes with the deposited balance:\n${log()}`);
    assert.match(log(), /\[maker\] deposit:/, "the failed deposit is logged");
    assert.match(log(), /WARNING session key renewal failed/, "the failed renewal is logged");
    const [exp] = (await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "sessions", args: [mk.address, sessionAddr] })) as [bigint, boolean];
    assert.equal(Number(exp), shortExpiry, "the key was not renewed (no gas) and is used until it ends");
  } finally {
    maker?.kill("SIGKILL");
    await s.stop();
  }
});

test("R21c maker ownership: manual 5/10-lot orders on its account are never cancelled and count against its budget; its mk. orders are recognised after a maker restart and a matcher kill -9; an adopted old order is replaced", async () => {
  const s = await Stack.start("maker-own");
  const procs: ChildProcess[] = [];
  const out: string[] = [];
  try {
    const mk = s.actor();
    await s.fund(mk, 300_000n); // deposited: above the maker's top-up line, so it only quotes
    const expiry = later(4 * 3600);
    const call = await s.list(expiry, 60_000, true);
    const put = await s.list(expiry, 60_000, false);
    const feed = (m: number) => s.feed([{ name: call.name, mark: m }, { name: put.name, mark: m }]).catch(() => undefined);
    await feed(100);

    // Someone using the maker's account by hand: a session key of their own
    // (as the trader would make), and the account key. Untagged, and the same
    // sizes the old maker used.
    await s.withSession(mk);
    const manual = [
      await s.order(mk, call, { isBuy: true, lots: 5, price: 80 }),
      await s.order(mk, call, { isBuy: false, lots: 10, price: 130 }),
      await s.order(mk, put, { isBuy: true, lots: 5, price: 70, main: true }),
    ];
    for (const m of manual) assert.equal(m.status, "open", `manual order: ${m.status} ${m.reason}`);
    const manualNonces = manual.map((m) => m.nonce.toString()).sort();
    // One more manual order that ends on its own in 25 s: the maker must say how and when it ended.
    const shortLived = await s.order(mk, put, { isBuy: true, lots: 10, price: 60, expiry: later(25) });
    assert.equal(shortLived.status, "open");

    const sessionFile = resolve(s.dir, "maker-session.json");
    const startMaker = (extra: Record<string, string> = {}) => {
      const p = spawn("node", ["src/maker.ts"], {
        cwd: resolve(MATCHER_ROOT, "../maker"),
        env: {
          ...process.env,
          RPC_URL: s.rpcUrl,
          MATCHER_URL: s.matcherUrl,
          CLEARING_ADDRESS: s.clearing,
          TOKEN_ADDRESS: s.token,
          MAKER_PRIVATE_KEY: mk.key,
          DEPLOYMENT_FILE: resolve(s.dir, "no-deployment.json"),
          MAKER_SESSION_FILE: sessionFile,
          MAKER_INTERVAL_MS: "500",
          // 8 open orders in all, 3 of them manual: 5 left for the ladder.
          MAKER_MAX_ORDERS: "8",
          MAKER_ORDER_MARGIN: "0",
          MAKER_STATUS_MS: "1000",
          ...extra,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const mark = out.length;
      p.stdout!.on("data", (d) => out.push(String(d)));
      p.stderr!.on("data", (d) => out.push(String(d)));
      procs.push(p);
      return { p, log: () => out.slice(mark).join("") };
    };
    const stopMaker = async (p: ChildProcess) => {
      if (p.exitCode === null && p.signalCode === null) {
        p.kill("SIGKILL");
        await new Promise((r) => p.once("exit", r));
      }
    };
    const open = async () => ((await s.orders(mk)) as any[]).filter((o) => o.order_status === "open");
    const makerOpen = async () => (await open()).filter((o) => String(o.client_order_id ?? "").startsWith("mk."));
    /** Wait until the maker holds `n` tagged orders priced for mark `m`. */
    const settledAt = async (m: number, n: number, ms: number, log: () => string) => {
      const half = Math.max(1, Math.round(m * 0.06));
      const want = new Set([m - half, m + half, m - 2 * half, m + 2 * half]);
      const deadline = Date.now() + ms;
      let last: any[] = [];
      while (Date.now() < deadline) {
        await feed(m);
        last = await makerOpen().catch(() => last);
        if (last.length === n && last.every((o) => want.has(o.limit_price))) return last;
        await sleep(300);
      }
      assert.fail(`maker did not settle on ${n} quotes around ${m}: ${JSON.stringify(last.map((o) => [o.instrument_name, o.direction, o.amount_lots, o.limit_price]))}\n${log()}`);
    };
    /** Wait (feeding the mark) until the maker's log shows `re`. */
    const waitLog = async (log: () => string, re: RegExp | string, m: number, ms = 10_000) => {
      const hit = () => (typeof re === "string" ? log().includes(re) : re.test(log()));
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !hit()) {
        await feed(m);
        await sleep(300);
      }
      assert.ok(hit(), `expected ${re} in the maker log:\n${log()}`);
    };
    const nonces = (os: any[]) => os.map((o) => o.nonce).sort();
    const stillOpen = async (want: string[]) => {
      const now = nonces(await open());
      for (const x of want) assert.ok(now.includes(x), `order ${x} should still be open; open: ${now}`);
    };

    // 1. The maker quotes beside the manual orders and never cancels them, through a requote.
    let mkr = startMaker();
    await settledAt(100, 4, 40_000, mkr.log); // 8 less 4 manual orders
    await stillOpen(manualNonces);
    assert.match(mkr.log(), new RegExp(`left alone, not in the maker's records: nonce ${manual[1].nonce} ${call.name} sell 10@130 signed by session, tag none, created \\S+, open until ${new Date((expiry - 60) * 1000).toISOString()} at the latest \\(series cutoff`));
    await waitLog(mkr.log, /status: 8 of 8 open orders on the account: 4 ladder \(budget 4\), 0 P1, 4 left alone/, 100);
    await waitLog(mkr.log, /status: near series quoted on both sides: 2 of 2/, 100);
    await waitLog(mkr.log, /status: collateral \(tUSDC, as the matcher counts it\): balance \d+\.\d{6} deposited in clearing; locked \d+\.\d{6} .*free -?\d+\.\d{6} left for new orders/, 100);
    // The short-lived order ends: the matcher's record gives the status, reason and time; its place goes to the ladder.
    const endRe = new RegExp(`left-alone order nonce ${shortLived.nonce} ${put.name} ended: expired \\(order_expired\\) at (\\S+), filled 0 of 10 lots`);
    const endBy = Date.now() + 40_000;
    while (Date.now() < endBy && !endRe.test(mkr.log())) {
      await feed(100);
      await sleep(500);
    }
    const ended = mkr.log().match(endRe);
    assert.ok(ended, `the end of the short-lived order is reported:\n${mkr.log()}`);
    const endedAt = Date.parse(ended[1]);
    const signedExpiry = Number(shortLived.signed.expiry) * 1000;
    assert.ok(endedAt >= signedExpiry && endedAt - signedExpiry < 5_000, `ended at ${ended[1]}, signed expiry ${new Date(signedExpiry).toISOString()}`);
    await settledAt(100, 5, 20_000, mkr.log);
    // A 50 % mark move: every maker quote is replaced. At 150 its call bids
    // (141, 132) would fill the manual 130 sell, so the call is quoted on the
    // ask side only, and the budget goes to the next slot.
    const atNew = await settledAt(150, 5, 30_000, mkr.log);
    assert.ok(!atNew.some((o) => o.instrument_name === call.name && o.direction === "buy"), "no maker bid against the manual sell");
    assert.ok(mkr.log().includes(`quote gap ${call.name} (near) one-sided: bid: bid 141 would trade with order ${manual[1].nonce} (sell @ 130) on the same account`), mkr.log());
    await stillOpen(manualNonces);
    await waitLog(mkr.log, /status: near series quoted on both sides: 1 of 2 \(\S+ 1\/2\)/, 150);
    await waitLog(mkr.log, `status:   ${call.name} ask only: one-sided: bid: bid 141 would trade with order ${manual[1].nonce}`, 150);
    const filled = ((await s.orders(mk)) as any[]).filter((o) => manualNonces.includes(o.nonce) && o.filled_lots > 0);
    assert.deepEqual(filled, [], "no manual order was traded against");
    assert.ok((await open()).length <= 8, "the manual orders count against the 8");
    for (const x of manualNonces) assert.match(mkr.log(), new RegExp(`left alone, not in the maker's records: nonce ${x} `));
    assert.doesNotMatch(mkr.log(), /rejected .*too_many_open_orders/, "the budget kept it under the limit");

    // 2. Maker restart (kill -9): the new process finds its orders in the journal and keeps them.
    const before = nonces(await makerOpen());
    await stopMaker(mkr.p);
    mkr = startMaker();
    for (let i = 0; i < 12; i++) {
      await feed(150);
      await sleep(500);
    }
    assert.match(mkr.log(), /order journal .*orders\.jsonl: \d+ recorded order\(s\)/);
    assert.deepEqual(nonces(await makerOpen()), before, `the same orders, not cancelled and placed again:\n${mkr.log()}`);
    assert.doesNotMatch(mkr.log(), /left alone, not in the maker's records: nonce \d+ \S+ \S+ \d+@\d+ signed by session, tag mk\./, "none of its own taken for someone else's");
    assert.doesNotMatch(mkr.log(), /\[maker\] ladder:/, "nothing to cancel or place");
    await stillOpen(manualNonces);

    // 3. Matcher kill -9 while the maker is down. The matcher's test feed is
    // in memory, so it is pinned again before the maker comes back (with no
    // mark the maker would rightly pull its quotes). The client order ids come
    // back from the matcher's log, the journal from the maker's volume: the
    // new maker keeps the same orders.
    await stopMaker(mkr.p);
    await s.kill9AndRestart({});
    await feed(150);
    mkr = startMaker();
    for (let i = 0; i < 12; i++) {
      await feed(150);
      await sleep(500);
    }
    const tagged = await makerOpen();
    assert.deepEqual(nonces(tagged), before, `same orders after the matcher restart:\n${mkr.log()}`);
    assert.ok(tagged.every((o) => /^mk\.L[12]\.\d+$/.test(o.client_order_id)), "the tags survived the matcher restart");
    assert.doesNotMatch(mkr.log(), /\[maker\] ladder:/, "nothing replaced after the matcher restart");
    await stillOpen(manualNonces);

    // 4. The operator hands one untagged order over: only that one is cancelled, and the ladder gets its place.
    await stopMaker(mkr.p);
    const adopted = manual[0].nonce.toString();
    mkr = startMaker({ MAKER_ADOPT_NONCES: adopted });
    await settledAt(150, 6, 30_000, mkr.log);
    const now = nonces(await open());
    assert.ok(!now.includes(adopted), "the adopted order was cancelled");
    await stillOpen(manualNonces.filter((x) => x !== adopted));
    assert.match(mkr.log(), /1 nonce\(s\) listed in MAKER_ADOPT_NONCES/);
  } finally {
    for (const p of procs) p.kill("SIGKILL");
    await s.stop();
  }
});
