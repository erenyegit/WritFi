/**
 * Independent maker example: a test wallet that is not the team maker quotes
 * one BTC series through the same public API as everyone else. It joins (or
 * reuses its session), puts a bid and an ask one tick inside the best prices
 * (at the best prices when the spread is too tight, never crossing them),
 * moves its bid by one tick, waits for a fill of its own orders, and cancels
 * the orders it placed, also on Ctrl-C or an error.
 *
 *   MATCHER_URL=https://demo-api.writ.fi RPC_URL=https://sepolia-rpc.giwa.io \
 *   MAKER_PRIVATE_KEY=0x... node maker/examples/independent-maker.ts BTC-20261204-61000-C [--lots 1] [--wait 60] [--keep] [--gas]
 *
 * Joining: by default the wallet signs one gasless session grant (EIP-712)
 * and the matcher's relayer authorizes the session key and, when the faucet
 * is ready, credits test USDC to the trading balance; the wallet needs no ETH.
 * Where the relayer is off, run with --gas: the wallet then pays for
 * authorizeSession, and for the faucet, approve and deposit when its trading
 * balance needs them (GIWA Sepolia ETH).
 *
 * The session key is kept in maker/.local/example-session-<account>.json and
 * reused while it is valid: keep that file between runs. A new key per run
 * soon hits the limits (3 sponsored joins per account and 10 per IP a day,
 * 5 active session keys per account). Orders are signed by the session key;
 * the main key only signs the join. Use a throwaway test key, never one that
 * holds anything.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../../matcher/shared/abi.ts";
import {
  CHAIN_ID,
  ORDER_TYPES,
  SESSION_GRANT_TYPES,
  TIF,
  USDC,
  eip712Domain,
  loginMessage,
  orderToJson,
  type Address,
  type Hex,
  type Order,
} from "../../matcher/shared/orders.ts";

const here = dirname(fileURLToPath(import.meta.url));
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the API

export class RpcFailure extends Error {
  code: number;
  data: unknown;
  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`${method}: ${message}`);
    this.code = code;
    this.data = data;
  }
}

/**
 * The matcher was not reached, or answered without JSON-RPC (a proxy error, a
 * 5xx, a timeout). `notSent`: the connection was never made (refused, no such
 * host), so the request did not leave this machine.
 */
export class TransportError extends Error {
  notSent: boolean;
  constructor(message: string, notSent = false) {
    super(message);
    this.notSent = notSent;
  }
}

/** An order that was not sent: its epoch read or its signature failed, or the run was stopping. */
export class NotSentError extends Error {}

export const LOGIN_REQUIRED = -32001;
const INTERNAL = -32603;

/** One JSON-RPC call to the matcher (HTTP POST; a bearer token for private methods). */
export async function rpc(matcher: string, method: string, params: unknown = {}, token?: string, timeoutMs = 15_000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(matcher, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const code = (err as any)?.cause?.code;
    const notSent = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code);
    throw new TransportError(`${method}: matcher not reached (${(err as Error).name === "TimeoutError" ? "timed out" : code ?? (err as Error).message})`, notSent);
  }
  const body = (await res.json().catch(() => null)) as any;
  if (body?.error) throw new RpcFailure(method, Number(body.error.code), String(body.error.message), body.error.data);
  if (!res.ok || !body || !("result" in body)) throw new TransportError(`${method}: HTTP ${res.status} without a JSON-RPC answer`);
  return body.result;
}

export interface Maker {
  matcher: string;
  clearing: Address;
  token: Address;
  main: PrivateKeyAccount;
  session: PrivateKeyAccount;
  /** API login token (bearer). */
  auth: string;
  /** A new login with the session key (no wallet prompt); updates `auth`. */
  login: () => Promise<string>;
  pub: ReturnType<typeof createPublicClient>;
}

/** The clearing and token contracts come from the matcher's /health. */
async function contracts(matcher: string): Promise<{ clearing: Address; token: Address }> {
  const h = (await (await fetch(`${matcher.replace(/\/$/, "")}/health`)).json()) as any;
  if (!h?.clearing || !h?.token) throw new Error("the matcher's /health did not name the clearing and token contracts");
  return { clearing: h.clearing, token: h.token };
}

