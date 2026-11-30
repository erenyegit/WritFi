"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseSignature } from "viem";

import { clearingAbi, tokenAbi } from "../../matcher/shared/abi.ts";
import {
  CHAIN_ID,
  ORDER_TYPES,
  TIF,
  eip712Domain,
  loginMessage,
  orderToJson,
  type Address,
  type Order,
} from "../../matcher/shared/orders.ts";
import { ApiError, Channels, rpc } from "../lib/api";
import { cfg } from "../lib/config";
import { forgetSession, loadSession, newSessionKey } from "../lib/session";
import {
  answerPrompt,
  connectDev,
  connectInjected,
  mainSignTypedData,
  mainWrite,
  publicClient,
  useWallet,
} from "../lib/wallet";

type Inst = {
  instrument_name: string;
  series_id: number;
  option_type: "call" | "put";
  strike: number;
  expiry: number;
  cutoff: number;
  kind: string;
  collateral_per_lot: string;
  state: string;
  label: string;
  settlement: string;
  settlement_price?: number | null;
  fallback_recorded?: boolean;
  payoff_per_lot?: string | null;
};
type Ticker = {
  instrument_name: string;
  mark_price: number | null;
  mark_status: string;
  index_price: number | null;
  index_source: string | null;
  iv: number | null;
  iv_source: string | null;
  iv_expiries: number[];
  delta: number | null;
  band: { floor: number; cap: number } | null;
  best_bid_price: number | null;
  best_bid_amount: number;
  best_ask_price: number | null;
  best_ask_amount: number;
};
/** team_lots: the part of the level that is the team maker's; null or absent when the matcher does not identify it. */
type Level = { price: number; lots: number; cumulative: number; team_lots?: number | null };
type Session = { signer: import("viem/accounts").PrivateKeyAccount; expiry: number };

