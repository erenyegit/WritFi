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

/** One JSON-RPC call to the matcher (HTTP POST; a bearer token for private methods). */
export async function rpc(matcher: string, method: string, params: unknown = {}, token?: string): Promise<any> {
  const res = await fetch(matcher, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as any;
  if (body.error) throw new RpcFailure(method, Number(body.error.code), String(body.error.message), body.error.data);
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
    key = generatePrivateKey();
    session = privateKeyToAccount(key);
    base.session = session;
    const balance = (await pub.readContract({ ...c, functionName: "balance", args: [main.address] })) as bigint;
    if (opts.gas) await joinWithGas(base, opts.rpcUrl);
    else await joinGasless(base, balance < parseUnits("1000", 6));
    store.save(clearing, key);
  } else log(`reusing the session key until ${new Date(Number(exp) * 1000).toISOString()}`);
  const ts = Date.now();
  const signature = await session.signMessage({ message: loginMessage(main.address, session.address, ts) });
  const r = await rpc(opts.matcher, "private/login", { account: main.address, signer: session.address, timestamp: ts, signature });
  return { ...base, auth: r.token };
}

let counter = 0;

/** A GTC limit order signed by the session key. Returns the matcher's answer (status, fills) and the nonce to cancel it by. */
export async function place(m: Maker, inst: any, side: "buy" | "sell", lots: number, price: number, tif: "gtc" | "ioc" = "gtc") {
  const epoch = (await m.pub.readContract({ address: m.clearing, abi: clearingAbi, functionName: "epoch", args: [m.main.address] })) as bigint;
  const order: Order = {
    account: m.main.address,
    signer: m.session.address,
    seriesId: BigInt(inst.series_id),
    isBuy: side === "buy",
    lots: BigInt(lots),
    limitPrice: BigInt(price),
    tif: tif === "gtc" ? TIF.GTC : TIF.IOC,
    reduceOnly: false,
    nonce: BigInt(Date.now()) * 1000n + BigInt(counter++ % 1000),
    epoch,
    expiry: BigInt(Math.min(inst.cutoff, Math.floor(Date.now() / 1000) + 86_400)),
  };
  const signature = await m.session.signTypedData({ domain: eip712Domain(m.clearing), types: ORDER_TYPES, primaryType: "Order", message: order });
  const r = await rpc(m.matcher, "private/order", { order: orderToJson(order), signature }, m.auth);
  return { ...r, nonce: String(order.nonce) };
}

export const cancel = (m: Maker, nonce: string) => rpc(m.matcher, "private/cancel", { nonce }, m.auth);
export const cancelAll = (m: Maker, instrument: string) => rpc(m.matcher, "private/cancel_all", { instrument_name: instrument }, m.auth);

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
  const mine: { side: string; price: number; nonce: string; orderId: string }[] = [];
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned || args.includes("--keep")) return;
    cleaned = true;
    const open = new Set(((await rpc(matcher, "private/get_open_orders", {}, m.auth)) as any[]).map((o) => o.order_id));
    let n = 0;
    for (const o of mine) if (open.has(o.orderId) && (await cancel(m, o.nonce)).ok) n++;
    log(`cancelled ${n} open order(s) this run placed`);
  };
  const stop = (sig: string) => {
    log(`${sig}: cancelling this run's orders`);
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  const quote = async (side: "buy" | "sell", price: number) => {
    const r = await place(m, inst, side, lots, price);
    if (r.order?.order_id && r.status !== "rejected") mine.push({ side, price, nonce: r.nonce, orderId: r.order.order_id });
    return r;
  };
  try {
    const q = quotePrices(t);
    const b = q.bid != null ? await quote("buy", q.bid) : null;
    const a = q.ask != null ? await quote("sell", q.ask) : null;
    const said = (r: any, side: string, px: number | null) =>
      px == null ? `no ${side}: it does not fit inside the band` : `${side} ${lots} @ ${px}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`;
    log(`${said(b, "bid", q.bid)} · ${said(a, "ask", q.ask)}`);
    await showBook(m, instrument, "book with this maker's quotes");

    // A price update is a cancel and a new order (there is no amend).
    const old = mine.find((o) => o.side === "buy");
    const next = old ? Math.min(old.price + 1, (t.best_ask_price ?? Infinity) - 1, (q.ask ?? Infinity) - 1, t.band.cap) : null;
    if (old && next != null && next > old.price) {
      const c1 = await cancel(m, old.nonce);
      const b2 = await quote("buy", next);
      log(`bid moved ${old.price} -> ${next}: old one cancelled (${c1.ok ? "ok" : c1.reason}), new one ${b2.status}`);
      await showBook(m, instrument, "book after the price update");
    } else log("the bid has no room to move up a tick without crossing; no update");

    // Fills: an order from anyone that reaches these prices trades with them
    // first (best price, then time). A fill shows matched, then confirmed (on
    // chain) or reverted; only confirmed counts.
    log(`waiting up to ${waitSec} s for a fill of this run's orders…`);
    const ids = new Set(mine.map((o) => o.orderId));
    const shown = new Map<string, string>();
    const until = Date.now() + waitSec * 1000;
    let done = false;
    while (!done && Date.now() < until) {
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
    if (!done) log("no fill of this run's orders in that time");
  } finally {
    if (args.includes("--keep")) log("--keep: this run's quotes stay in the book");
    else {
      await cleanup();
      await showBook(m, instrument, "book after cancelling");
    }
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain)
  run().catch((err) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