function sessionStore(account: Address) {
  const file = resolve(here, `../.local/example-session-${account.toLowerCase()}.json`);
  return {
    load(clearing: Address): Hex | null {
      if (!existsSync(file)) return null;
      const s = JSON.parse(readFileSync(file, "utf8"));
      return s.clearing?.toLowerCase() === clearing.toLowerCase() ? s.key : null;
    },
    save(clearing: Address, key: Hex) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ clearing, key }), { mode: 0o600 });
    },
  };
}

/**
 * Join without gas: the main key signs a SessionGrant, the relayer sends it.
 * claimFaucet credits the faucet amount to the trading balance (once a day).
 */
async function joinGasless(m: Omit<Maker, "auth">, claimFaucet: boolean) {
  const info = await rpc(m.matcher, "public/relay_info", { account: m.main.address });
  if (!info?.enabled) throw new Error("the matcher's gasless relayer is off; run with --gas");
  const now = Math.floor(Date.now() / 1000);
  const grant = {
    account: m.main.address,
    sessionKey: m.session.address,
    sessionExpiry: BigInt(now + Math.min(86_400, info.max_session_ttl_s || 86_400)),
    claimFaucet: claimFaucet && !!info.account?.faucet_ready,
    deadline: BigInt(now + Math.min(1800, Math.max(60, (info.max_deadline_s ?? 3600) - 60))),
    nonce: BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`),
  };
  const signature = await m.main.signTypedData({ domain: eip712Domain(m.clearing), types: SESSION_GRANT_TYPES, primaryType: "SessionGrant", message: grant });
  const json = { ...grant, sessionExpiry: String(grant.sessionExpiry), deadline: String(grant.deadline), nonce: String(grant.nonce) };
  const sent = await rpc(m.matcher, "public/relay_session_grant", { grant: json, signature });
  log(`gasless join sent (${grant.claimFaucet ? "with" : "without"} the test USDC faucet), request ${sent.request_id.slice(0, 10)}…`);
  for (let i = 0; i < 90; i++) {
    const st = await rpc(m.matcher, "public/relay_status", { request_id: sent.request_id });
    if (st.status === "confirmed") return log(`session key active on chain (tx ${st.tx_hash})`);
    if (!["queued", "signed", "broadcast", "dropped"].includes(st.status)) throw new Error(`gasless join ${st.status}: ${st.error ?? ""}`);
    await pause(2_000);
  }
  throw new Error("the gasless join was not confirmed in 3 minutes");
}

/** Join paying gas: faucet (if the wallet has no test USDC), approve, deposit, authorize the session key. */
async function joinWithGas(m: Omit<Maker, "auth">, rpcUrl: string) {
  const chain = { id: CHAIN_ID, name: "GIWA Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
  const w = createWalletClient({ account: m.main, chain, transport: http(rpcUrl) });
  const send = async (what: string, req: any) => {
    const hash = await w.writeContract(req);
    await m.pub.waitForTransactionReceipt({ hash });
    log(`${what} (tx ${hash})`);
  };
  const read = (address: Address, abi: any, functionName: string) => m.pub.readContract({ address, abi, functionName, args: [m.main.address] }) as Promise<bigint>;
  const deposited = await read(m.clearing, clearingAbi, "balance");
  let inWallet = await read(m.token, tokenAbi, "balanceOf");
  if (deposited + inWallet < parseUnits("1000", 6)) {
    // The faucet (on its own or through the gasless join) gives once per cooldown.
    const wait = await read(m.token, tokenAbi, "faucetCooldown");
    if (wait === 0n) {
      await send("faucet: test USDC to the wallet", { address: m.token, abi: tokenAbi, functionName: "faucet" });
      inWallet = await read(m.token, tokenAbi, "balanceOf");
    } else log(`the faucet is ready again in ${wait} s; joining with the ${deposited / USDC} tUSDC already deposited`);
  }
  if (inWallet > 0n) {
    await send(`approve ${inWallet / USDC} tUSDC`, { address: m.token, abi: tokenAbi, functionName: "approve", args: [m.clearing, inWallet] });
    await send(`deposit ${inWallet / USDC} tUSDC`, { address: m.clearing, abi: clearingAbi, functionName: "deposit", args: [inWallet] });
  }
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 86_400);
  await send("authorize the session key for 24 h", { address: m.clearing, abi: clearingAbi, functionName: "authorizeSession", args: [m.session.address, expiry] });
}

/** A logged-in maker: its session key is valid on chain (joined if needed) and the API has issued a token. */
export async function connect(opts: { matcher: string; rpcUrl: string; mainKey: Hex; gas?: boolean }): Promise<Maker> {
  const { clearing, token } = await contracts(opts.matcher);
  const main = privateKeyToAccount(opts.mainKey);
  const store = sessionStore(main.address);
  const pub = createPublicClient({ transport: http(opts.rpcUrl) });
  const c = { address: clearing, abi: clearingAbi } as const;
  let key = store.load(clearing);
  let session = privateKeyToAccount(key ?? generatePrivateKey());
  const [exp, revoked] = key
    ? ((await pub.readContract({ ...c, functionName: "sessions", args: [main.address, session.address] })) as [bigint, boolean])
    : [0n, false];
  const base = { matcher: opts.matcher, clearing, token, main, session, pub };
  if (revoked || Number(exp) < Date.now() / 1000 + 600) {
    // A saved key that is not revoked is used again: it may be waiting for a join
    // that was not confirmed in time, and each new key takes one of the 5 slots.
    if (!key || revoked) key = generatePrivateKey();
    session = privateKeyToAccount(key);
    base.session = session;
    // Saved before the join is sent: one that lands after this run gave up is not lost.
    store.save(clearing, key);
    const balance = (await pub.readContract({ ...c, functionName: "balance", args: [main.address] })) as bigint;
    if (opts.gas) await joinWithGas(base, opts.rpcUrl);
    else await joinGasless(base, balance < parseUnits("1000", 6));
  } else log(`reusing the session key until ${new Date(Number(exp) * 1000).toISOString()}`);
  const m = { ...base, auth: "", login: async () => "" } as Maker;
  m.login = async () => {
    const ts = Date.now();
    const signature = await m.session.signMessage({ message: loginMessage(m.main.address, m.session.address, ts) });
    const r = await rpc(m.matcher, "private/login", { account: m.main.address, signer: m.session.address, timestamp: ts, signature });
    m.auth = r.token;
    return m.auth;
  };
  await m.login();
  return m;
}

let counter = 0;
/** A fresh order nonce (milliseconds x 1000 plus a counter). */
export const newNonce = () => BigInt(Date.now()) * 1000n + BigInt(counter++ % 1000);
/** The matcher's id for an order: the account, lowercased, and the nonce. */
export const orderIdOf = (account: Address, nonce: bigint | string) => `${account.toLowerCase()}:${nonce}`;

/**
 * A limit order signed by the session key. Returns the matcher's answer
 * (status, fills) and the nonce to cancel it by. `send` is asked right before
 * the request goes out; when it says no, nothing is sent (NotSentError), and
 * so is a failure before that point.
 */
export async function place(
  m: Maker,
  inst: any,
  side: "buy" | "sell",
  lots: number,
  price: number,
  tif: "gtc" | "ioc" = "gtc",
  nonce = newNonce(),
  send: () => boolean = () => true,
) {
  let epoch: bigint;
  try {
    epoch = (await m.pub.readContract({ address: m.clearing, abi: clearingAbi, functionName: "epoch", args: [m.main.address] })) as bigint;
  } catch (err) {
    throw new NotSentError(`the epoch read failed, nothing was sent: ${(err as Error).message}`);
  }
  const order: Order = {
    account: m.main.address,
    signer: m.session.address,
    seriesId: BigInt(inst.series_id),
    isBuy: side === "buy",
    lots: BigInt(lots),
    limitPrice: BigInt(price),
    tif: tif === "gtc" ? TIF.GTC : TIF.IOC,
    reduceOnly: false,
    nonce,
    epoch,
    expiry: BigInt(Math.min(inst.cutoff, Math.floor(Date.now() / 1000) + 86_400)),
  };
  const signature = await m.session.signTypedData({ domain: eip712Domain(m.clearing), types: ORDER_TYPES, primaryType: "Order", message: order });
  if (!send()) throw new NotSentError("stopping: the order was not sent");
  const r = await rpc(m.matcher, "private/order", { order: orderToJson(order), signature }, m.auth);
  return { ...r, nonce: String(order.nonce) };
}

export const cancel = (m: Maker, nonce: string) => rpc(m.matcher, "private/cancel", { nonce }, m.auth);
export const cancelAll = (m: Maker, instrument: string) => rpc(m.matcher, "private/cancel_all", { instrument_name: instrument }, m.auth);

// ---------------------------------------------------------------- cleanup

/** One order this run sent (it is recorded before it is sent). */
export interface RunOrder {
  side: string;
  price: number;
  nonce: string;
  orderId: string;
  /** The matcher answered its private/order. Until then its request may still be on its way. */
  answered?: boolean;
}

/**
 * This run's orders. An order is added before its request goes out, so one
 * whose answer is lost is still cancelled; it leaves only on a definite
 * answer (rejected, or confirmed closed). `all` keeps every order sent, for
 * the fills. Once `stopping` is set nothing new is placed.
 */
export class RunBook {
  orders: RunOrder[] = [];
  all: RunOrder[] = [];
  stopping = false;
  /** What cleanup has heard about an order so far, for the second signal's list. */
  notes = new Map<RunOrder, string>();
  private inflight = new Set<Promise<unknown>>();
  add(o: RunOrder) {
    this.orders = [...this.orders, o];
    this.all.push(o);
  }
  /** A new array each time: a loop over the old one is not disturbed. */
  drop(o: RunOrder) {
    this.orders = this.orders.filter((x) => x !== o);
  }
  async track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    try {
      return await p;
    } finally {
      this.inflight.delete(p);
    }
  }
  /** Every request still on its way has an answer (or failed). */
  settled() {
    return Promise.allSettled([...this.inflight]).then(() => undefined);
  }
}

export interface CleanupResult {
  /** Cancelled by this cleanup. */
  cancelled: RunOrder[];
  /** Not open when cleanup reached it: filled, cancelled or expired before, or gone at the final check although the cancel's answer was lost. */
  closed: { order: RunOrder; reason: string }[];
  /** Still open, or not known to be closed: these may still trade. */
  failed: { order: RunOrder; error: string }[];
  /** Set when the final read of the open orders did not happen; the cancel answers stand then. */
  checkError?: string;
}

/** Cleanup's budget: a few tries per call, short calls, and one deadline for all of it. */
export const CLEANUP = { tries: 4, baseMs: 500, timeoutMs: 5_000, budgetMs: 25_000 };
type Budget = { tries: number; baseMs: number; timeoutMs: number; deadline: number; onRetry?: (line: string) => void };

/** Worth trying again: the matcher not reached, a 5xx/429 or non-JSON answer, an internal error, or a login that ended. */
export const retryable = (err: unknown) => err instanceof TransportError || (err instanceof RpcFailure && (err.code === LOGIN_REQUIRED || err.code === INTERNAL));

/**
 * A private call tried up to `tries` times with backoff (baseMs, doubling, at
 * most 8 s), each try at most timeoutMs, none started after the deadline. A
 * login that ended is renewed with the session key first. Every retry is
 * announced through onRetry.
 */
export async function privRetry(m: Maker, method: string, params: unknown, b: Budget): Promise<any> {
  let last: unknown = new TransportError(`${method}: cleanup ran out of time before trying it`);
  for (let i = 1; i <= b.tries; i++) {
    const left = b.deadline - Date.now();
    if (left <= 0) break;
    try {
      return await rpc(m.matcher, method, params, m.auth, Math.max(50, Math.min(b.timeoutMs, left)));
    } catch (err) {
      last = err;
      if (!retryable(err) || i === b.tries) break;
      const wait = Math.max(0, Math.min(8_000, b.baseMs * 2 ** (i - 1), b.deadline - Date.now()));
      if (wait <= 0) break;
      b.onRetry?.(`${(err as Error).message}; try ${i + 1} of ${b.tries} in ${(wait / 1000).toFixed(1)} s`);
      if (err instanceof RpcFailure && err.code === LOGIN_REQUIRED)
        await Promise.race([m.login().catch(() => undefined), pause(Math.max(0, Math.min(b.timeoutMs, b.deadline - Date.now())))]);
      await pause(wait);
    }
  }
  throw last;
}

const openIds = async (m: Maker, b: Budget) => new Set(((await privRetry(m, "private/get_open_orders", {}, b)) as any[]).map((o) => String(o.order_id)));

/**
 * Cancel this run's orders and nothing else: each by its nonce (repeating a
 * cancel is safe: a closed order answers already_*), every call retried
 * within one budget, then one more read of the open orders to confirm. An
 * order the final read still shows open, or that could not be confirmed
 * closed, is in `failed`. `onDone` is told about each order known closed.
 */
export async function cancelRunOrders(
  m: Maker,
  orders: RunOrder[],
  opts: { tries: number; baseMs: number; timeoutMs: number; budgetMs: number } = CLEANUP,
  hooks: { onRetry?: (line: string) => void; onDone?: (o: RunOrder) => void; onNote?: (o: RunOrder, note: string) => void } = {},
): Promise<CleanupResult> {
  const mine = [...orders];
  const b: Budget = { ...opts, deadline: Date.now() + opts.budgetMs, onRetry: hooks.onRetry };
  const out: CleanupResult = { cancelled: [], closed: [], failed: [] };
  const errors = new Map<RunOrder, string>();
  const unknown = new Set<RunOrder>();
  for (const o of mine) {
    try {
      const r = await privRetry(m, "private/cancel", { nonce: o.nonce }, b);
      if (r?.ok) {
        out.cancelled.push(o);
        hooks.onNote?.(o, "cancel answered ok, final check pending");
      } else if (typeof r?.reason === "string" && r.reason.startsWith("already_")) {
        out.closed.push({ order: o, reason: r.reason });
        hooks.onNote?.(o, `${r.reason}, final check pending`);
      } else if (r?.reason === "unknown_order") {
        unknown.add(o);
        hooks.onNote?.(o, "the matcher has not seen it yet");
      } else errors.set(o, `cancel answered ${r?.reason ?? JSON.stringify(r)}`);
    } catch (err) {
      errors.set(o, (err as Error).message);
      hooks.onNote?.(o, `cancel failed: ${(err as Error).message}`);
    }
  }
  // The last word: the matcher's own list of open orders. Without it, a
  // cancel the matcher answered ok stands, and one that failed counts as open.
  // An order the matcher did not know is never proof of anything: a cancel of
  // an unknown nonce leaves nothing behind, so a place request still on its
  // way is booked when it arrives. It is reported, whatever the final read.
  let after: Set<string> | null = null;
  try {
    after = await openIds(m, b);
  } catch (err) {
    out.checkError = (err as Error).message;
  }
  for (const o of mine) {
    if (unknown.has(o)) {
      out.failed.push({
        order: o,
        error: o.answered
          ? "the matcher booked it but did not know it at the cancel (unknown_order)"
          : "the matcher had not seen it at the cancel; its request may still arrive and be booked: cancel this nonce later",
      });
      continue;
    }
    const stillOpen = after ? after.has(o.orderId) : errors.has(o);
    if (!stillOpen) {
      // Gone at the final check although no cancel answer said so: it closed (the answer was lost).
      if (errors.has(o)) out.closed.push({ order: o, reason: `not open at the final check (the cancel's answer was lost: ${errors.get(o)})` });
      hooks.onDone?.(o);
      continue;
    }
    out.cancelled = out.cancelled.filter((c) => c !== o);
    out.closed = out.closed.filter((c) => c.order !== o);
    out.failed.push({ order: o, error: errors.get(o) ?? "still open after the cancel" });
  }
  return out;
}

