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
    // accepted login (cancel_all, then new orders), so seeing the new levels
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
