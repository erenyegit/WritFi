// The bots' main flow, one tick at a time: read every wallet and the maker's
// book from the chain, settle pending transactions, and let each wallet do its
// next thing. bot.mjs runs it against GIWA Sepolia and the site; the tests run
// it against a stand-in chain, site and clock, failures included.
//
// What each wallet does is in lib/strategy.mjs. What keeps it safe:
// - every transaction is on disk before it is broadcast (lib/pending.mjs), and
//   a wallet starts nothing new until the chain settles its last one; a
//   broadcast that fails in a way that does not prove the node refused it
//   (a timeout, a dropped connection) keeps its record;
// - the maker's room is shared across wallets (lib/capacity.mjs), writes in
//   flight included, and a pending record carries the share it really holds;
// - this process sends only while it owns the lock (lib/lock.mjs); having lost
//   it, it stops;
// - a wallet that shows another sender on chain pauses.
import { encodeFunctionData, formatEther, formatUnits, keccak256, maxUint256, parseAbi } from "viem";

import { makerNeed } from "./capacity.mjs";
import { ADDR, coreAbi, eventIn, notionalUsdc, OPEN, reasonOf, SETTLED, tokenAbi, txUrl } from "./chain.mjs";
import { judgePending } from "./pending.mjs";
import { SiteError } from "./site.mjs";
import { pickFriday, pickQty, pickShortExpiry, pickSide, pickStrike, profileFor, restAfterSettle } from "./strategy.mjs";

/** Below this a wallet cannot pay for a write (about 0.000002 to 0.00001 ETH each); it waits for gas. */
export const MIN_GAS_WEI = 20_000_000_000_000n; // 0.00002 ETH
export const LOW_GAS_WEI = 200_000_000_000_000n; // 0.0002 ETH: still working, but say so
const BETA_STATUS_TTL_MS = 10 * 60_000;
const MARKET_TTL_MS = 15_000;

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const fmtEth = (v) => Number(formatEther(v)).toFixed(6);
export const fmtUsdc = (v) => Number(formatUnits(v, 6)).toFixed(2);
export const fmtBtc = (v) => Number(formatUnits(v, 8)).toFixed(4);

const ethBalanceAbi = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** Every wallet's balances, allowances, faucet waits and positions, and the maker's book, at one block. */
export async function readBalances(pub, wallets, blockNumber) {
  const per = (a) => [
    { address: MULTICALL3, abi: ethBalanceAbi, functionName: "getEthBalance", args: [a] },
    { address: ADDR.usdc, abi: tokenAbi, functionName: "balanceOf", args: [a] },
    { address: ADDR.btc, abi: tokenAbi, functionName: "balanceOf", args: [a] },
    { address: ADDR.usdc, abi: tokenAbi, functionName: "allowance", args: [a, ADDR.core] },
    { address: ADDR.btc, abi: tokenAbi, functionName: "allowance", args: [a, ADDR.core] },
    { address: ADDR.usdc, abi: tokenAbi, functionName: "faucetCooldown", args: [a] },
    { address: ADDR.btc, abi: tokenAbi, functionName: "faucetCooldown", args: [a] },
    { address: ADDR.core, abi: coreAbi, functionName: "getWriterPositionIds", args: [a] },
  ];
  const r = await pub.multicall({
    contracts: [{ address: ADDR.core, abi: coreAbi, functionName: "makers", args: [ADDR.maker] }, ...wallets.flatMap((w) => per(w.address))],
    allowFailure: false,
    ...(blockNumber !== undefined ? { blockNumber } : {}),
  });
  const [m] = r;
  const maker = { usdcFree: m[1], btcFree: m[3], active: m[5], maxPremiumPerBtc: m[6] };
  const rest = r.slice(1);
  return {
    maker,
    wallets: wallets.map((_, i) => {
      const [eth, usdc, btc, allowUsdc, allowBtc, waitUsdc, waitBtc, ids] = rest.slice(i * 8, i * 8 + 8);
      return { eth, usdc, btc, allowUsdc, allowBtc, waitUsdc, waitBtc, ids };
    }),
  };
}

/** The node has the transaction already: it is in flight, not refused. */
const IN_FLIGHT = /already known|known transaction|already imported|already in (the )?(mempool|pool)/i;
/** The node answered and refused the transaction itself: it is not in flight. */
const REFUSED = /nonce too low|nonce too high|insufficient funds|intrinsic gas|gas too low|underpriced|max fee per gas less than|fee cap|exceeds block gas limit|invalid (sender|signature|transaction)|transaction type not supported/i;
/** No answer, or no proof of one: the transaction may well be out there. */
const NO_ANSWER = new Set(["HttpRequestError", "TimeoutError", "SocketClosedError", "WebSocketRequestError", "AbortError"]);