/**
 * The run's cleanup, once, however often it is asked for: no new orders, up
 * to waitMs for a request still on its way to get its answer, then
 * cancelRunOrders and the report. It never throws; it resolves to true when
 * no order of the run may still be open.
 */
export function makeCleanup(
  m: Maker,
  book: RunBook,
  o: { keep?: boolean; waitMs?: number; budget?: typeof CLEANUP; log: (s: string) => void; shout: (s: string) => void },
): () => Promise<boolean> {
  let cleaning: Promise<boolean> | null = null;
  return () =>
    (cleaning ??= (async () => {
      book.stopping = true;
      if (o.keep) return true;
      await Promise.race([book.settled(), pause(o.waitMs ?? 6_000)]);
      const res = await cancelRunOrders(m, book.orders, o.budget ?? CLEANUP, {
        onRetry: (l) => o.log(`cleanup: ${l}`),
        onDone: (x) => book.drop(x),
        onNote: (x, n) => book.notes.set(x, n),
      });
      const rep = cleanupReport(res);
      for (const line of rep.lines) (rep.ok ? o.log : o.shout)(line);
      return rep.ok;
    })().catch((err) => {
      o.shout(`cleanup failed: ${(err as Error).message}`);
      return false;
    }));
}

/** SIGINT and SIGTERM, every time (not once: a second one must reach the guard). */
export function installSignals(proc: { on(sig: string, fn: () => void): unknown }, onSignal: (sig: string) => void) {
  for (const sig of ["SIGINT", "SIGTERM"]) proc.on(sig, () => onSignal(sig));
}

