/**
 * Reference team maker: an ordinary API client with its own balance and its
 * own session key. Quotes up to 2 levels a side around the matcher's mark
 * within the account's open-order limit (near-spot level 1 first; see
 * plan.ts), pulls its quotes on a series whose mark is not valid, and keeps
 * the P1 demo series on fixed, never-refreshed quotes. It cancels only its
 * own orders, one by one.
 *
 * It survives a matcher restart and the end of its API login: a token the
 * matcher no longer accepts is replaced by a new login signed with the same
 * session key, and the call is repeated. The session key itself is renewed
 * on chain when less than a day is left (a failed renewal is logged and the
 * key used while it lasts). A revoked key stops quoting until the owner
 * removes the session file and restarts the maker; a revoke is never undone
 * here.
 *
 *   node src/maker.ts            quote all series
 *   node src/maker.ts --p1-only  only the fixed P1 quotes
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../../matcher/shared/abi.ts";
import {
  CHAIN_ID,
  ORDER_TYPES,
  TIF,
  USDC,
  eip712Domain,
  loginMessage,
  orderToJson,
  type Address,
  type Hex,
  type Order,
} from "../../matcher/shared/orders.ts";
import { OrderJournal, ownership, parseAdoptList } from "./journal.ts";
import { GapLog, RetryBook, collateralLine, ladderBudget, plan, statusReport, tagFor, type OpenOrder, type Ticker } from "./plan.ts";

const here = dirname(fileURLToPath(import.meta.url));
const depFile = process.env.DEPLOYMENT_FILE ?? resolve(here, "../../matcher/.local/deployment.json");
const dep = existsSync(depFile) ? JSON.parse(readFileSync(depFile, "utf8")) : {};
const RPC = process.env.RPC_URL ?? dep.rpcUrl ?? "http://127.0.0.1:8545";
const MATCHER = process.env.MATCHER_URL ?? "http://127.0.0.1:8790";
const clearing = (process.env.CLEARING_ADDRESS ?? dep.clearing) as Address;
const token = (process.env.TOKEN_ADDRESS ?? dep.token) as Address;
const mainKey = (process.env.MAKER_PRIVATE_KEY ?? dep.makerKey) as Hex;
const p1Only = process.argv.includes("--p1-only");
const DEPOSIT = 500_000n * USDC;
const INTERVAL_MS = Number(process.env.MAKER_INTERVAL_MS || 5_000);
const SESSION_DAYS = 6;
// Quotes stay on the book while a call hangs, so a call that gets no answer ends
// and the next round starts over from what the matcher shows.
const RPC_TIMEOUT_MS = Number(process.env.MAKER_RPC_TIMEOUT_MS || 15_000);

const chain = { id: CHAIN_ID, name: "GIWA Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pub = createPublicClient({ chain, transport: http(RPC) });
const main = privateKeyToAccount(mainKey);
const wallet = createWalletClient({ account: main, chain, transport: http(RPC) });

const sessionFile = process.env.MAKER_SESSION_FILE ? resolve(process.env.MAKER_SESSION_FILE) : resolve(here, "../.local/session.json");
function loadSessionKey(): Hex {
  if (existsSync(sessionFile)) {
    const s = JSON.parse(readFileSync(sessionFile, "utf8"));
    if (s.clearing === clearing) return s.key;
  }
  const key = generatePrivateKey();
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ clearing, key }));
  return key;
}
const session = privateKeyToAccount(loadSessionKey());

// The maker's own orders: those its journal recorded before sending them
// (next to the session file, so on the same volume), and old ones the
// operator lists in MAKER_ADOPT_NONCES. Every other order on the account is
// left alone.
const journal = new OrderJournal(
  process.env.MAKER_ORDER_JOURNAL ? resolve(process.env.MAKER_ORDER_JOURNAL) : resolve(dirname(sessionFile), "orders.jsonl"),
  main.address,
);
const adopt = parseAdoptList(process.env.MAKER_ADOPT_NONCES);
const owns = ownership(journal, adopt);

/** A JSON-RPC error answer from the matcher, with its code. */
class RpcFailure extends Error {
  code: number;
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`);
    this.code = code;
  }
}
const LOGIN_REQUIRED = -32001;

async function rpc(method: string, params: unknown = {}, auth?: string) {
  const res = await fetch(MATCHER, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  const body = (await res.json()) as any;
  if (body.error) throw new RpcFailure(method, Number(body.error.code), String(body.error.message));
  return body.result;
}

const c = { address: clearing, abi: clearingAbi } as const;

/**
 * Deposit the maker's inventory once, as much of it as the wallet holds.
 * Returns true when there is nothing more to do. Quoting does not wait for it:
 * the matcher checks every order against the balance anyway.
 */
async function fund(): Promise<boolean> {
  const bal = (await pub.readContract({ ...c, functionName: "balance", args: [main.address] })) as bigint;
  if (bal >= DEPOSIT / 2n) return true;
  const inWallet = (await pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [main.address] })) as bigint;
  const amount = inWallet < DEPOSIT ? inWallet : DEPOSIT;
  if (amount === 0n) {
    console.error(`[maker] no tUSDC in the wallet to deposit; quoting with the clearing balance (${bal / USDC} tUSDC)`);
    return true;
  }
  await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: token, abi: tokenAbi, functionName: "approve", args: [clearing, amount] }) });
  await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ ...c, functionName: "deposit", args: [amount] }) });
  console.log(`[maker] deposited ${amount / USDC} tUSDC`);
  return true;
}

/**
 * The session key stays authorized: renewed on chain when less than a day is
 * left. If the renewal fails (no gas, RPC down) while the key still works,
 * that is logged and the key is used until it ends; the next login tries
 * again.
 */
async function ensureSession() {
  const [exp, revoked] = (await pub.readContract({ ...c, functionName: "sessions", args: [main.address, session.address] })) as [bigint, boolean];
  if (revoked) throw new Error(`maker session key was revoked; quoting stopped. Remove ${sessionFile} and restart the maker to authorize a new key`);
  const now = Date.now() / 1000;
  if (Number(exp) >= now + 86_400) return;
  const expiry = BigInt(Math.floor(now) + SESSION_DAYS * 86_400);
  try {
    await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ ...c, functionName: "authorizeSession", args: [session.address, expiry] }) });
    console.log(`[maker] session key authorized until ${new Date(Number(expiry) * 1000).toISOString()}`);
  } catch (err) {
    if (Number(exp) <= now + 60) throw new Error(`session key renewal failed and the key has ended: ${(err as Error).message}`);
    console.error(`[maker] WARNING session key renewal failed; the key ends ${new Date(Number(exp) * 1000).toISOString()}: ${(err as Error).message}`);
  }
}

let login: { token: string; issuedAt: number; expiresAt: number } | null = null;
let loggingIn: Promise<string> | null = null;

async function logIn(): Promise<string> {
  await ensureSession();
  const ts = Date.now();
  const signature = await session.signMessage({ message: loginMessage(main.address, session.address, ts) });
  const r = await rpc("private/login", { account: main.address, signer: session.address, timestamp: ts, signature });
  login = { token: r.token, issuedAt: ts, expiresAt: Number(r.expires_at) };
  console.log(`[maker] logged in until ${new Date(login.expiresAt).toISOString()}`);
  return login.token;
}

/** A token that is still good: renewed a fifth of its life (at most 10 minutes) before it ends. */
async function authToken(): Promise<string> {
  if (login) {
    const margin = Math.min(10 * 60_000, (login.expiresAt - login.issuedAt) / 5);
    if (Date.now() < login.expiresAt - margin) return login.token;
  }
  loggingIn ??= logIn().finally(() => {
    loggingIn = null;
  });
  return loggingIn;
}

/**
 * A private call. If the matcher no longer knows the token (it restarted, or
 * the login ran out), log in again and repeat the call once. The matcher
 * checks the login before anything else, so the first attempt did nothing.
 */
async function priv(method: string, params: unknown = {}) {
  const used = await authToken();
  try {
    return await rpc(method, params, used);
  } catch (err) {
    if (!(err instanceof RpcFailure) || err.code !== LOGIN_REQUIRED) throw err;
    console.log(`[maker] ${method}: login not accepted, logging in again`);
    if (login?.token === used) login = null;
    return rpc(method, params, await authToken());
  }
}

let counter = 0;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_ORDERS = Number(process.env.MAKER_MAX_ORDERS || 100);
const ORDER_MARGIN = Number(process.env.MAKER_ORDER_MARGIN || 4);

/** The account epoch, read from the chain once a round and only when an order is placed. */
let epochThisRound: bigint | null = null;
async function epoch(): Promise<bigint> {
  epochThisRound ??= (await pub.readContract({ address: clearing, abi: clearingAbi, functionName: "epoch", args: [main.address] })) as bigint;
  return epochThisRound;
}

async function place(inst: any, isBuy: boolean, lots: number, price: number, kind: "L1" | "L2" | "P1") {
  // Stay under the matcher's 10 orders per second per account.
  await pause(130);
  const nonce = BigInt(Date.now()) * 1000n + BigInt(counter++ % 1000);
  const tag = tagFor(kind, nonce);
  const order: Order = {
    account: main.address,
    signer: session.address,
    seriesId: BigInt(inst.series_id),
    isBuy,
    lots: BigInt(lots),
    limitPrice: BigInt(Math.max(1, Math.round(price))),
    tif: TIF.GTC,
    reduceOnly: false,
    nonce,
    epoch: await epoch(),
    expiry: BigInt(Math.min(inst.cutoff, Math.floor(Date.now() / 1000) + 86_400)),
  };
  const signature = await session.signTypedData({ domain: eip712Domain(clearing), types: ORDER_TYPES, primaryType: "Order", message: order });
  // Written down before it is sent: an order on the book is the maker's only if the journal has it.
  journal.record(nonce, tag, inst.instrument_name);
  const r = await priv("private/order", { order: orderToJson(order), signature, client_order_id: tag });
  if (r.status === "rejected") {
    console.log(`[maker] rejected ${inst.instrument_name} ${isBuy ? "bid" : "ask"} ${lots}@${order.limitPrice}: ${r.reason}`);
    if (r.reason === "stale_epoch") epochThisRound = null;
    // The key is no longer accepted (expired or revoked): the next login checks it on chain.
    if (r.reason === "session_invalid") {
      login = null;
      throw new Error("session key not accepted; checking it before the next quote");
    }
  }
  return r;
}

/** Cancel one of the maker's own orders by its nonce; never a whole series. */
async function cancelOwn(o: OpenOrder, why: string) {
  const r = await priv("private/cancel", { nonce: o.nonce });
  if (!r?.ok && r?.reason !== "already_filled" && r?.reason !== "already_cancelled") console.log(`[maker] cancel ${o.instrument_name} ${o.direction} ${o.amount_lots}@${o.limit_price} (${why}): ${r?.reason ?? "no answer"}`);
}

const retry = new RetryBook();
const gapLog = new GapLog();
let lastOthers = new Map<string, OpenOrder>();
const iso = (ms: number) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : "?");

/**
 * Name the orders on the account that are not the maker's, once each, and
 * say how each one ended once it is gone. The matcher does not show an
 * order's signed expiry, so the report gives the one bound that holds for
 * every order (the matcher closes all of a series' orders at its cutoff) and,
 * afterwards, the matcher's own record: status, reason and time.
 */
async function reportOthers(open: OpenOrder[], cutoffOf: Map<string, number>) {
  const others = open.filter((o) => !owns(o));
  const now = new Map(others.map((o) => [o.nonce, o] as const));
  const added = others.filter((o) => !lastOthers.has(o.nonce));
  for (const o of added) {
    const cutoff = cutoffOf.get(o.instrument_name);
    console.log(
      `[maker] left alone, not in the maker's records: nonce ${o.nonce} ${o.instrument_name} ${o.direction} ${o.amount_lots}@${o.limit_price}` +
        ` signed by ${o.signed_by}, tag ${o.client_order_id ?? "none"}, created ${iso(Number((o as any).creation_timestamp))},` +
        ` open until ${cutoff ? iso(cutoff * 1000) : "?"} at the latest (series cutoff; the matcher does not show the order's own expiry)`,
    );
  }
  if (added.length) {
    console.log(
      `[maker] ${others.length} open order(s) on the account are not the maker's: they are never cancelled here and count against the order budget.` +
        ` To hand an old maker order over, add its nonce to MAKER_ADOPT_NONCES and restart the maker.`,
    );
  }
  const gone = [...lastOthers.values()].filter((o) => !now.has(o.nonce));
  if (gone.length) {
    const recent = ((await priv("private/get_orders", { limit: 1000 }).catch(() => [])) as any[]) ?? [];
    const byNonce = new Map(recent.map((r) => [String(r.nonce), r]));
    for (const o of gone) {
      const r = byNonce.get(o.nonce);
      console.log(
        r
          ? `[maker] left-alone order nonce ${o.nonce} ${o.instrument_name} ended: ${r.order_status}${r.cancel_reason ? ` (${r.cancel_reason})` : ""} at ${iso(Number(r.last_update_timestamp))}, filled ${r.filled_lots} of ${r.amount_lots} lots`
          : `[maker] left-alone order nonce ${o.nonce} ${o.instrument_name} is no longer open (not among the account's last 1000 orders)`,
      );
    }
  }
  lastOthers = now;
  return { changed: added.length > 0 || gone.length > 0 };
}