const btc = (lots: number) => (lots / 100).toFixed(2);
const usd = (v: number, d = 2) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(11, 16) + " UTC";
const fmtExpiry = (t: number) => {
  const d = new Date(t * 1000);
  const day = d.toISOString().slice(5, 10);
  return d.getUTCHours() === 8 && d.getUTCMinutes() === 0 ? `${day} 08:00` : `${day} ${d.toISOString().slice(11, 16)}`;
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/**
 * The team maker label, always from the matcher: "team maker" for a level that
 * is all its own, with its size when only part is; "unknown" when the matcher
 * does not say (no team maker set, or an older matcher).
 */
const TEAM = "team\u00a0maker";
const teamLabel = (lv: { lots: number; team_lots?: number | null }) =>
  lv.team_lots == null ? "unknown" : lv.team_lots === 0 ? "" : lv.team_lots >= lv.lots ? TEAM : `${TEAM} ${btc(lv.team_lots)}`;
const teamFlag = (v: boolean | null | undefined) => (v == null ? "unknown" : v ? TEAM : "");
const wrap = { whiteSpace: "normal" } as const;

let nonceCounter = 0;
const newNonce = () => BigInt(Date.now()) * 1000n + BigInt(nonceCounter++ % 1000);

export default function Terminal() {
  const wallet = useWallet();
  const [instruments, setInstruments] = useState<Inst[]>([]);
  const [tickers, setTickers] = useState<Record<string, Ticker>>({});
  const [expiry, setExpiry] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [book, setBook] = useState<{ bids: Level[]; asks: Level[]; publish_id: number }>({ bids: [], asks: [], publish_id: 0 });
  const [marketTrades, setMarketTrades] = useState<any[]>([]);
  const [wsUp, setWsUp] = useState(false);

  const [session, setSession] = useState<Session | null>(null);
  const [sessionOnChain, setSessionOnChain] = useState<{ expiry: number; revoked: boolean } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [chainState, setChainState] = useState<{ eth: bigint; walletUsdc: bigint; clearing: bigint; faucetWait: number } | null>(null);
  const [balance, setBalance] = useState<any>(null);
  const [positions, setPositions] = useState<any[]>([]);
  const [openOrders, setOpenOrders] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [myTrades, setMyTrades] = useState<any[]>([]);
  const [tab, setTab] = useState<"positions" | "open" | "history" | "trades" | "balance">("positions");
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: number; text: string; err?: boolean }[]>([]);

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [lots, setLots] = useState("3");
  const [price, setPrice] = useState("");
  const [tif, setTif] = useState<"gtc" | "ioc">("gtc");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [manualExit, setManualExit] = useState<any | null>(null);
  const [manualPrice, setManualPrice] = useState("");
  const [manualLots, setManualLots] = useState("");
  /** Instruments where a normal Close found nothing executable inside the band. */
  const [closeBlocked, setCloseBlocked] = useState<Record<string, boolean>>({});

  const channels = useRef<Channels | null>(null);
  const account = wallet.address;

  const toast = useCallback((text: string, err = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), err ? 7000 : 4500);
  }, []);

  // ----------------------------------------------------------- market data

  useEffect(() => {
    const ch = new Channels();
    ch.onStatus = setWsUp;
    ch.connect();
    channels.current = ch;
    return () => ch.close();
  }, []);

  const loadInstruments = useCallback(async () => {
    const list = await rpc<Inst[]>("public/get_all_instruments");
    setInstruments(list);
    return list;
  }, []);

  useEffect(() => {
    void loadInstruments().then((list) => {
      const now = Date.now() / 1000;
      const live = list.filter((i) => i.state === "open" && i.cutoff > now);
      if (live.length && expiry == null) setExpiry(live[0].expiry);
    });
    const t = setInterval(() => void loadInstruments(), 15_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const expiries = useMemo(() => {
    const now = Date.now() / 1000;
    return [...new Set(instruments.filter((i) => i.state === "open" && i.cutoff > now).map((i) => i.expiry))].sort((a, b) => a - b);
  }, [instruments]);

  const chainRows = useMemo(() => {
    const at = instruments.filter((i) => i.expiry === expiry);
    const strikes = [...new Set(at.map((i) => i.strike))].sort((a, b) => a - b);
    return strikes.map((k) => ({
      strike: k,
      call: at.find((i) => i.strike === k && i.option_type === "call"),
      put: at.find((i) => i.strike === k && i.option_type === "put"),
    }));
  }, [instruments, expiry]);

  useEffect(() => {
    let stop = false;
    const poll = async () => {
      const names = instruments.filter((i) => i.expiry === expiry || i.instrument_name === selected).map((i) => i.instrument_name);
      const res = await Promise.all(names.map((n) => rpc<Ticker>("public/get_ticker", { instrument_name: n }).catch(() => null)));
      if (stop) return;
      setTickers((prev) => {
        const next = { ...prev };
        for (const r of res) if (r) next[r.instrument_name] = r;
        return next;
      });
    };
    void poll();
    const t = setInterval(poll, 2_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [instruments, expiry, selected]);

  useEffect(() => {
    if (!selected || !channels.current) return;
    setBook({ bids: [], asks: [], publish_id: 0 });
    void rpc("public/get_order_book", { instrument_name: selected }).then(setBook).catch(() => undefined);
    void rpc("public/get_trade_history", { instrument_name: selected }).then(setMarketTrades).catch(() => undefined);
    // Each message is a full snapshot with an increasing publish_id. A gap means a
    // message was missed: take a fresh snapshot instead of trusting what we have.
    let lastId = -1;
    const offBook = channels.current.subscribe(`orderbook.${selected}`, (d) => {
      if (lastId >= 0 && d.publish_id > lastId + 1) {
        void rpc("public/get_order_book", { instrument_name: selected }).then(setBook).catch(() => undefined);
      } else setBook(d);
      lastId = d.publish_id;
    });
    const offTrades = channels.current.subscribe(`trades.${selected}`, (d) => setMarketTrades((t) => [d, ...t].slice(0, 50)));
    return () => {
      offBook();
      offTrades();
    };
  }, [selected]);

  const inst = instruments.find((i) => i.instrument_name === selected) ?? null;
  const tk = selected ? tickers[selected] : undefined;

  // ------------------------------------------------------------- account

  const refreshChain = useCallback(async () => {
    if (!account) return;
    const [eth, walletUsdc, clearingBal, wait, sess] = await Promise.all([
      publicClient.getBalance({ address: account }),
      publicClient.readContract({ address: cfg.token, abi: tokenAbi, functionName: "balanceOf", args: [account] }) as Promise<bigint>,
      publicClient.readContract({ address: cfg.clearing, abi: clearingAbi, functionName: "balance", args: [account] }) as Promise<bigint>,
      publicClient.readContract({ address: cfg.token, abi: tokenAbi, functionName: "faucetCooldown", args: [account] }) as Promise<bigint>,
      session
        ? (publicClient.readContract({ address: cfg.clearing, abi: clearingAbi, functionName: "sessions", args: [account, session.signer.address] }) as Promise<
            readonly [bigint, boolean]
          >)
        : Promise.resolve(null),
    ]);
    setChainState({ eth, walletUsdc, clearing: clearingBal, faucetWait: Number(wait) });
    setSessionOnChain(sess ? { expiry: Number(sess[0]), revoked: sess[1] } : null);
  }, [account, session]);

  useEffect(() => {
    if (!account) return;
    void loadSession(account).then((s) => setSession(s ? { signer: s.signer, expiry: s.expiry } : null));
  }, [account]);

  useEffect(() => {
    void refreshChain();
    const t = setInterval(() => void refreshChain(), 4_000);
    return () => clearInterval(t);
  }, [refreshChain]);

  const sessionActive = !!(session && sessionOnChain && !sessionOnChain.revoked && sessionOnChain.expiry > Date.now() / 1000);

  const tokenRef = useRef<string | null>(null);
  tokenRef.current = token;

  const login = useCallback(async (): Promise<string> => {
    if (!account || !session) throw new Error("no session key");
    const mk = async () => {
      const ts = Date.now();
      const signature = await session.signer.signMessage({ message: loginMessage(account, session.signer.address, ts) });
      return { account, signer: session.signer.address, timestamp: ts, signature };
    };
    const r = await rpc<{ token: string }>("private/login", await mk());
    tokenRef.current = r.token;
    setToken(r.token);
    channels.current?.setLogin(mk);
    return r.token;
  }, [account, session]);

  // One login at a time, shared by every call whose token was refused.
  const loginInFlight = useRef<Promise<string> | null>(null);
  const relogin = useCallback(() => {
    loginInFlight.current ??= login().finally(() => {
      loginInFlight.current = null;
    });
    return loginInFlight.current;
  }, [login]);

  /**
   * Private call. After a matcher restart or the end of the login the token is
   * refused ("login required"): log in again with the session key (no wallet
   * prompt) and repeat the call once. The matcher checks the login before
   * anything else, so the refused attempt did nothing.
   */
  const priv = useCallback(
    async <T = any,>(method: string, params: unknown = {}): Promise<T> => {
      const used = tokenRef.current;
      if (!used) throw new Error("not logged in");
      try {
        return await rpc<T>(method, params, used);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== -32001) throw e;
        return rpc<T>(method, params, await relogin());
      }
    },
    [relogin],
  );

  // Log in while a session is active and there is no token. A failed login
  // (matcher down or restarting) is retried with backoff instead of leaving
  // the account side dead until the page is reloaded.
  const [loginRetry, setLoginRetry] = useState(0);
  useEffect(() => {
    if (!sessionActive && token) {
      setToken(null);
      return;
    }
    if (!sessionActive || token) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    relogin()
      .then(() => setLoginRetry(0))
      .catch((e) => {
        if (!live) return;
        if (loginRetry === 0) toast(`Login failed: ${e.message}. Retrying…`, true);
        timer = setTimeout(() => setLoginRetry((n) => n + 1), Math.min(10_000, 2_000 * 2 ** loginRetry));
      });
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionActive, token, relogin, toast, loginRetry]);

  const refreshAccount = useCallback(async () => {
    if (!token) return;
    const [b, p, o, h, t] = await Promise.all([
      priv("private/get_balance", {}),
      priv("private/get_positions", {}),
      priv("private/get_open_orders", {}),
      priv("private/get_orders", { limit: 50 }),
      priv("private/get_trades", {}),
    ]);
    setBalance(b);
    setPositions(p);
    setOpenOrders(o);
    setOrders(h);
    setMyTrades(t);
  }, [token, priv]);

  useEffect(() => {
    if (!token || !account || !channels.current) return;
    // A failed refresh (matcher restarting, network) is retried on the next tick.
    const refresh = () => void refreshAccount().catch(() => undefined);
    refresh();
    const t = setInterval(refresh, 1_500);
    const off = [
      channels.current.subscribe(`${account}.orders`, refresh),
      channels.current.subscribe(`${account}.trades`, refresh),
      channels.current.subscribe(`${account}.balances`, (b) => setBalance(b)),
    ];
    return () => {
      clearInterval(t);
      off.forEach((f) => f());
    };
  }, [token, account, refreshAccount]);

  // --------------------------------------------------------- onboarding

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e: any) {
      toast(`${label}: ${e.shortMessage ?? e.message}`, true);
    } finally {
      setBusy(null);
      void refreshChain();
    }
  };

  const getGas = () =>
    run("Get gas", async () => {
      await rpc("dev/fund_eth", { address: account });
      toast("Local gas added to this wallet");
    });

  const getUsdc = () =>
    run("Get test USDC", async () => {
      await mainWrite("Get test USDC (faucet)", { address: cfg.token, abi: tokenAbi, functionName: "faucet" });
      toast("25,000 test USDC added to your wallet");
    });

  const depositAndSession = () =>
    run(chainState && chainState.walletUsdc === 0n ? "Start session" : "Deposit and start session", async () => {
      if (!account || !chainState) return;
      const amount = chainState.walletUsdc;
      const expiry = Math.floor(Date.now() / 1000) + 24 * 3600;
      const s = await newSessionKey(account, expiry);
      if (amount === 0n) {
        // Funds are already in the clearing account (a session ended or was
        // revoked): only a new session key is needed, one transaction.
        await mainWrite("Authorize a new session key (24 h)", {
          address: cfg.clearing,
          abi: clearingAbi,
          functionName: "authorizeSession",
          args: [s.signer.address, BigInt(expiry)],
        });
        setSession({ signer: s.signer, expiry });
        toast("Session key active for 24 h");
        return;
      }
      const nonce = (await publicClient.readContract({ address: cfg.token, abi: tokenAbi, functionName: "nonces", args: [account] })) as bigint;
      const name = (await publicClient.readContract({ address: cfg.token, abi: tokenAbi, functionName: "name" })) as string;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
      const sig = await mainSignTypedData("Permit: let the clearing contract pull your test USDC", {
        domain: { name, version: "1", chainId: CHAIN_ID, verifyingContract: cfg.token },
        types: {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "Permit",
        message: { owner: account, spender: cfg.clearing, value: amount, nonce, deadline },
      });
      const { r, s: ss, v, yParity } = parseSignature(sig);
      const vv = Number(v ?? BigInt(27 + (yParity ?? 0)));
      await mainWrite("Deposit and authorize session key (24 h)", {
        address: cfg.clearing,
        abi: clearingAbi,
        functionName: "depositWithPermit",
        args: [amount, deadline, vv, r, ss, s.signer.address, BigInt(expiry)],
      });
      setSession({ signer: s.signer, expiry });
      toast("Deposited. Session key active for 24 h");
    });

  // --------------------------------------------------------------- orders

  const signAndSend = async (o: Omit<Order, "account" | "signer" | "nonce" | "epoch" | "expiry">, opts: { main?: boolean; expirySec?: number } = {}) => {
    if (!account || !token || !inst) throw new Error("not ready");
    const epoch = (await publicClient.readContract({ address: cfg.clearing, abi: clearingAbi, functionName: "epoch", args: [account] })) as bigint;
    const now = Math.floor(Date.now() / 1000);
    const order: Order = {
      ...o,
      account,
      signer: opts.main ? account : session!.signer.address,
      nonce: newNonce(),
      epoch,
      expiry: BigInt(Math.min(inst.cutoff, now + (opts.expirySec ?? 86_400))),
    };
    const typed = { domain: eip712Domain(cfg.clearing), types: ORDER_TYPES, primaryType: "Order" as const, message: order };
    const signature = opts.main
      ? await mainSignTypedData("Sign one reduce-only exit order with your main wallet", typed)
      : await session!.signer.signTypedData(typed);
    const r = await priv("private/order", { order: orderToJson(order), signature });
    void refreshAccount().catch(() => undefined);
    return r;
  };

  const submitTicket = () =>
    run("Order", async () => {
      if (!inst) return;
      const l = Number(lots);
      const p = Number(price);
      if (!(l >= 1) || !Number.isInteger(l)) throw new Error("amount must be whole lots (0.01 BTC each)");
      if (!(p >= 1) || !Number.isInteger(p)) throw new Error("price must be a whole USDC per BTC");
      const r = await signAndSend({
        seriesId: BigInt(inst.series_id),
        isBuy: side === "buy",
        lots: BigInt(l),
        limitPrice: BigInt(p),
        tif: tif === "gtc" ? TIF.GTC : TIF.IOC,
        reduceOnly: tif === "ioc" && reduceOnly,
      });
      if (r.status === "rejected") toast(`Order rejected: ${r.reason}`, true);
      else toast(`Order ${r.order?.order_status ?? r.status}: ${r.fills.reduce((a: number, f: any) => a + f.legs.reduce((x: number, l: any) => x + l.lots, 0), 0)} lot(s) matched`);
    });

  const cancel = (nonce: string) =>
    run("Cancel", async () => {
      const r = await priv("private/cancel", { nonce });
      if (!r.ok) throw new Error(r.reason);
      toast(`Cancelled ${r.remaining_cancelled} lot(s)`);
      void refreshAccount().catch(() => undefined);
    });

  const cancelOnChain = (nonce: string) =>
    run("Cancel on-chain", async () => {
      await mainWrite("Close this order on-chain", { address: cfg.clearing, abi: clearingAbi, functionName: "cancelOrders", args: [[BigInt(nonce)]] });
      toast("Order closed on-chain");
    });

  const cancelAllOnChain = () =>
    run("Cancel all on-chain", async () => {
      await mainWrite("Invalidate every order signed so far", { address: cfg.clearing, abi: clearingAbi, functionName: "bumpEpoch" });
      toast("All signed orders invalidated");
    });

  const closePosition = (p: any) =>
    run("Close", async () => {
      const t = await rpc<Ticker>("public/get_ticker", { instrument_name: p.instrument_name });
      const pi = instruments.find((i) => i.instrument_name === p.instrument_name)!;
      setSelected(pi.instrument_name);
      const long = p.amount_lots > 0;
      const blocked = (why: string) => {
        setCloseBlocked((b) => ({ ...b, [p.instrument_name]: true }));
        toast(`${why} Manual exit is now available for this position.`, true);
      };
      // No band (mark unavailable or below a tick) or no session buy at all: a
      // session Close cannot trade; do not send it.
      if (!t.band) return blocked("Close needs a valid mark and band.");
      if (!long && t.band.cap < 1) return blocked("The band allows no session buy in this series.");
      const lots = Math.min(Math.abs(p.amount_lots), 100);
      const r = await signAndSendFor(pi, {
        seriesId: BigInt(pi.series_id),
        isBuy: !long,
        lots: BigInt(lots),
        limitPrice: BigInt(long ? t.band.floor : t.band.cap),
        tif: TIF.IOC,
        reduceOnly: true,
      });
      const filled = r.fills.reduce((a: number, f: any) => a + f.legs.reduce((x: number, l: any) => x + l.lots, 0), 0);
      if (r.status === "rejected") {
        if (r.reason === "nothing_to_close") toast("Close rejected: these lots are tied to your own resting orders. Cancel them first.", true);
        else if (["price_band", "mark_unavailable", "bad_price"].includes(r.reason)) blocked(`Close rejected (${r.reason}).`);
        else toast(`Close rejected: ${r.reason}`, true);
      } else if (filled === 0) blocked("No executable price inside the band.");
      else toast(`Close matched ${filled} lot(s)${Math.abs(p.amount_lots) > 100 ? "; one order closes at most 100 lots, close again for the rest" : ""}`);
    });

  const signAndSendFor = async (pi: Inst, o: Omit<Order, "account" | "signer" | "nonce" | "epoch" | "expiry">, opts: { main?: boolean; expirySec?: number } = {}) => {
    if (!account || !token) throw new Error("not ready");
    const epoch = (await publicClient.readContract({ address: cfg.clearing, abi: clearingAbi, functionName: "epoch", args: [account] })) as bigint;
    const now = Math.floor(Date.now() / 1000);
    const order: Order = {
      ...o,
      account,
      signer: opts.main ? account : session!.signer.address,
      nonce: newNonce(),
      epoch,
      expiry: BigInt(Math.min(pi.cutoff, now + (opts.expirySec ?? 86_400))),
    };
    const typed = { domain: eip712Domain(cfg.clearing), types: ORDER_TYPES, primaryType: "Order" as const, message: order };
    const signature = opts.main
      ? await mainSignTypedData("Sign one reduce-only exit order with your main wallet", typed)
      : await session!.signer.signTypedData(typed);
    const r = await priv("private/order", { order: orderToJson(order), signature });
    void refreshAccount().catch(() => undefined);
    return r;
  };

  // Only counter orders that pass their own rules right now (session band and
  // mark, epoch, expiry) are offered; the raw book can show orders that cannot fill.
  const loadExitQuote = async (p: any) => {
    const long = p.amount_lots > 0;
    return priv("private/get_exit_quote", { instrument_name: p.instrument_name, direction: long ? "sell" : "buy" });
  };

  const openManualExit = async (p: any) => {
    const pi = instruments.find((i) => i.instrument_name === p.instrument_name)!;
    const long = p.amount_lots > 0;
    const quote = await loadExitQuote(p).catch((e) => {
      toast(`Exit quote failed: ${e.message}`, true);
      return null;
    });
    if (!quote) return;
    setManualExit({ p, pi, best: quote.levels[0] ?? null, long, quote, ticker: tickers[p.instrument_name] });
    // The user sets the worst price; nothing is suggested. Size defaults to the position (max 100 lots per order).
    setManualPrice("");
    setManualLots(String(Math.max(0, exitCap(p, quote))));
  };

  // At most: the closable lots (not tied to own orders), what one order can fill (10 makers), 100 per order.
  const exitCap = (p: any, quote: any) => Math.min(Math.abs(p.amount_lots), 100, quote?.closable_lots ?? Math.abs(p.amount_lots), quote?.single_order_lots || 100);

  const refreshManualExit = async () => {
    if (!manualExit) return null;
    const quote = await loadExitQuote(manualExit.p).catch(() => null);
    if (quote) setManualExit({ ...manualExit, quote, best: quote.levels[0] ?? null, ticker: tickers[manualExit.p.instrument_name] });
    return quote;
  };

  const confirmManualExit = () =>
    run("Manual exit", async () => {
      const m = manualExit;
      const px = Number(manualPrice);
      const lots = Number(manualLots);
      if (!(px >= 1) || !Number.isInteger(px)) throw new Error("set your worst acceptable price (whole USDC per BTC)");
      const cap = exitCap(m.p, m.quote);
      if (cap < 1) throw new Error("nothing can be closed now: your lots are tied to your own orders or nothing is executable");
      if (!(lots >= 1) || !Number.isInteger(lots) || lots > cap) throw new Error(`amount must be 1 to ${cap} lots`);
      // Look again right before asking the wallet: the quote may be stale.
      const fresh = await refreshManualExit();
      if (!fresh || fresh.levels.length === 0) throw new Error("no executable counter order right now; nothing was signed");
      const best = fresh.levels[0].price;
      if (m.long ? px > best : px < best) throw new Error(`your limit does not reach the best executable price (${best}); nothing was signed`);
      const r = await signAndSendFor(
        m.pi,
        {
          seriesId: BigInt(m.pi.series_id),
          isBuy: !m.long,
          lots: BigInt(lots),
          limitPrice: BigInt(px),
          tif: TIF.IOC,
          reduceOnly: true,
        },
        { main: true, expirySec: 60 },
      );
      setManualExit(null);
      if (r.status === "rejected") {
        toast(`Manual exit rejected: ${r.reason}`, true);
        return;
      }
      const filled = r.fills.reduce((a: number, f: any) => a + f.legs.reduce((x: number, l: any) => x + l.lots, 0), 0);
      toast(filled ? `Manual exit matched ${filled} lot(s)` : "Nothing filled: the counter orders changed before your order arrived.", !filled);
    });

  const revokeSession = () =>
    run("Revoke session", async () => {
      if (!account || !session) return;
      await mainWrite("Revoke this session key", { address: cfg.clearing, abi: clearingAbi, functionName: "revokeSession", args: [session.signer.address] });
      await forgetSession(account);
      setSession(null);
      setToken(null);
      toast("Session key revoked");
    });

  // ---------------------------------------------------------------- ticket math

  useEffect(() => {
    if (!tk) return;
    if (price === "" && tk.mark_price) setPrice(String(Math.max(1, Math.round(side === "buy" ? (tk.best_ask_price ?? tk.mark_price) : (tk.best_bid_price ?? tk.mark_price)))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, tk?.mark_price]);

  const myPos = positions.find((p) => p.instrument_name === selected)?.amount_lots ?? 0;
  const l = Number(lots) || 0;
  const p = Number(price) || 0;
  const premium = (l * p) / 100;
  const collPerLot = inst ? Number(inst.collateral_per_lot) : 0;
  const opening = side === "sell" ? Math.max(0, l - Math.max(0, myPos)) : 0;
  const lockNew = side === "sell" && !(tif === "ioc" && reduceOnly) ? opening * collPerLot : 0;
  const breakeven = inst ? (inst.option_type === "call" ? inst.strike + p : inst.strike - p) : 0;
  const bandWarn =
    tk?.band && p > 0 ? (side === "buy" ? (tk.band.cap < 1 || p > tk.band.cap ? `above the session band (max ${tk.band.cap})` : null) : p < tk.band.floor ? `below the session band (min ${tk.band.floor})` : null) : null;

  const localFeed = tk?.index_source === "coinbase_spot" || tk?.iv_source?.startsWith("local_fixture");
  const anyTicker = Object.values(tickers)[0];

  // ------------------------------------------------------------------- render

  const onboardingNeeded = !!account && !sessionActive;
  const ethOk = (chainState?.eth ?? 0n) > 10n ** 15n;
  const usdcOk = (chainState?.walletUsdc ?? 0n) > 0n || (chainState?.clearing ?? 0n) > 0n;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          Writ Trader<small>BTC options · GIWA Sepolia testnet</small>
        </div>
        <div className="stat">
          <span>BTC index</span>
          <span className="num">{anyTicker?.index_price ? usd(anyTicker.index_price) : "—"}</span>
        </div>
        <div className="stat">
          <span>Index source</span>
          <span>{anyTicker?.index_source ?? "—"}</span>
        </div>
        <span className="tag">Single-tick test series</span>
        <span className="tag">Test USDC · no real value</span>
        {localFeed && <span className="tag purple">Local test feed · not market data</span>}
        <div className="spacer" />
        {account && (
          <div className="stat">
            <span>Spendable</span>
            <span className="num" data-testid="hdr-free">
              {balance ? usd(Number(balance.free)) : "—"}
            </span>
          </div>
        )}
        {account && (
          <div className="stat">
            <span>Main wallet requests</span>
            <span className="num" data-testid="wallet-requests">
              {wallet.requests}
            </span>
          </div>
        )}
        {account && (
          <div className="stat">
            <span>Session</span>
            <span>{sessionActive ? `active · until ${fmtTime(sessionOnChain!.expiry)}` : "none"}</span>
          </div>
        )}
        {account ? (
          <span className="tag blue num">{short(account)}</span>
        ) : cfg.local ? (
          <button className="btn primary" data-testid="connect-dev" onClick={() => connectDev()}>
            Create local test wallet
          </button>
        ) : (
          <button className="btn primary" onClick={() => void connectInjected().catch((e) => toast(e.message, true))}>
            Connect wallet
          </button>
        )}
        <span className="tag" title="live data connection">{wsUp ? "live" : "offline"}</span>
      </header>

      <div className="banner">
        <span>
          Prototype. Prices are USDC per 1 BTC; one lot is 0.01 BTC. The team maker is labelled; its depth is not organic volume.
          Settlement: first Pyth BTC/USD tick in [T, T+60 s], fallback at T+5 min, cancel after T+7 days.
        </span>
        {sessionActive && (
          <>
            <button className="btn small" onClick={revokeSession} disabled={!!busy}>
              Revoke session
            </button>
            <button className="btn small" onClick={cancelAllOnChain} disabled={!!busy} title="bumpEpoch: needs your main wallet">
              Cancel all on-chain
            </button>
          </>
        )}
      </div>

      <main className="main">
        <section className="panel">
          <h3>Option chain</h3>
          <div className="tabs">
            {expiries.map((e) => (
              <button key={e} className={e === expiry ? "on" : ""} onClick={() => setExpiry(e)}>
                {fmtExpiry(e)}
              </button>
            ))}
          </div>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>IV</th>
                  <th>Δ</th>
                  <th>Mark</th>
                  <th>Bid</th>
                  <th>Ask</th>
                  <th className="strike">Strike</th>
                  <th>Bid</th>
                  <th>Ask</th>
                  <th>Mark</th>
                  <th>Δ</th>
                  <th>IV</th>
                </tr>
              </thead>
              <tbody>
                {chainRows.map((r) => {
                  const c = r.call ? tickers[r.call.instrument_name] : undefined;
                  const pu = r.put ? tickers[r.put.instrument_name] : undefined;
                  const cell = (i: Inst | undefined, v: React.ReactNode, cls: string, id: string) => (
                    <td className={`cell num ${cls}`} data-testid={i ? `chain-${id}-${i.instrument_name}` : undefined} onClick={() => i && setSelected(i.instrument_name)}>
                      {v}
                    </td>
                  );
                  const sel = selected === r.call?.instrument_name || selected === r.put?.instrument_name;
                  return (
                    <tr key={r.strike} className={sel ? "sel" : ""}>
                      {cell(r.call, c?.iv ? `${(c.iv * 100).toFixed(1)}%` : "—", "dim", "iv")}
                      {cell(r.call, c?.delta?.toFixed(2) ?? "—", "dim", "delta")}
                      {cell(r.call, c?.mark_price != null ? usd(c.mark_price, 0) : "—", "", "mark")}
                      {cell(r.call, c?.best_bid_price ?? "—", "bid", "bid")}
                      {cell(r.call, c?.best_ask_price ?? "—", "ask", "ask")}
                      <td className="strike num">{r.strike.toLocaleString("en-US")}</td>
                      {cell(r.put, pu?.best_bid_price ?? "—", "bid", "bid")}
                      {cell(r.put, pu?.best_ask_price ?? "—", "ask", "ask")}
                      {cell(r.put, pu?.mark_price != null ? usd(pu.mark_price, 0) : "—", "", "mark")}
                      {cell(r.put, pu?.delta?.toFixed(2) ?? "—", "dim", "delta")}
                      {cell(r.put, pu?.iv ? `${(pu.iv * 100).toFixed(1)}%` : "—", "dim", "iv")}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {expiry && (
              <div className="empty" style={{ textAlign: "left" }}>
                Cut-off {fmtTime(expiry - 60)} · expiry {fmtTime(expiry)} · IV source{" "}
                {tickers[chainRows[0]?.call?.instrument_name ?? ""]?.iv_source ?? "—"} · marks are model estimates (Black-Scholes, r = 0)
              </div>
            )}
          </div>
        </section>

        <section className="panel">
          <h3>
            Order book <span className="muted">{selected ?? ""}</span>
          </h3>
          {selected ? (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th className="l">Price</th>
                    <th>Size BTC</th>
                    <th>Total</th>
                    <th className="l">Maker</th>
                  </tr>
                </thead>
                <tbody>
                  {[...book.asks].reverse().map((lv) => (
                    <tr key={`a${lv.price}`} className="book-row">
                      <td className="l num ask">{lv.price}</td>
                      <td className="num">{btc(lv.lots)}</td>
                      <td className="num dim">{btc(lv.cumulative)}</td>
                      <td className="l dim" style={wrap}>{teamLabel(lv)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={4} className="spread num">
                      {book.asks[0] && book.bids[0] ? `spread ${book.asks[0].price - book.bids[0].price}` : "no two-sided market"} · mark{" "}
                      {tk?.mark_price != null ? usd(tk.mark_price) : "—"} ({tk?.mark_status ?? "—"})
                    </td>
                  </tr>
                  {book.bids.map((lv) => (
                    <tr key={`b${lv.price}`} className="book-row">
                      <td className="l num bid">{lv.price}</td>
                      <td className="num">{btc(lv.lots)}</td>
                      <td className="num dim">{btc(lv.cumulative)}</td>
                      <td className="l dim" style={wrap}>{teamLabel(lv)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h3 style={{ marginTop: 8 }}>Recent trades</h3>
              <table>
                <thead>
                  <tr>
                    <th className="l">Price</th>
                    <th>Size BTC</th>
                    <th className="l">Party</th>
                  </tr>
                </thead>
                <tbody>
                  {marketTrades.slice(0, 12).map((t) =>
                    t.legs.map((l: any, i: number) => (
                      <tr key={`${t.fill_id}-${i}`}>
                        <td className={`l num ${t.taker_direction === "buy" ? "bid" : "ask"}`}>{l.price}</td>
                        <td className="num">{btc(l.lots)}</td>
                        <td className="l dim" style={wrap}>{teamFlag(l.team_maker)}</td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty">Select a bid or ask in the chain.</div>
          )}
        </section>

        <section className="panel">
          <h3>Ticket</h3>
          {onboardingNeeded ? (
            <div className="onboard">
              <div className="muted">Three steps the first time. After this, orders and cancels do not open your wallet.</div>
              {cfg.local && (
                <div className={`step ${ethOk ? "done" : ""}`}>
                  <span className="n">0</span>
                  <span>Gas for this wallet (local chain)</span>
                  <button className="btn small" data-testid="get-gas" onClick={getGas} disabled={ethOk || !!busy}>
                    {ethOk ? "Done" : "Get gas"}
                  </button>
                </div>
              )}
              <div className={`step ${usdcOk ? "done" : ""}`}>
                <span className="n">1</span>
                <span>Get 25,000 test USDC · 1 transaction</span>
                <button className="btn small" data-testid="get-usdc" onClick={getUsdc} disabled={!ethOk || usdcOk || !!busy}>
                  {usdcOk ? "Done" : "Get test USDC"}
                </button>
              </div>
              <div className={`step ${sessionActive ? "done" : ""}`}>
                <span className="n">2</span>
                {(chainState?.walletUsdc ?? 0n) > 0n || (chainState?.clearing ?? 0n) === 0n ? (
                  <span>Deposit and start a 24 h session · 1 signature + 1 transaction</span>
                ) : (
                  <span>Start a new 24 h session · 1 transaction (your balance is already deposited)</span>
                )}
                <button
                  className="btn small primary"
                  data-testid="deposit-session"
                  onClick={depositAndSession}
                  disabled={!usdcOk || !!busy}
                >
                  {(chainState?.walletUsdc ?? 0n) > 0n || (chainState?.clearing ?? 0n) === 0n ? "Deposit" : "Start session"}
                </button>
              </div>
              {busy && <div className="muted">{busy}…</div>}
            </div>
          ) : !account ? (
            <div className="empty">{cfg.local ? "Create a local test wallet to start." : "Connect a wallet to start."}</div>
          ) : !inst ? (
            <div className="empty">Select an instrument in the chain.</div>
          ) : (
            <div className="ticket">
              <div className="muted num">{inst.instrument_name}</div>
              <div className="seg">
                <button className={`buy ${side === "buy" ? "on" : ""}`} data-testid="side-buy" onClick={() => setSide("buy")}>
                  Buy
                </button>
                <button className={`sell ${side === "sell" ? "on" : ""}`} data-testid="side-sell" onClick={() => setSide("sell")}>
                  Sell
                </button>
              </div>
              <div className="row2">
                <div className="field">
                  <label>Amount (lots of 0.01 BTC)</label>
                  <input className="num" data-testid="ticket-lots" value={lots} onChange={(e) => setLots(e.target.value)} />
                </div>
                <div className="field">
                  <label>Limit (USDC per BTC)</label>
                  <input className="num" data-testid="ticket-price" value={price} onChange={(e) => setPrice(e.target.value)} />
                </div>
              </div>
              <div className="row2">
                <div className="field">
                  <label>Time in force</label>
                  <select data-testid="ticket-tif" value={tif} onChange={(e) => setTif(e.target.value as any)}>
                    <option value="gtc">GTC (rests)</option>
                    <option value="ioc">IOC</option>
                  </select>
                </div>
                <div className="field">
                  <label>Reduce-only</label>
                  <select value={reduceOnly ? "yes" : "no"} disabled={tif !== "ioc"} onChange={(e) => setReduceOnly(e.target.value === "yes")}>
                    <option value="no">No</option>
                    <option value="yes">Yes</option>
                  </select>
                </div>
              </div>
              <div>
                <div className="kv">
                  <span>Size</span>
                  <span className="num">{btc(l)} BTC</span>
                </div>
                <div className="kv">
                  <span>Total premium</span>
                  <span className="num">{usd(premium)} USDC</span>
                </div>
                <div className="kv">
                  <span>Collateral to lock</span>
                  <span className="num">{usd(lockNew)} USDC</span>
                </div>
                <div className="kv">
                  <span>Breakeven at expiry</span>
                  <span className="num">{p ? usd(breakeven, 0) : "—"}</span>
                </div>
                <div className="kv">
                  <span>Buying power</span>
                  <span className="num">{balance ? usd(Number(balance.free)) : "—"} USDC</span>
                </div>
                <div className="kv">
                  <span>Session band</span>
                  <span className="num">{tk?.band ? `${tk.band.floor} – ${tk.band.cap || "no buys"}` : tk?.mark_status ?? "—"}</span>
                </div>
              </div>
              {bandWarn && <div className="neg">Limit is {bandWarn}; it will be rejected.</div>}
              <button className={`btn ${side === "buy" ? "primary" : "sell"}`} data-testid="ticket-submit" onClick={submitTicket} disabled={!!busy || !token}>
                {side === "buy" ? "Buy" : "Sell"} {btc(l)} BTC @ {p || "—"}
              </button>
              <div className="dim" style={{ fontSize: 11.5 }}>
                Signed in this browser with your session key. Payoff per lot at expiry: {inst.option_type === "call" ? "max(S − K, 0)" : "max(K − S, 0)"} × 0.01.
                Short collateral per lot: {usd(collPerLot)} USDC.
              </div>
              <div className="dim" style={{ fontSize: 11.5 }}>
                Settlement: {inst.settlement}. Series state: <span data-testid="series-state">{inst.state}</span>
                {inst.state === "finalized" && inst.settlement_price != null && <> at {usd(inst.settlement_price)} · payoff per lot {inst.payoff_per_lot}</>}
                {inst.fallback_recorded && inst.state === "open" && <> · fallback price recorded (used only if no normal price by T+7 days)</>}
                {inst.state === "cancelled" && <> · no price by the deadline: collateral released, no payoff</>}.
              </div>
            </div>
          )}
        </section>
      </main>

      <section className="bottom">
        <div className="tabs">
          {(["positions", "open", "history", "trades", "balance"] as const).map((t) => (
            <button key={t} className={tab === t ? "on" : ""} data-testid={`tab-${t}`} onClick={() => setTab(t)}>
              {{ positions: "Positions", open: `Open orders (${openOrders.length})`, history: "Order history", trades: "Trades", balance: "Balance" }[t]}
            </button>
          ))}
        </div>
        <div className="scroll">
          {tab === "positions" && (
            <table>
              <thead>
                <tr>
                  <th className="l">Instrument</th>
                  <th>Size BTC</th>
                  <th>Avg price</th>
                  <th>Mark</th>
                  <th>Unrealized P&L (est.)</th>
                  <th>Realized P&L</th>
                  <th>Locked</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {positions.map((ps) => (
                  <tr key={ps.instrument_name}>
                    <td className="l num">{ps.instrument_name}</td>
                    <td className={`num ${ps.amount_lots > 0 ? "pos" : ps.amount_lots < 0 ? "neg" : ""}`}>{btc(ps.amount_lots)}</td>
                    <td className="num">{ps.average_price ?? "—"}</td>
                    <td className="num">{ps.mark_price ?? "—"}</td>
                    <td className={`num ${(ps.unrealized_pnl ?? 0) >= 0 ? "pos" : "neg"}`}>{ps.unrealized_pnl != null ? usd(ps.unrealized_pnl) : "—"}</td>
                    <td className={`num ${ps.realized_pnl >= 0 ? "pos" : "neg"}`}>{usd(ps.realized_pnl)}</td>
                    <td className="num">{usd(Number(ps.collateral_locked))}</td>
                    <td>
                      {ps.amount_lots !== 0 && ps.series_state === "open" && (
                        <>
                          <button className="btn small" data-testid={`close-${ps.instrument_name}`} onClick={() => closePosition(ps)} disabled={!!busy}>
                            Close
                          </button>{" "}
                          {(ps.mark_status !== "ok" || closeBlocked[ps.instrument_name]) && (
                            <button className="btn small link" data-testid={`manual-exit-${ps.instrument_name}`} onClick={() => void openManualExit(ps)}>
                              Manual exit
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
                {positions.length === 0 && (
                  <tr>
                    <td colSpan={8} className="empty">
                      No positions.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          {tab === "open" && (
            <table>
              <thead>
                <tr>
                  <th className="l">Instrument</th>
                  <th>Side</th>
                  <th>Limit</th>
                  <th>Size BTC</th>
                  <th>Filled</th>
                  <th>Pending</th>
                  <th>TIF</th>
                  <th>Signed by</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {openOrders.map((o) => (
                  <tr key={o.order_id}>
                    <td className="l num">{o.instrument_name}</td>
                    <td className={o.direction === "buy" ? "bid" : "ask"}>{o.direction}</td>
                    <td className="num">{o.limit_price}</td>
                    <td className="num">{btc(o.amount_lots)}</td>
                    <td className="num">{btc(o.filled_lots)}</td>
                    <td className="num">{btc(o.pending_lots)}</td>
                    <td>{o.time_in_force}</td>
                    <td>{o.signed_by}</td>
                    <td>
                      <button className="btn small" data-testid={`cancel-${o.nonce}`} onClick={() => cancel(o.nonce)} disabled={!!busy}>
                        Cancel
                      </button>{" "}
                      <button className="btn small link" onClick={() => cancelOnChain(o.nonce)} disabled={!!busy}>
                        Cancel on-chain
                      </button>
                    </td>
                  </tr>
                ))}
                {openOrders.length === 0 && (
                  <tr>
                    <td colSpan={9} className="empty">
                      No open orders.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          {tab === "history" && (
            <table>
              <thead>
                <tr>
                  <th className="l">Time</th>
                  <th className="l">Instrument</th>
                  <th>Side</th>
                  <th>Limit</th>
                  <th>Size BTC</th>
                  <th>Filled</th>
                  <th>Status</th>
                  <th className="l">Reason</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.order_id}>
                    <td className="l num dim">{new Date(o.creation_timestamp).toISOString().slice(11, 19)}</td>
                    <td className="l num">{o.instrument_name}</td>
                    <td className={o.direction === "buy" ? "bid" : "ask"}>
                      {o.direction}
                      {o.reduce_only ? " · RO" : ""}
                    </td>
                    <td className="num">{o.limit_price}</td>
                    <td className="num">{btc(o.amount_lots)}</td>
                    <td className="num">{btc(o.filled_lots)}</td>
                    <td data-testid={`status-${o.nonce}`}>{o.order_status}</td>
                    <td className="l dim">{o.cancel_reason ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {tab === "trades" && (
            <table>
              <thead>
                <tr>
                  <th className="l">Time</th>
                  <th className="l">Instrument</th>
                  <th>Side</th>
                  <th>Price</th>
                  <th>Size BTC</th>
                  <th>Role</th>
                  <th className="l">Counterparty</th>
                  <th>Status</th>
                  <th className="l">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {myTrades.map((t, i) => (
                  <tr key={`${t.fill_id}-${i}`}>
                    <td className="l num dim">{new Date(t.timestamp).toISOString().slice(11, 19)}</td>
                    <td className="l num">{t.instrument_name}</td>
                    <td className={t.direction === "buy" ? "bid" : "ask"}>{t.direction}</td>
                    <td className="num">{t.price}</td>
                    <td className="num">{btc(t.lots)}</td>
                    <td>{t.liquidity}</td>
                    <td className="l dim">{teamFlag(t.counterparty_team_maker)}</td>
                    <td>{t.status}</td>
                    <td className="l num">
                      {t.tx_hash ? cfg.local ? short(t.tx_hash) : <a href={`${cfg.explorer}/tx/${t.tx_hash}`} target="_blank" rel="noreferrer">{short(t.tx_hash)}</a> : "pending"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {tab === "balance" && balance && (
            <div style={{ padding: 12, maxWidth: 520 }}>
              <div className="kv">
                <span>Spendable (free)</span>
                <span className="num">{usd(Number(balance.free))}</span>
              </div>
              <div className="kv">
                <span>Reserved for open orders</span>
                <span className="num">{usd(Number(balance.reserve))}</span>
              </div>
              <div className="kv">
                <span>Locked as short collateral</span>
                <span className="num">{usd(Number(balance.locked))}</span>
              </div>
              <div className="kv">
                <span>Processing (settled series not yet credited)</span>
                <span className="num">{usd(Number(balance.pending_credit) + Number(balance.pending_release))}</span>
              </div>
              <div className="kv">
                <span>Clearing balance</span>
                <span className="num">{usd(Number(balance.balance))}</span>
              </div>
              <div className="dim" style={{ marginTop: 8 }}>
                Faucet and test subsidies are not trading profit. Test USDC has no value, and this test economy is not a mainnet risk engine.
              </div>
            </div>
          )}
        </div>
      </section>

      {wallet.prompt && (
        <div className="overlay">
          <div className="modal">
            <h4>Main wallet · {wallet.prompt.kind}</h4>
            <div className="muted">{wallet.prompt.label}</div>
            <div className="dim">Local test wallet {account && short(account)} on chain {CHAIN_ID}.</div>
            <div className="row2">
              <button className="btn" onClick={() => answerPrompt(false)}>
                Reject
              </button>
              <button className="btn primary" data-testid="prompt-approve" onClick={() => answerPrompt(true)}>
                Approve
              </button>
            </div>
          </div>
        </div>
      )}

      {manualExit && (
        <div className="overlay">
          <div className="modal">
            <h4>Manual exit · {manualExit.p.instrument_name}</h4>
            <div className="muted">
              Close {btc(Math.abs(manualExit.p.amount_lots))} BTC with one reduce-only IOC order signed by your main wallet. It expires in 60 s.
              The session band does not apply; your own price limit protects you. Counter orders keep their own rules.
            </div>
            <div className="kv">
              <span>Executable {manualExit.long ? "bids" : "asks"} now</span>
              <span className="num" data-testid="exit-best">
                {manualExit.quote.levels.length
                  ? manualExit.quote.levels
                      .slice(0, 3)
                      .map((l: any) => {
                        const who = teamLabel(l);
                        return `${l.price} × ${btc(l.lots)}${who ? ` (${who})` : ""}`;
                      })
                      .join(" · ")
                  : "none"}
              </span>
            </div>
            {manualExit.quote.not_executable_lots > 0 && (
              <div className="dim">
                {btc(manualExit.quote.not_executable_lots)} BTC in the book cannot fill now (their own band, mark or session rules) and is not shown.
              </div>
            )}
            <div className="kv">
              <span>Mark</span>
              <span className="num">
                {manualExit.quote.mark ?? "—"} ({manualExit.quote.mark_status}
                {manualExit.quote.band ? ` · band ${manualExit.quote.band.floor}–${manualExit.quote.band.cap}` : ""})
                {manualExit.quote.mark != null && Number(manualPrice) > 0 ? ` · your limit ${Number(manualPrice) - manualExit.quote.mark > 0 ? "+" : ""}${(Number(manualPrice) - manualExit.quote.mark).toFixed(2)} vs mark` : ""}
              </span>
            </div>
            {manualExit.quote.closable_lots < Math.abs(manualExit.p.amount_lots) && (
              <div className="dim">
                {btc(Math.abs(manualExit.p.amount_lots) - manualExit.quote.closable_lots)} BTC of this position is tied to your own resting orders or pending fills.
              </div>
            )}
            {manualExit.quote.blocked_by_own_order != null && (
              <div className="neg">
                Your own {manualExit.long ? "bid" : "ask"} at {manualExit.quote.blocked_by_own_order} is ahead in the book; an exit would stop at it. Cancel it first.
              </div>
            )}
            <div className="row2">
              <div className="field">
                <label>Amount (lots, max {exitCap(manualExit.p, manualExit.quote)})</label>
                <input className="num" data-testid="exit-lots" value={manualLots} onChange={(e) => setManualLots(e.target.value)} />
              </div>
              <div className="field">
                <label>{manualExit.long ? "Lowest price you accept" : "Highest price you accept"}</label>
                <input className="num" data-testid="exit-price" placeholder="you decide" value={manualPrice} onChange={(e) => setManualPrice(e.target.value)} />
              </div>
            </div>
            {!manualExit.best && <div className="neg">There is no executable counter order right now. Signing will not create liquidity.</div>}
            {manualExit.best &&
              Number(manualPrice) > 0 &&
              (manualExit.long ? Number(manualPrice) > manualExit.best.price : Number(manualPrice) < manualExit.best.price) && (
                <div className="neg">Your limit does not reach the best executable price ({manualExit.best.price}); nothing would fill.</div>
              )}
            <div className="row2">
              <button className="btn" onClick={() => setManualExit(null)}>
                Back
              </button>
              <button className="btn" onClick={() => void refreshManualExit()}>
                Refresh
              </button>
            </div>
            <button className="btn primary" data-testid="exit-sign" onClick={confirmManualExit} disabled={!manualExit.best || !!busy}>
              Sign with main wallet
            </button>
          </div>
        </div>
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.err ? "err" : ""}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