/** The run's exit code: 1 after an error or when an order of the run may still be open. */
export const exitCodeFor = (errored: boolean, cleanupOk: boolean) => (errored || !cleanupOk ? 1 : 0);

/** What cleanup did, as lines to print; ok is false when an order of this run may still be open. */
export function cleanupReport(r: CleanupResult): { ok: boolean; lines: string[] } {
  const lines = [`cleanup: cancelled ${r.cancelled.length} order(s) of this run${r.closed.length ? `, ${r.closed.length} were already closed` : ""}`];
  for (const c of r.closed) lines.push(`  already closed: ${c.order.side} @ ${c.order.price} (nonce ${c.order.nonce}): ${c.reason}`);
  if (r.checkError) lines.push(`  the final check of the open orders did not happen (${r.checkError}); the cancel answers above stand`);
  for (const f of r.failed) lines.push(`  NOT CANCELLED, may still trade: ${f.order.side} @ ${f.order.price} (order ${f.order.orderId}, nonce ${f.order.nonce}): ${f.error}`);
  if (r.failed.length) lines.push(`  cancel them by nonce (private/cancel), or all of this account's orders on the series (private/cancel_all), or in the terminal's Open orders`);
  return { ok: r.failed.length === 0, lines };
}

/**
 * The signal handler: the first SIGINT/SIGTERM stops new orders and runs the
 * cleanup, then exits 130 (all closed) or 1; another signal stops at once,
 * lists this run's orders not known closed, and exits 1.
 */