/** Log the series that are one-sided or empty, only when that list changes. */
function reportGaps(gaps: string[]) {
  const { added, closed } = gapLog.update(gaps);
  for (const g of added) console.log(`[maker] quote gap ${g}`);
  if (closed.length) console.log(`[maker] quote gaps closed: ${closed.join(", ")}`);
}

const STATUS_MS = Number(process.env.MAKER_STATUS_MS || 10 * 60_000);
let lastStatusAt = 0;

async function quoteAll() {
  epochThisRound = null;
  const instruments = (await rpc("public/get_all_instruments")) as any[];
  const open = (await priv("private/get_open_orders")) as OpenOrder[];
  const now = Math.floor(Date.now() / 1000);
  // P1 demo series: MAKER_P1_SERIES (ids, comma separated) on the preview,
  // the local deployment file otherwise.
  const p1Series: number[] = process.env.MAKER_P1_SERIES
    ? process.env.MAKER_P1_SERIES.split(",").map((x) => Number(x.trim())).filter((x) => Number.isInteger(x))
    : (dep.series ?? []).filter((s: any) => s.role === "p1_demo").map((s: any) => s.id);
  const live = instruments.filter((i) => i.state === "open" && now < i.cutoff - 10);
  const p1 = new Set(live.filter((i) => p1Series.includes(i.series_id)).map((i) => i.instrument_name as string));
  const tickers = new Map<string, Ticker>();
  for (const inst of live) tickers.set(inst.instrument_name, await rpc("public/get_ticker", { instrument_name: inst.instrument_name }));

  for (const inst of live.filter((i) => p1.has(i.instrument_name))) {
    const t = tickers.get(inst.instrument_name) as any;
    // P1: one sell lot near mark, a funded 3-lot bid below; placed once, never refreshed.
    // The maker's orders that are not part of that pair (the normal ladder,
    // from before MAKER_P1_SERIES was set) are cancelled first.
    // Orders on the series that are not the maker's are left alone, and a
    // pair-shaped one of them is taken as the P1 pair: no second pair is placed.
    const here = open.filter((o) => o.instrument_name === inst.instrument_name);
    const p1Pair = (o: OpenOrder) => (o.direction === "sell" && o.amount_lots === 1) || (o.direction === "buy" && o.amount_lots === 3);
    for (const o of here.filter((o) => owns(o) && !p1Pair(o))) await cancelOwn(o, "not a P1 order");
    if (!here.some(p1Pair) && t.mark_status === "ok" && t.band) {
      const ask = Math.max(t.band.floor, Math.round(t.mark_price));
      const bid = Math.max(t.band.floor, Math.round(t.mark_price * 0.9));
      await place(inst, false, 1, ask, "P1");
      await place(inst, true, 3, bid, "P1");
      console.log(`[maker] P1 ${inst.instrument_name}: ask 1 @ ${ask}, bid 3 @ ${bid}`);
    }
  }
  const others = await reportOthers(open, new Map(live.map((i) => [i.instrument_name as string, Number(i.cutoff)])));
  if (p1Only) return;

  const p = plan({
    instruments: live,
    tickers,
    open,
    p1,
    budget: ladderBudget(open, p1, MAX_ORDERS, ORDER_MARGIN, owns),
    retry,
    now: Date.now(),
    owns,
  });
  // What the previous rounds left on the book: on the first round, every
  // MAKER_STATUS_MS, and when an order that is not the maker's comes or goes.
  if (others.changed || Date.now() - lastStatusAt >= STATUS_MS) {
    lastStatusAt = Date.now();
    const lines = statusReport({
      open,
      owns,
      p1,
      near: p.near,
      expiryOf: new Map(live.map((i) => [i.instrument_name as string, Number(i.expiry)])),
      gaps: p.gaps,
      budget: p.budget,
      maxOrders: MAX_ORDERS,
    });
    // Read only here, with the status lines: no extra polling.
    const collateral = await priv("private/get_balance").then(
      (value) => ({ ok: true as const, value }),
      (err) => ({ ok: false as const, error: (err as Error).message }),
    );
    lines.push(collateralLine(collateral));
    for (const l of lines) console.log(`[maker] ${l}`);
  }
  for (const c of p.cancels) await cancelOwn(c.order, c.why);
  let placed = 0;
  for (const x of p.places) {
    const r = await place(x.instrument, x.side === "bid", x.lots, x.price, x.level === 1 ? "L1" : "L2");
    if (r.status === "rejected") {
      retry.fail(x.key, String(r.reason), x.mark, Date.now());
      // The count was off (an order arrived since the read): the rest waits for the next round's count.
      if (r.reason === "too_many_open_orders") break;
    } else {
      retry.ok(x.key);
      placed++;
    }
  }
  if (p.cancels.length || p.places.length) {
    console.log(`[maker] ladder: ${p.used} of ${p.budget} order slots used, placed ${placed} of ${p.places.length}, cancelled ${p.cancels.length}`);
  }
  reportGaps(p.gaps);
}

console.log(`[maker] team maker ${main.address} quoting via session ${session.address}${p1Only ? " (P1 only)" : ""}`);
console.log(
  `[maker] order journal ${journal.file}: ${journal.size} recorded order(s)${journal.skipped ? `, ${journal.skipped} unreadable line(s) dropped` : ""}` +
    `; ${adopt.size} nonce(s) listed in MAKER_ADOPT_NONCES`,
);
// Every step is retried on the next round: the matcher or the RPC may be down
// at start or restart for a while.
let funded = false;
for (;;) {
  if (!funded) funded = await fund().catch((err) => (console.error("[maker] deposit:", (err as Error).message), false));
  try {
    await quoteAll();
  } catch (err) {
    console.error("[maker]", (err as Error).message);
  }
  await pause(INTERVAL_MS);
}
