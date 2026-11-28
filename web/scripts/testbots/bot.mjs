#!/usr/bin/env node
// Writ's internal test wallets: each one writes options on GIWA Sepolia through
// the site's own quote flow, signs its own transactions and goes on to the next
// position by itself. No browser, no page.
//
//   node web/scripts/testbots/bot.mjs check   wallets, balances and what each needs
//   node web/scripts/testbots/bot.mjs run     sign in, write, follow, settle, repeat
//   node web/scripts/testbots/bot.mjs report  what was written and how it ended
//
// A wallet signs in on Early access (INTERNAL_WRITERS on the server keeps its
// account off the public board), asks /api/rfq for a firm quote, checks it says
// what was asked, and sends writeOption itself. Then it has the position counted
// for Writ Points, as the desk's ticket does, and earns them like any wallet.
// Collateral comes from the test tokens' faucets and is approved once. The
// keeper settles at expiry; the wallet sees the settlement on chain, notes how
// it ended and writes its next position, at once for the sprinters, after a
// rest for the others. Everything is journaled with its transaction and shown on
// a status page (lib/status.mjs). The flow itself is lib/engine.mjs.
//
// Safety, in order of what could go wrong:
// - One process per state directory (lib/lock.mjs), checked before every
//   transaction; a process that loses it stops. A wallet that shows another
//   sender on chain (a nonce or a position this process did not make) pauses.
// - Every transaction is on disk before it is broadcast (lib/pending.mjs). A
//   wallet starts nothing new until the chain settles its last one: after a
//   timeout, a broadcast without an answer, a crash or a restart alike.
// - The maker's room is shared across wallets (lib/capacity.mjs): a write takes
//   its share before its quote, writes in flight included, so the wallets
//   together never take the maker under --reserve-usdc / --reserve-btc, nor
//   past --max-open positions.
// - Limits are the server's: the beta's size cap and open-position limit, read
//   from /api/beta/status. New positions wait while the market is paused or the
//   maker is not quoting.
//
// Options (environment in brackets):
//   --keystore <file>    [TESTBOTS_KEYSTORE]  default ~/.writ-testbots/keystore.json
//                        (a container can pass the file itself in TESTBOTS_KEYSTORE_JSON)
//   --state <dir>        [TESTBOTS_STATE]     journal, pending, sessions, lock; default ~/.writ-testbots/state
//   --site <url>         [TESTBOTS_SITE]      default https://writ.fi
//   --rpc <url>          [TESTBOTS_RPC]       default https://sepolia-rpc-flashblocks.giwa.io
//   --status-port <n>    [TESTBOTS_STATUS_PORT] default 4100, 0 for none
//   --status-host <h>    [TESTBOTS_STATUS_HOST] default 127.0.0.1; anything else needs TESTBOTS_STATUS_TOKEN
//   --align <seconds>    [TESTBOTS_ALIGN_SEC] short expiries on this grid, default 300 (60 = every minute)
//   --reserve-usdc <n>   [TESTBOTS_RESERVE_USDC] default 1500
//   --reserve-btc <n>    [TESTBOTS_RESERVE_BTC]  default 0.2
//   --max-open <n>       [TESTBOTS_MAX_OPEN]  default 30 positions across all wallets, writes in flight included
//   --only <a,b,...>     [TESTBOTS_ONLY]      run these wallets only
//   --dry-run            quote, but send nothing
// The passphrase is asked for, or read from TESTBOTS_PASSPHRASE.
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";

import { createCapacity } from "./lib/capacity.mjs";
import { ADDR, CHAIN_ID, coreAbi, createChain, txUrl } from "./lib/chain.mjs";
import { createEngine, fmtBtc, fmtEth, fmtUsdc, LOW_GAS_WEI, MIN_GAS_WEI, readBalances } from "./lib/engine.mjs";
import { openJournal } from "./lib/journal.mjs";
import { defaultKeystore, readKeystore, unseal } from "./lib/keystore.mjs";
import { BEAT_EVERY_MS, takeLock } from "./lib/lock.mjs";
import { atomicWrite, openPending } from "./lib/pending.mjs";
import { passphrase } from "./lib/prompt.mjs";
import { createSite } from "./lib/site.mjs";
import { serveStatus } from "./lib/status.mjs";
import { profileFor } from "./lib/strategy.mjs";