export function signalGuard(o: { book: RunBook; cleanup: () => Promise<boolean>; exit: (code: number) => void; say: (s: string) => void; shout: (s: string) => void }) {
  let n = 0;
  return (sig: string) => {
    n++;
    o.book.stopping = true;
    if (n === 1) {
      o.say(`${sig}: no new orders; cancelling this run's orders (${sig} again stops at once and lists them)`);
      void o.cleanup().then((ok) => o.exit(ok ? 130 : 1));
      return;
    }
    o.shout(`${sig} again: stopping now. Orders of this run that may still be open:`);
    for (const x of o.book.orders) {
      const note = o.book.notes.get(x);
      o.shout(`  ${x.side} @ ${x.price} (order ${x.orderId}, nonce ${x.nonce})${note ? `: ${note}` : ""}`);
    }
    if (!o.book.orders.length) o.shout("  none");
    o.exit(1);
  };
}

/** The book's best levels, each marked as this maker's, the team maker's or another account's. */
export async function showBook(m: Maker, instrument: string, title: string) {
  const book = await rpc(m.matcher, "public/get_order_book", { instrument_name: instrument });
  const mine = ((await rpc(m.matcher, "private/get_open_orders", {}, m.auth)) as any[]).filter((o) => o.instrument_name === instrument);
  const who = (side: "buy" | "sell", lv: any) => {
    const own = mine.filter((o) => o.direction === side && o.limit_price === lv.price).reduce((n, o) => n + o.amount_lots - o.filled_lots, 0);
    const parts = [];
    if (own) parts.push(`this maker ${own}`);
    if (lv.team_lots) parts.push(`team maker ${lv.team_lots}`);
    const rest = lv.lots - own - (lv.team_lots ?? 0);
    if (rest > 0) parts.push(`other ${rest}`);
    return parts.join(" + ");
  };
  log(`${title}: ${instrument}`);
  for (const lv of [...book.asks].slice(0, 3).reverse()) console.log(`    ask ${String(lv.price).padStart(6)}  ${String(lv.lots).padStart(3)} lots  ${who("sell", lv)}`);
  console.log("    ------");
  for (const lv of book.bids.slice(0, 3)) console.log(`    bid ${String(lv.price).padStart(6)}  ${String(lv.lots).padStart(3)} lots  ${who("buy", lv)}`);
}