/**
 * What a failed broadcast means. Only a refusal from the node itself proves the
 * transaction is not in flight; a timeout or a dropped connection proves
 * nothing, so that transaction is still waited for.
 */
export function broadcastFailure(err) {
  const names = [];
  const messages = [];
  for (let x = err; x; x = x.cause) {
    names.push(x.name);
    messages.push(x.shortMessage ?? "", x.details ?? "", x.message ?? "");
  }
  const text = messages.join(" ");
  if (IN_FLIGHT.test(text)) return "in-flight";
  if (names.some((n) => NO_ANSWER.has(n)) || /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|timed? ?out|network/i.test(text)) {
    return "uncertain";
  }
  return REFUSED.test(text) ? "refused" : "uncertain";
}

/** How a settled position ended, in words. */
export function outcomeOf(p, settledPrice, assigned) {
  const at = `$${(Number(settledPrice) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (p.isPut) return assigned ? `assigned at ${at}: bought ${p.qtyBtc} BTC at the strike` : `expired at ${at}: USDC back, premium kept`;
  return assigned ? `assigned at ${at}: sold ${p.qtyBtc} BTC at the strike` : `expired at ${at}: BTC back, premium kept`;
}

export function createEngine({ cfg, wallets, pub, walletFor, site, journal, pending, capacity, lock, consts, clock = Date, out = console.log }) {
  const { minTenor, minNotionalUsdc } = consts;
  const receiptWaitMs = cfg.receiptWaitMs ?? 120_000;
  const now = () => clock.now();
  const log = (b, msg) => out(`${new Date(now()).toISOString().slice(11, 19)} ${b ? short(b.address) : "      "} ${msg}`);

  const started = now();
  const bots = wallets.map(({ index, account }, i) => ({
    index,
    account,
    address: account.address,
    profile: profileFor(index),
    wallet: walletFor(account),
    open: new Map(),
    settledIds: new Set(),
    lastSide: null,
    closer: false,
    // A staggered first write, so twenty wallets do not hit the quote route at once.
    nextOpenAt: started + i * (cfg.staggerMs ?? 4_000),
    retryAt: 0,
    failures: 0,
    busy: false,
    bal: null,
    beta: null,
    /** Positions were counted for Writ Points once this run, as Early access does when it opens. */
    countedOnce: false,
    /** The capacity this wallet's write in flight holds, if any. */
    hold: null,
    /** The nonce this process expects the wallet to send next; another value means another sender. */
    expectedNonce: null,
    /** Set when another sender shows on this wallet; it does nothing more until restarted. */
    paused: null,
    synced: false,
    state: "starting",
    lastError: null,
    told: new Set(),
  }));
  for (const p of journal.positions.values()) {
    const b = bots.find((x) => x.address === p.wallet);
    if (!b) continue;
    if (p.state === "settled") b.settledIds.add(String(p.id));
    if (p.isPut !== undefined) b.lastSide = p.isPut ? "put" : "call";
  }
  // A write still pending from before a restart keeps its room in the maker's book until the chain settles it.
  for (const b of bots) {
    const p = pending.get(b.address);
    if (!p) continue;
    if (p.hold) b.hold = capacity.restore(b.address, { usdc: BigInt(p.hold.usdc), btc: BigInt(p.hold.btc) });
    b.expectedNonce = p.nonce + 1;
    log(b, `has a ${p.step} transaction pending since before the restart: ${txUrl(p.tx)}`);
  }

  let market = null;
  let marketAt = 0;
  let maker = null;
  let chainNow = 0;
  let holdReason = null;
  let stopping = false;
  let stopReason = null;
  let noncesChecked = false;

  const stop = (why) => {
    if (stopping) return;
    stopping = true;
    stopReason = why;
    log(null, `stopping: ${why}. No new positions; open ones stay on chain and settle as usual`);
  };
  const fail = (b, step, err, extra = {}) => {
    const reason = err instanceof SiteError ? `${err.message}${err.code ? ` (${err.code})` : ""}` : reasonOf(err);
    b.lastError = `${step}: ${reason}`;
    journal.append({ type: "error", wallet: b.address, step, reason, status: err?.status, code: err?.code, ...extra });
    log(b, `problem at ${step}: ${reason}${extra.tx ? ` ${txUrl(extra.tx)}` : ""}`);
  };
  const pause = (b, why) => {
    if (b.paused) return;
    b.paused = why;
    b.lastError = `paused: ${why}`;
    journal.append({ type: "error", wallet: b.address, step: "paused", reason: why });
    log(b, `paused: ${why}`);
  };
  const tellOnce = (b, key, msg) => {
    if (b.told.has(key)) return;
    b.told.add(key);
    journal.append({ type: "note", wallet: b.address, note: msg });
    log(b, msg);
  };
  const backoff = (b, seconds) => {
    b.failures++;
    const s = seconds ?? Math.min(600, 15 * 2 ** (b.failures - 1));
    b.retryAt = now() + s * 1000;
  };
  const release = (b) => {
    if (b.hold !== null) capacity.release(b.hold);
    b.hold = null;
  };

  async function refreshMarket() {
    if (market && now() - marketAt < MARKET_TTL_MS) return;
    market = await site.market();
    marketAt = now();
  }

  function describe(key, p) {
    return {
      id: key,
      isPut: p.isPut,
      strikeUsd: Number(p.strike) / 1e8,
      qtyBtc: Number(p.qty) / 1e8,
      expiry: Number(p.expiry),
      premiumUsdc: (Number(p.premium) / 1e6).toFixed(6),
      collateral: p.collateral.toString(),
    };
  }

  async function noteSettled(b, key, p, known) {
    let ev = null;
    try {
      const head = await pub.getBlockNumber();
      const from = known?.openBlock ? BigInt(known.openBlock) : head > 100_000n ? head - 100_000n : 0n;
      const logs = await pub.getContractEvents({ address: ADDR.core, abi: coreAbi, eventName: "OptionSettled", args: { id: BigInt(key) }, fromBlock: from });
      ev = logs.at(-1) ?? null;
    } catch {
      // the outcome is in the position itself; only the link is missing
    }
    const outcome = outcomeOf({ isPut: p.isPut, qtyBtc: Number(p.qty) / 1e8 }, p.settlementPrice, p.assigned);
    journal.append({
      type: "settled",
      wallet: b.address,
      id: key,
      settleTx: ev?.transactionHash ?? null,
      settlementPrice: Number(p.settlementPrice) / 1e8,
      assigned: p.assigned,
      intrinsicUsdc: ev ? (Number(ev.args.intrinsicUsdc) / 1e6).toFixed(4) : null,
      viaFallback: ev?.args.viaFallback ?? null,
      outcome,
    });
    log(b, `#${key} settled: ${outcome}${ev ? ` ${txUrl(ev.transactionHash)}` : ""}`);
    b.nextOpenAt = Math.max(b.nextOpenAt, now() + restAfterSettle(b.profile) * 1000);
  }

  /** Everything every wallet holds and has open, and the maker's book, read from the chain at one block. */
  async function sync() {
    const blockNumber = await pub.getBlockNumber();
    const read0 = await readBalances(pub, bots.map((b) => b.account), blockNumber);
    maker = read0.maker;
    const toRead = [];
    bots.forEach((b, i) => {
      b.bal = read0.wallets[i];
      for (const id of b.bal.ids) {
        const key = String(id);
        if (!b.settledIds.has(key)) toRead.push({ b, id });
      }
    });
    const read = toRead.length
      ? await pub.multicall({
          allowFailure: false,
          blockNumber,
          contracts: toRead.map(({ id }) => ({ address: ADDR.core, abi: coreAbi, functionName: "getPosition", args: [id] })),
        })
      : [];
    for (let k = 0; k < toRead.length; k++) {
      const { b, id } = toRead[k];
      const p = read[k];
      const key = String(id);
      const known = journal.positions.get(key);
      // The wallet's own write, mined after its send stopped waiting: resolvePending journals it.
      const fromPending = pending.get(b.address)?.step === "writeOption";
      if (p.state === OPEN) {
        if (!b.open.has(key)) {
          b.open.set(key, p);
          if (!known && !fromPending) {
            // Written before this journal, or while the process was down: pick it up. Once the
            // wallets have been read, a position nobody here wrote means another sender.
            journal.append({ type: "found", wallet: b.address, profile: b.profile.name, ...describe(key, p) });
            log(b, `found open #${key} ${p.isPut ? "put" : "call"}, expires ${new Date(Number(p.expiry) * 1000).toISOString().slice(11, 16)} UTC`);
            if (b.synced) pause(b, `position #${key} appeared that this process did not write: another process is using this wallet`);
          }
        }
      } else if (p.state === SETTLED) {
        b.open.delete(key);
        b.settledIds.add(key);
        if (known && known.state !== "settled") await noteSettled(b, key, p, known);
      }
    }
    for (const b of bots) b.synced = true;
    capacity.observe({ block: blockNumber, usdcFree: maker.usdcFree, btcFree: maker.btcFree, open: bots.reduce((n, b) => n + b.open.size, 0) });

    // Once, at start: a wallet with transactions in the mempool that no pending record knows has another sender.
    if (!noncesChecked) {
      await Promise.all(
        bots.map(async (b) => {
          const [latest, inPool] = await Promise.all([
            pub.getTransactionCount({ address: b.address, blockTag: "latest" }),
            pub.getTransactionCount({ address: b.address, blockTag: "pending" }),
          ]);
          const p = pending.get(b.address);
          if (!p && inPool > latest) pause(b, `${inPool - latest} transaction(s) from this wallet wait in the mempool that this process did not send`);
          b.expectedNonce = p ? Math.max(p.nonce + 1, latest) : latest;
        }),
      );
      noncesChecked = true;
    }
  }

  async function signIn(b) {
    await site.signIn(b.account);
    b.beta = null;
    journal.append({ type: "note", wallet: b.address, note: "signed in on Early access" });
    log(b, "signed in on Early access");
  }

  async function betaOf(b) {
    if (b.beta && now() - b.beta.at < BETA_STATUS_TTL_MS) return b.beta.value;
    const value = await site.betaStatus(b.address);
    b.beta = { at: now(), value };
    return value;
  }

  /** Counts the wallet's positions for Writ Points, as the desk's ticket and Early access do. Never fatal. */
  async function countForPoints(b, tx) {
    try {
      const r = await site.syncTrades(b.address, tx);
      b.countedOnce = true;
      const added = r?.added?.points ?? 0;
      if (added > 0 || tx) log(b, `counted for Writ Points: +${added} WP, ${r?.account?.points ?? "?"} WP in all`);
      if (r?.account?.points !== undefined) b.points = r.account.points;
    } catch (err) {
      tellOnce(b, `points-${err?.status ?? "x"}`, `positions not counted for Writ Points: ${reasonOf(err)}`);
    }
  }

  /** Runs one step, naming it on whatever it throws, for the journal. */
  async function step(name, fn) {
    try {
      return await fn();
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      e.step ??= name;
      throw e;
    }
  }

  /** Throws, and stops this process, when another one has taken the lock: it must not send. */
  function mustOwnLock(name) {
    if (lock.owns()) return;
    stop("another process took the lock");
    throw Object.assign(new Error("this process no longer owns the lock; it sends nothing more"), { step: name, lockLost: true });
  }

  /**
   * Signs a transaction, puts it on disk as pending, and only then broadcasts
   * it. A broadcast the node refused clears the record; one that failed without
   * proof (a timeout, a dropped connection) keeps it. Waits for the receipt; past
   * receiptWaitMs it leaves the transaction to the pending record (throwing with
   * `pending` set), and the wallet starts nothing else until resolvePending
   * settles it.
   */
  async function send(b, name, call, extra = {}) {
    if (cfg.dryRun) throw Object.assign(new Error(`dry run: ${name} not sent`), { step: name, wait: 600 });
    mustOwnLock(name);
    const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args ?? [] });
    const prepared = await step(name, () => b.wallet.prepareTransactionRequest({ account: b.account, to: call.address, data }));
    if (b.expectedNonce !== null && prepared.nonce > b.expectedNonce) {
      pause(b, `its next nonce is ${prepared.nonce}, not ${b.expectedNonce}: another process sent from this wallet`);
      throw Object.assign(new Error("another sender on this wallet"), { step: name, paused: true });
    }
    const raw = await step(name, () => b.wallet.signTransaction(prepared));
    const hash = keccak256(raw);
    mustOwnLock(name);
    pending.set(b.address, {
      tx: hash,
      step: name,
      nonce: prepared.nonce,
      sentAt: now(),
      raw,
      deadline: extra.deadline ?? null,
      hold: extra.hold ?? null,
    });
    journal.append({ type: "sent", wallet: b.address, step: name, tx: hash, nonce: prepared.nonce });
    b.expectedNonce = prepared.nonce + 1;
    try {
      await pub.sendRawTransaction({ serializedTransaction: raw });
    } catch (err) {
      const what = broadcastFailure(err);
      if (what === "refused") {
        // The node refused it: nothing is in flight, and its nonce is still free.
        pending.clear(b.address);
        b.expectedNonce = prepared.nonce;
        throw Object.assign(err, { step: name });
      }
      if (what === "uncertain") {
        // It may be out there: the record stays, and the chain will tell.
        throw Object.assign(new Error(`${name} broadcast without an answer (${reasonOf(err)}); the wallet waits for it`), {
          step: name,
          tx: hash,
          pending: true,
        });
      }
    }
    let receipt;
    try {
      receipt = await pub.waitForTransactionReceipt({ hash, timeout: receiptWaitMs, pollingInterval: 700 });
    } catch {
      throw Object.assign(new Error(`${name} not mined within ${Math.round(receiptWaitMs / 1000)}s; the wallet waits for it`), {
        step: name,
        tx: hash,
        pending: true,
      });
    }
    pending.clear(b.address);
    if (receipt.status !== "success") throw Object.assign(new Error(`${name} reverted on chain`), { step: name, tx: hash });
    return receipt;
  }

  /**
   * A write's receipt: the position it opened, journaled; its hold kept until a
   * chain read shows it. A position that has settled already (while the process
   * was down) is journaled as settled too, and never put back among the open.
   */
  async function recordOpened(b, receipt, extra = {}) {
    const ev = eventIn(receipt.logs, "OptionWritten");
    if (!ev) {
      release(b);
      throw Object.assign(new Error("written, but no OptionWritten in the receipt"), { step: "writeOption", tx: receipt.transactionHash });
    }
    if (b.hold !== null) capacity.mined(b.hold, receipt.blockNumber);
    b.hold = null;
    const key = String(ev.id);
    const record = {
      type: "opened",
      wallet: b.address,
      profile: b.profile.name,
      id: key,
      isPut: ev.isPut,
      strikeUsd: Number(ev.strike) / 1e8,
      qtyBtc: Number(ev.qty) / 1e8,
      expiry: Number(ev.expiry),
      friday: extra.friday ?? null,
      premiumUsdc: (Number(ev.premium) / 1e6).toFixed(6),
      collateral: ev.collateral.toString(),
      openTx: receipt.transactionHash,
      openBlock: receipt.blockNumber.toString(),
      ...(extra.recovered ? { recovered: true } : {}),
    };
    if (!journal.positions.get(key)?.openTx) journal.append(record);
    b.lastSide = ev.isPut ? "put" : "call";
    b.closer = false;
    b.failures = 0;
    b.lastError = null;
    log(b, `wrote #${key} ${record.isPut ? "put" : "call"} $${record.strikeUsd} x ${record.qtyBtc} BTC to ${new Date(record.expiry * 1000).toISOString().slice(11, 16)} UTC, premium ${record.premiumUsdc} USDC ${txUrl(receipt.transactionHash)}`);
    // Read the position itself: a write mined while the process was down may have settled since.
    let pos = null;
    try {
      pos = await pub.readContract({ address: ADDR.core, abi: coreAbi, functionName: "getPosition", args: [ev.id] });
    } catch {
      // unreadable now: the next chain read decides
    }
    if (b.settledIds.has(key) || pos?.state === SETTLED) {
      b.open.delete(key);
      b.settledIds.add(key);
      if (pos && journal.positions.get(key)?.state !== "settled") await noteSettled(b, key, pos, journal.positions.get(key));
    } else {
      b.open.set(key, { expiry: ev.expiry, isPut: ev.isPut });
      // A second slot fills soon after, not in the same second.
      b.nextOpenAt = now() + 15_000 + Math.random() * 25_000;
    }
    await countForPoints(b, receipt.transactionHash);
  }

  /** The wallet's pending transaction, settled from the chain if it can be. True when the wallet is free to act. */
  async function resolvePending(b) {
    const p = pending.get(b.address);
    if (!p) return true;
    const receipt = await pub.getTransactionReceipt({ hash: p.tx }).catch(() => null);
    const facts = { receipt };
    if (!receipt) {
      const [latestNonce, tx] = await Promise.all([
        pub.getTransactionCount({ address: b.address, blockTag: "latest" }),
        pub.getTransaction({ hash: p.tx }).catch(() => null),
      ]);
      Object.assign(facts, { latestNonce, tx });
    }
    const verdict = judgePending(p, facts, { nowMs: now(), chainNow });
    const letGo = () => {
      pending.clear(b.address);
      release(b);
    };
    switch (verdict) {
      case "mined":
        pending.clear(b.address);
        if (p.step === "writeOption") await recordOpened(b, receipt, { recovered: true });
        else {
          journal.append({ type: "note", wallet: b.address, note: `${p.step} mined`, tx: p.tx });
          log(b, `${p.step} mined ${txUrl(p.tx)}`);
        }
        return true;
      case "reverted":
        letGo();
        fail(b, p.step, new Error(`${p.step} reverted on chain`), { tx: p.tx });
        backoff(b);
        return true;
      case "dropped":
        letGo();
        b.expectedNonce = p.nonce;
        fail(b, p.step, new Error(`${p.step} was never mined and is given up; its nonce is used again`), { tx: p.tx });
        return true;
      case "replaced":
        letGo();
        pause(b, `another transaction used nonce ${p.nonce} of this wallet, so its ${p.step} ${p.tx} can never be mined: another process sent from it`);
        return false;
      case "rebroadcast":
        mustOwnLock(p.step);
        await pub.sendRawTransaction({ serializedTransaction: p.raw }).catch(() => undefined);
        pending.set(b.address, { ...p, rebroadcastAt: now() });
        log(b, `the node lost its ${p.step}; sent it again ${txUrl(p.tx)}`);
        break;
      default:
        break;
    }
    b.state = `waiting for its ${p.step} transaction ${short(p.tx)}`;
    return false;
  }

  async function claim(b, which) {
    const token = which === "usdc" ? ADDR.usdc : ADDR.btc;
    const call = { address: token, abi: tokenAbi, functionName: "faucet", args: [] };
    await step(`faucet ${which}`, () => pub.simulateContract({ account: b.account, ...call }));
    const receipt = await send(b, `faucet ${which}`, call);
    journal.append({ type: "note", wallet: b.address, note: `claimed test ${which.toUpperCase()} from the faucet`, tx: receipt.transactionHash });
    log(b, `claimed test ${which.toUpperCase()} ${txUrl(receipt.transactionHash)}`);
  }

  async function approve(b, which) {
    const token = which === "usdc" ? ADDR.usdc : ADDR.btc;
    const call = { address: token, abi: tokenAbi, functionName: "approve", args: [ADDR.core, maxUint256] };
    await step(`approve ${which}`, () => pub.simulateContract({ account: b.account, ...call }));
    const receipt = await send(b, `approve ${which}`, call);
    journal.append({ type: "note", wallet: b.address, note: `approved ${which.toUpperCase()} for the market`, tx: receipt.transactionHash });
    log(b, `approved ${which.toUpperCase()} ${txUrl(receipt.transactionHash)}`);
  }

  /** The terms of the next position: side, expiry, strike and size, within the beta's limits. */
  function terms(b, side, limits) {
    const nowS = Math.max(chainNow, Math.floor(now() / 1000));
    const friday = b.profile.friday && Math.random() < b.profile.friday;
    const expiry = friday
      ? pickFriday(market.expiries ?? [], { now: nowS, minTenor })
      : pickShortExpiry(b.profile, { now: nowS, minTenor, align: cfg.align });
    if (!expiry) return null;
    const strikeUsd = pickStrike(side, market.spot.usd, { short: !friday, ladder: market[side]?.strikes, leadSec: expiry - nowS, closer: b.closer });
    if (!strikeUsd) return null;
    const qtyBtc = pickQty(strikeUsd, { maxQtyBtc: limits.maxQtyBtc, minNotionalUsdc });
    if (!qtyBtc) return null;
    const strike = BigInt(strikeUsd) * 100_000_000n;
    const qty = BigInt(Math.round(qtyBtc * 1e8));
    const collateral = side === "put" ? notionalUsdc(strike, qty) : qty;
    return { side, isPut: side === "put", expiry, strikeUsd, qtyBtc, strike, qty, collateral, friday };
  }

  /** Has the quote what was asked? Nothing else is sent. */
  function checkQuote(b, t, got) {
    const q = got?.quote;
    const same =
      q &&
      q.writer?.toLowerCase() === b.address.toLowerCase() &&
      q.maker?.toLowerCase() === ADDR.maker.toLowerCase() &&
      q.isPut === t.isPut &&
      BigInt(q.strike) === t.strike &&
      BigInt(q.qty) === t.qty &&
      BigInt(q.expiry) === BigInt(t.expiry) &&
      BigInt(q.premium) > 0n &&
      BigInt(q.quoteDeadline) > BigInt(chainNow + 5) &&
      /^0x[0-9a-fA-F]+$/.test(got.signature ?? "");
    if (!same) throw new Error(`the quote does not match the request: ${JSON.stringify(q)}`);
    return {
      writer: q.writer,
      maker: q.maker,
      isPut: q.isPut,
      strike: BigInt(q.strike),
      qty: BigInt(q.qty),
      expiry: BigInt(q.expiry),
      premium: BigInt(q.premium),
      quoteDeadline: BigInt(q.quoteDeadline),
      nonce: BigInt(q.nonce),
    };
  }

  async function openOne(b) {
    // ---- the session and the server's limits for this wallet
    if (!site.hasSession(b.address)) await step("sign-in", () => signIn(b));
    let beta = await step("beta status", () => betaOf(b));
    if (beta.state !== "eligible") {
      if (beta.state === "closed") {
        b.state = "held: the beta is closed to new positions";
        b.retryAt = now() + 5 * 60_000;
        return;
      }
      if (beta.state === "signin") {
        site.dropSession(b.address);
        await step("sign-in", () => signIn(b));
        beta = await step("beta status", () => betaOf(b));
      }
      if (beta.state !== "eligible") {
        throw Object.assign(new Error(`the server answers "${beta.state}": is this wallet in INTERNAL_WRITERS?`), { wait: 600 });
      }
    }
    // As Early access does when it opens: positions from before this run count for Writ Points.
    if (!b.countedOnce) await countForPoints(b);
    const limits = beta.limits ?? { maxQtyBtc: 0.0003, maxOpen: 1 };
    if (b.open.size >= Math.min(b.profile.slots, limits.maxOpen)) {
      b.state = `${b.open.size} open, the server's limit for a wallet (${limits.maxOpen})`;
      b.retryAt = now() + 60_000;
      return;
    }

    // ---- terms, then collateral for them
    const side = pickSide(b.profile, b.lastSide);
    let t = terms(b, side, limits);
    if (!t) throw Object.assign(new Error("no listed terms fit the beta's limits right now"), { wait: 120 });
    const switchable = b.profile.side === "alternate" || b.profile.side === "random";
    const enough = (x) => (x.isPut ? b.bal.usdc : b.bal.btc) >= x.collateral;
    const approved = (x) => (x.isPut ? b.bal.allowUsdc : b.bal.allowBtc) >= x.collateral;
    if (!enough(t)) {
      const which = t.isPut ? "usdc" : "btc";
      const wait = t.isPut ? b.bal.waitUsdc : b.bal.waitBtc;
      if (wait === 0n) {
        await claim(b, which);
        return; // the next tick reads the new balance
      }
      const other = switchable ? terms(b, side === "put" ? "call" : "put", limits) : null;
      if (other && enough(other)) t = other;
      else {
        b.state = `waiting for the ${which.toUpperCase()} faucet`;
        tellOnce(b, `faucet-${which}-${Math.floor(now() / 3_600_000)}`, `not enough test ${which.toUpperCase()}; the faucet opens again in ${Math.ceil(Number(wait) / 60)} minutes`);
        b.retryAt = now() + Number(wait) * 1000 + 30_000;
        return;
      }
    }
    if (!approved(t)) {
      await approve(b, t.isPut ? "usdc" : "btc");
      return;
    }

    // ---- room in the maker's book, shared with every other wallet, taken before the quote
    let need = makerNeed(t, maker?.maxPremiumPerBtc ?? 0n);
    let room = capacity.take(b.address, need);
    if (!room.ok && switchable) {
      const other = terms(b, t.isPut ? "call" : "put", limits);
      if (other && enough(other) && approved(other)) {
        const otherNeed = makerNeed(other, maker?.maxPremiumPerBtc ?? 0n);
        const otherRoom = capacity.take(b.address, otherNeed);
        if (otherRoom.ok) {
          // The position written is the other side's: its need is what is held, and what the record keeps.
          t = other;
          need = otherNeed;
          room = otherRoom;
        }
      }
    }
    if (!room.ok) {
      b.state = `held: ${room.why}`;
      b.retryAt = now() + 60_000;
      return;
    }
    b.hold = room.id;

    try {
      // ---- a firm quote through the site, checked, then written by the wallet itself
      const got = await step("quote", async () => {
        try {
          return await site.rfq(b.address, t);
        } catch (err) {
          if (!(err instanceof SiteError && err.status === 401)) throw err;
          // The session ran out or the site's secret changed: sign in again, once.
          site.dropSession(b.address);
          await signIn(b);
          return site.rfq(b.address, t);
        }
      });
      const quote = await step("check quote", () => checkQuote(b, t, got));
      if (cfg.dryRun) {
        log(b, `dry run: quoted ${t.side} $${t.strikeUsd} x ${t.qtyBtc} BTC to ${new Date(t.expiry * 1000).toISOString().slice(11, 16)} UTC, premium ${Number(quote.premium) / 1e6} USDC`);
        release(b);
        b.nextOpenAt = now() + 10 * 60_000;
        return;
      }
      const call = { address: ADDR.core, abi: coreAbi, functionName: "writeOption", args: [quote, got.signature] };
      await step("simulate writeOption", () => pub.simulateContract({ account: b.account, ...call }));
      const receipt = await send(b, "writeOption", call, {
        deadline: Number(quote.quoteDeadline),
        hold: { usdc: need.usdc.toString(), btc: need.btc.toString() },
      });
      await recordOpened(b, receipt, { friday: t.friday });
    } catch (err) {
      // In flight: the hold stays with the pending record. Anything else wrote no position.
      if (!err.pending) release(b);
      throw err;
    }
  }

  async function act(b) {
    if (b.busy || stopping) return;
    if (b.paused) {
      b.state = `paused: ${b.paused}`;
      return;
    }
    if (!b.bal) return;
    b.busy = true;
    try {
      // Nothing new while the last transaction is not settled one way or the other.
      if (!(await resolvePending(b))) return;
      if (b.paused || stopping) return;
      const t = now();
      if (b.bal.eth < MIN_GAS_WEI) {
        b.state = "needs GIWA Sepolia ETH for gas";
        tellOnce(b, "gas", "needs GIWA Sepolia ETH for gas before it can write");
        return;
      }
      if (b.bal.eth < LOW_GAS_WEI) tellOnce(b, "lowgas", `gas is running low: ${fmtEth(b.bal.eth)} ETH`);
      if (b.open.size >= b.profile.slots) {
        const next = Math.min(...[...b.open.values()].map((p) => Number(p.expiry)));
        b.state = next * 1000 < t ? "expired, waiting for the keeper" : `${b.open.size} open, the next expires ${new Date(next * 1000).toISOString().slice(11, 16)} UTC`;
        return;
      }
      if (holdReason) {
        b.state = `held: ${holdReason}`;
        return;
      }
      if (t < b.retryAt) return;
      if (t < b.nextOpenAt) {
        b.state = `resting until ${new Date(b.nextOpenAt).toISOString().slice(11, 19)} UTC`;
        return;
      }
      b.state = "writing";
      await openOne(b);
      if (b.state === "writing") b.state = "ok";
    } catch (err) {
      if (err.paused || err.lockLost) return;
      if (err.pending) {
        journal.append({ type: "note", wallet: b.address, note: err.message, tx: err.tx });
        log(b, `${err.message} ${txUrl(err.tx)}`);
        b.state = `waiting for its ${err.step} transaction ${short(err.tx)}`;
        return;
      }
      const wait =
        err.wait ??
        (err instanceof SiteError
          ? err.status === 409
            ? 90 // the wallet's limit or the maker's book: a settlement frees it
            : err.status === 429
              ? 60
              : err.status === 503
                ? 30 // limits unavailable, e.g. just after the site restarted
                : err.status === 422
                  ? 45 // the maker would not quote these terms; the next try draws others
                  : undefined
          : undefined);
      // The maker prices a strike this far out at nothing: the next one sits nearer spot.
      if (err instanceof SiteError && /rounds to zero/i.test(err.message)) b.closer = true;
      fail(b, err.step ?? "write", err, err.tx ? { tx: err.tx } : {});
      backoff(b, wait);
      b.state = `retrying at ${new Date(b.retryAt).toISOString().slice(11, 19)} UTC`;
    } finally {
      b.busy = false;
    }
  }

  /** One tick: read the chain, then let each wallet act, four at a time. */
  async function tick() {
    if (stopping) return;
    try {
      if (!lock.owns()) {
        stop("another process took the lock");
        return;
      }
      const [block] = await Promise.all([pub.getBlock(), refreshMarket()]);
      chainNow = Number(block.timestamp);
      await sync();
      holdReason = market?.limits?.paused ? "the market is paused" : maker && !maker.active ? "the maker is not quoting" : null;
      for (let i = 0; i < bots.length && !stopping; i += 4) await Promise.all(bots.slice(i, i + 4).map(act));
    } catch (err) {
      log(null, `tick failed: ${reasonOf(err)}`);
    }
  }

  function snapshot() {
    const t = now();
    const mine = new Set(bots.map((b) => b.address));
    const positions = [...journal.positions.values()].filter((p) => mine.has(p.wallet)).sort((a, b) => Number(b.id) - Number(a.id));
    const dayAgo = t - 86_400_000;
    return {
      at: new Date(t).toISOString(),
      site: cfg.site,
      rpc: cfg.rpc,
      chainNow,
      pausedReason: stopping ? `stopped: ${stopReason}` : holdReason,
      market: market ? { spot: market.spot?.usd } : null,
      capacity: capacity.summary(),
      reserve: { usdc: cfg.reserveUsdc, btc: cfg.reserveBtc },
      totals: {
        wallets: bots.length,
        open: bots.reduce((n, b) => n + b.open.size, 0),
        written: positions.length,
        settled: positions.filter((p) => p.state === "settled").length,
        assigned: positions.filter((p) => p.assigned).length,
        errors24h: journal.errors.filter((e) => Date.parse(e.t) > dayAgo).length,
      },
      wallets: bots.map((b) => ({
        address: b.address,
        profile: b.profile.name,
        slots: b.profile.slots,
        serverMaxOpen: b.beta?.value?.limits?.maxOpen ?? null,
        points: b.points ?? null,
        eth: b.bal ? fmtEth(b.bal.eth) : "?",
        usdc: b.bal ? fmtUsdc(b.bal.usdc) : "?",
        btc: b.bal ? fmtBtc(b.bal.btc) : "?",
        open: [...b.open.keys()],
        pending: pending.get(b.address)?.tx ?? null,
        state: b.state,
        lastError: b.lastError,
      })),
      positions: positions.slice(0, 200),
      errors: journal.errors.filter((e) => mine.has(e.wallet)).slice(-100).reverse(),
    };
  }

  return {
    bots,
    tick,
    snapshot,
    stop,
    get stopping() {
      return stopping;
    },
    get stopReason() {
      return stopReason;
    },
    busy: () => bots.some((b) => b.busy),
  };
}