// ---------------------------------------------------------------- options

const [command = "run", ...argv] = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const home = path.join(os.homedir(), ".writ-testbots");
const cfg = {
  keystore: path.resolve(opt("keystore", defaultKeystore())),
  state: path.resolve(opt("state", process.env.TESTBOTS_STATE || path.join(home, "state"))),
  site: opt("site", process.env.TESTBOTS_SITE || "https://writ.fi").replace(/\/+$/, ""),
  rpc: opt("rpc", process.env.TESTBOTS_RPC || "https://sepolia-rpc-flashblocks.giwa.io"),
  statusHost: opt("status-host", process.env.TESTBOTS_STATUS_HOST || "127.0.0.1"),
  statusPort: Number(opt("status-port", process.env.TESTBOTS_STATUS_PORT ?? 4100)),
  statusToken: process.env.TESTBOTS_STATUS_TOKEN || null,
  align: Number(opt("align", process.env.TESTBOTS_ALIGN_SEC ?? 300)),
  reserveUsdc: Number(opt("reserve-usdc", process.env.TESTBOTS_RESERVE_USDC ?? 1500)),
  reserveBtc: Number(opt("reserve-btc", process.env.TESTBOTS_RESERVE_BTC ?? 0.2)),
  maxOpen: Number(opt("max-open", process.env.TESTBOTS_MAX_OPEN ?? 30)),
  only: String(opt("only", process.env.TESTBOTS_ONLY ?? "") || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  dryRun: argv.includes("--dry-run"),
};

const TICK_MS = 15_000;

const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(u);
function checkConfig() {
  if (!/^https?:\/\//.test(cfg.site)) throw new Error(`--site must be a URL, not ${cfg.site}`);
  if (isLocal(cfg.site) !== isLocal(cfg.rpc)) {
    throw new Error(`--site ${cfg.site} and --rpc ${cfg.rpc} must both be local (a fork) or both live: quotes from one chain do not land on another.`);
  }
  if (!Number.isInteger(cfg.align) || cfg.align < 60 || cfg.align > 1800 || cfg.align % 60) {
    throw new Error("--align must be whole minutes, from 60 to 1800 seconds.");
  }
  if (!Number.isInteger(cfg.maxOpen) || cfg.maxOpen < 1) throw new Error("--max-open must be a whole number, 1 or more.");
}

// ---------------------------------------------------------------- formatting

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const log = (msg) => console.log(`${new Date().toISOString().slice(11, 19)}        ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (_, v) => (typeof v === "bigint" ? v.toString() : v);

// ---------------------------------------------------------------- setup

async function loadWallets() {
  const store = readKeystore(cfg.keystore);
  if (!store) throw new Error(`No keystore at ${cfg.keystore}. Create it with: node web/scripts/testbots/keys.mjs add`);
  const entries = await unseal(store, await passphrase());
  const all = entries.map((e, index) => {
    const account = privateKeyToAccount(e.key);
    e.key = null;
    return { index, account };
  });
  const picked = cfg.only.length ? all.filter((w) => cfg.only.includes(w.account.address.toLowerCase())) : all;
  if (cfg.only.length && picked.length !== cfg.only.length) throw new Error("--only names a wallet that is not in the keystore.");
  return picked;
}

// ---------------------------------------------------------------- check

/** The wallets' addresses, from the keystore's clear part: no passphrase needed. */
function addressesOnly() {
  const store = readKeystore(cfg.keystore);
  if (!store) throw new Error(`No keystore at ${cfg.keystore}. Create it with: node web/scripts/testbots/keys.mjs add`);
  const all = store.wallets.map((w, index) => ({ index, account: { address: w.address } }));
  return cfg.only.length ? all.filter((w) => cfg.only.includes(w.account.address.toLowerCase())) : all;
}

async function check() {
  checkConfig();
  const wallets = addressesOnly();
  const { pub } = createChain(cfg.rpc);
  const chainId = await pub.getChainId();
  if (chainId !== CHAIN_ID) throw new Error(`${cfg.rpc} is chain ${chainId}, not GIWA Sepolia (${CHAIN_ID}).`);
  const { wallets: bals, maker } = await readBalances(pub, wallets.map((w) => w.account));
  console.log(`${wallets.length} wallets, ${cfg.rpc}; the maker has ${fmtUsdc(maker.usdcFree)} USDC and ${fmtBtc(maker.btcFree)} BTC free\n`);
  console.log("  #  wallet        profile        ETH        USDC      BTC     faucet  positions  ready");
  wallets.forEach((w, i) => {
    const b = bals[i];
    const p = profileFor(w.index);
    const ready = b.eth >= MIN_GAS_WEI ? (b.eth < LOW_GAS_WEI ? "yes, low gas" : "yes") : "needs gas";
    const faucet = `${b.waitUsdc === 0n ? "U" : "-"}${b.waitBtc === 0n ? "B" : "-"}`;
    console.log(
      `${String(w.index + 1).padStart(3)}  ${short(w.account.address)}  ${p.name.padEnd(13)}  ${fmtEth(b.eth).padStart(9)}  ${fmtUsdc(b.usdc).padStart(8)}  ${fmtBtc(b.btc).padStart(7)}  ${faucet.padStart(6)}  ${String(b.ids.length).padStart(9)}  ${ready}`,
    );
  });
  const noGas = bals.filter((b) => b.eth < MIN_GAS_WEI).length;
  console.log(`\nfaucet: U/B = test USDC / BTC can be claimed now (the bot claims them itself when it needs collateral).`);
  console.log(noGas ? `${noGas} wallets need GIWA Sepolia ETH for gas before they can write.` : "Every wallet has gas.");
}

// ---------------------------------------------------------------- report

function report() {
  const j = openJournal(cfg.state);
  const rows = [...j.positions.values()].filter((p) => p.wallet).sort((a, b) => Number(b.id) - Number(a.id));
  const by = new Map();
  for (const p of rows) {
    const s = by.get(p.wallet) ?? { written: 0, settled: 0, assigned: 0, open: 0 };
    s.written++;
    if (p.state === "settled") s.settled++;
    else s.open++;
    if (p.assigned) s.assigned++;
    by.set(p.wallet, s);
  }
  const errs = new Map();
  for (const e of j.errors) errs.set(e.wallet, (errs.get(e.wallet) ?? 0) + 1);
  console.log(`### Writ test wallets, from ${j.file}\n`);
  console.log("| Wallet | Profile | Written | Settled | Assigned | Open | Problems |\n| --- | --- | --- | --- | --- | --- | --- |");
  for (const [w, s] of by) {
    const prof = rows.find((p) => p.wallet === w)?.profile ?? "";
    console.log(`| \`${w}\` | ${prof} | ${s.written} | ${s.settled} | ${s.assigned} | ${s.open} | ${errs.get(w) ?? 0} |`);
  }
  console.log("\n| # | Wallet | Leg | Strike | BTC | Expiry (UTC) | Written | Settled | Outcome |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const p of rows.slice(0, 50)) {
    const when = new Date(p.expiry * 1000).toISOString().slice(0, 16).replace("T", " ");
    console.log(
      `| ${p.id} | \`${short(p.wallet)}\` | ${p.isPut ? "put" : "call"} | $${p.strikeUsd} | ${p.qtyBtc} | ${when} | ${p.openTx ? `[tx](${txUrl(p.openTx)})` : ""} | ${p.settleTx ? `[tx](${txUrl(p.settleTx)})` : ""} | ${p.state === "settled" ? p.outcome : "open"} |`,
    );
  }
  console.log(`\nProblems (last ${Math.min(30, j.errors.length)} of ${j.errors.length}):\n`);
  for (const e of j.errors.slice(-30)) console.log(`- ${e.t} \`${short(e.wallet)}\` ${e.step}: ${e.reason}${e.tx ? ` ([tx](${txUrl(e.tx)}))` : ""}`);
  if (j.skipped) console.log(`\n${j.skipped} journal line(s) cut short by a crash were skipped.`);
}

// ---------------------------------------------------------------- run

async function run() {
  checkConfig();
  const wallets = await loadWallets();
  const { pub, walletFor } = createChain(cfg.rpc);
  const chainId = await pub.getChainId();
  if (chainId !== CHAIN_ID) throw new Error(`${cfg.rpc} is chain ${chainId}, not GIWA Sepolia (${CHAIN_ID}).`);
  mkdirSync(cfg.state, { recursive: true, mode: 0o700 });

  // One process per state directory: a second one would send over this one's transactions.
  const lock = await takeLock(cfg.state);
  const journal = openJournal(cfg.state);
  const pending = openPending(cfg.state);
  const site = createSite({ base: cfg.site, stateDir: cfg.state });
  const capacity = createCapacity({ reserveUsdc: cfg.reserveUsdc, reserveBtc: cfg.reserveBtc, maxOpen: cfg.maxOpen });
  const [minTenor, minNotional] = await Promise.all([
    pub.readContract({ address: ADDR.core, abi: coreAbi, functionName: "minTenor" }),
    pub.readContract({ address: ADDR.core, abi: coreAbi, functionName: "minPositionNotional" }),
  ]);
  const minNotionalUsdc = Number(minNotional) / 1e6;
  if (journal.skipped) log(`journal: ${journal.skipped} line(s) cut short by a crash were skipped`);

  const engine = createEngine({ cfg, wallets, pub, walletFor, site, journal, pending, capacity, lock, consts: { minTenor, minNotionalUsdc } });

  // The wait between ticks ends early on a stop, so a stop between ticks exits at once.
  let wake = null;
  const nap = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  // The heartbeat keeps the lock; finding it someone else's stops this process from sending.
  const heartbeat = setInterval(() => {
    try {
      if (!lock.beat()) {
        engine.stop("another process took the lock");
        wake?.();
      }
    } catch {
      // the next beat tries again
    }
  }, BEAT_EVERY_MS);

  const server = serveStatus({ host: cfg.statusHost, port: cfg.statusPort, token: cfg.statusToken, snapshot: engine.snapshot });
  let signals = 0;
  const onSignal = () => {
    if (++signals > 1) process.exit(1);
    engine.stop("asked to stop");
    wake?.();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  log(`${engine.bots.length} wallets, ${cfg.site}, ${cfg.rpc}${cfg.dryRun ? ", dry run" : ""}`);
  log(`contract: minTenor ${minTenor}s, minimum ${minNotionalUsdc} USDC notional; expiries on a ${cfg.align}s grid`);
  log(`shared limits: maker reserve ${cfg.reserveUsdc} USDC / ${cfg.reserveBtc} BTC, at most ${cfg.maxOpen} positions open or in flight`);
  if (server) log(`status page: http://${cfg.statusHost}:${cfg.statusPort}/`);
  engine.bots.forEach((b) => console.log(`${new Date().toISOString().slice(11, 19)} ${short(b.address)} profile ${b.profile.name}`));

  while (!engine.stopping) {
    const tickStart = Date.now();
    await engine.tick();
    try {
      atomicWrite(path.join(cfg.state, "status.json"), JSON.stringify(engine.snapshot(), plain));
    } catch {
      // the page still serves it
    }
    const wait = TICK_MS - (Date.now() - tickStart);
    if (wait > 0 && !engine.stopping) await nap(wait);
  }
  while (engine.busy()) await sleep(500);
  clearInterval(heartbeat);
  server?.close();
  lock.release();
  log(`stopped (${engine.stopReason})`);
}

// ---------------------------------------------------------------- main

const commands = { check, run, report };
if (!commands[command]) {
  console.error("usage: node web/scripts/testbots/bot.mjs check|run|report [options]  (see the top of this file)");
  process.exit(2);
}
Promise.resolve(commands[command]()).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