/**
 * A bid and an ask one tick inside the best prices, inside the session band
 * (a buy at or under its cap, a sell at or over its floor), never crossing the
 * other side: a quote that would trade at once is a taker order. On a spread
 * too tight for that, the best prices themselves. null for a side that does
 * not fit.
 */
export function quotePrices(t: { mark_price: number; band: { floor: number; cap: number }; best_bid_price: number | null; best_ask_price: number | null }) {
  const { floor, cap } = t.band;
  const bb = t.best_bid_price;
  const ba = t.best_ask_price;
  let bid = bb != null ? bb + 1 : Math.round(t.mark_price * 0.94);
  let ask = ba != null ? ba - 1 : Math.round(t.mark_price * 1.06);
  if (ba != null) bid = Math.min(bid, ba - 1);
  if (bb != null) ask = Math.max(ask, bb + 1);
  bid = Math.min(bid, cap);
  ask = Math.max(ask, floor);
  if (bid >= ask) {
    bid = bb ?? ask - 1;
    ask = ba ?? bid + 1;
  }
  return { bid: cap >= 1 && bid >= 1 && bid < ask ? bid : null, ask: ask >= floor && ask >= 1 ? ask : null };
}

// ------------------------------------------------------------------ the run

async function run() {
  const args = process.argv.slice(2);
  const instrument = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
  const opt = (name: string, def: number) => {
    const i = args.indexOf(name);
    return i >= 0 ? Number(args[i + 1]) : def;
  };
  const matcher = process.env.MATCHER_URL ?? "http://127.0.0.1:8790";
  const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
  const mainKey = process.env.MAKER_PRIVATE_KEY as Hex | undefined;
  if (!instrument || !mainKey) {
    console.error("usage: MATCHER_URL=… RPC_URL=… MAKER_PRIVATE_KEY=0x… node maker/examples/independent-maker.ts <instrument> [--lots 1] [--wait 60] [--keep] [--gas]");
    process.exit(2);
  }
  const lots = opt("--lots", 1);
  const waitSec = opt("--wait", 60);

  const m = await connect({ matcher, rpcUrl, mainKey, gas: args.includes("--gas") });
  const bal = await rpc(matcher, "private/get_balance", {}, m.auth);
  log(`maker ${m.main.address} logged in, session key ${m.session.address}, spendable ${bal.free} tUSDC`);

  const inst = ((await rpc(matcher, "public/get_all_instruments")) as any[]).find((i) => i.instrument_name === instrument);
  if (!inst || inst.state !== "open") throw new Error(`${instrument} is not an open series`);
  const t = await rpc(matcher, "public/get_ticker", { instrument_name: instrument });
  if (t.mark_status !== "ok" || !t.band) throw new Error(`no valid mark for ${instrument} right now (${t.mark_status})`);
  await showBook(m, instrument, "book before");

  // This run's own orders: only they are waited on and cancelled, so earlier
  // fills and other orders of the same wallet are left alone.
  const book = new RunBook();
  const keep = args.includes("--keep");
  const stamp = () => `[${new Date().toISOString().slice(11, 19)}]`;
  const shout = (x: string) => console.error(`${stamp()} ${x}`);
  // One cleanup, shared by the end of the run and a signal.
  const cleanup = makeCleanup(m, book, { keep, log, shout });
  installSignals(process, signalGuard({ book, cleanup, exit: (code) => process.exit(code), say: log, shout }));

  const quote = async (side: "buy" | "sell", price: number) => {
    if (book.stopping) return null;
    const nonce = newNonce();
    const o: RunOrder = { side, price, nonce: String(nonce), orderId: orderIdOf(m.main.address, nonce) };
    book.add(o);
    log(`placing ${side} ${lots} @ ${price} (nonce ${nonce})`);
    try {
      const r = await book.track(place(m, inst, side, lots, price, "gtc", nonce, () => !book.stopping));
      o.answered = true;
      if (r.order?.order_id) o.orderId = String(r.order.order_id);
      if (r.status === "rejected") book.drop(o);
      return r;
    } catch (err) {
      // Not sent, or refused for good: the order is not in the book. Anything
      // else (no answer) keeps it, so cleanup cancels it by its nonce.
      if (err instanceof RpcFailure) o.answered = true;
      if (err instanceof NotSentError || (err instanceof TransportError && err.notSent) || (err instanceof RpcFailure && !retryable(err))) {
        book.drop(o);
        if (err instanceof NotSentError && book.stopping) return null;
      }
      throw err;
    }
  };
  let exitCode = 0;
  try {
    const q = quotePrices(t);
    const b = q.bid != null ? await quote("buy", q.bid) : null;
    const a = q.ask != null ? await quote("sell", q.ask) : null;
    const said = (r: any, side: string, px: number | null) =>
      px == null ? `no ${side}: it does not fit inside the band` : r == null ? `${side} not placed (stopping)` : `${side} ${lots} @ ${px}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`;
    log(`${said(b, "bid", q.bid)} · ${said(a, "ask", q.ask)}`);
    if (!book.stopping) await showBook(m, instrument, "book with this maker's quotes");

    // A price update is a cancel and a new order (there is no amend).
    const old = book.orders.find((o) => o.side === "buy");
    const next = old ? Math.min(old.price + 1, (t.best_ask_price ?? Infinity) - 1, (q.ask ?? Infinity) - 1, t.band.cap) : null;
    if (!book.stopping && old && next != null && next > old.price) {
      const c1 = await cancel(m, old.nonce);
      if (c1.ok || String(c1.reason ?? "").startsWith("already_")) book.drop(old);
      const b2 = await quote("buy", next);
      log(`bid moved ${old.price} -> ${next}: old one cancelled (${c1.ok ? "ok" : c1.reason}), new one ${b2?.status ?? "not placed (stopping)"}`);
      if (!book.stopping) await showBook(m, instrument, "book after the price update");
    } else if (!book.stopping) log("the bid has no room to move up a tick without crossing; no update");

    // Fills: an order from anyone that reaches these prices trades with them
    // first (best price, then time). A fill shows matched, then confirmed (on
    // chain) or reverted; only confirmed counts.
    if (!book.stopping) log(`waiting up to ${waitSec} s for a fill of this run's orders…`);
    const shown = new Map<string, string>();
    const until = Date.now() + waitSec * 1000;
    let done = false;
    while (!done && !book.stopping && Date.now() < until) {
      const ids = new Set(book.all.map((o) => o.orderId));
      const trades = ((await rpc(matcher, "private/get_trades", {}, m.auth)) as any[]).filter((x) => ids.has(x.order_id));
      for (const x of trades) {
        const k = `${x.fill_id}:${x.order_id}:${x.price}`;
        if (shown.get(k) === x.status) continue;
        shown.set(k, x.status);
        log(`FILL ${x.status}: this maker ${x.direction === "buy" ? "bought" : "sold"} ${x.lots} lot(s) @ ${x.price} as ${x.liquidity}, counterparty ${x.counterparty_team_maker ? "team maker" : "another account"}${x.tx_hash ? `, tx ${x.tx_hash}` : ""}`);
        if (x.status === "confirmed" || x.status === "reverted") done = true;
      }
      if (!done) await pause(2_000);
    }
    if (!done && !book.stopping) log("no fill of this run's orders in that time");
  } catch (err) {
    shout(`error: ${(err as Error).message}`);
    exitCode = 1;
  } finally {
    if (keep) log("--keep: this run's quotes stay in the book");
    else {
      exitCode = exitCodeFor(exitCode === 1, await cleanup());
      await showBook(m, instrument, "book after cancelling").catch((err) => log(`book not shown: ${(err as Error).message}`));
    }
  }
  process.exitCode = exitCode;
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain)
  run().catch((err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
