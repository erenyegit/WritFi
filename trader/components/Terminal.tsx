"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import TerminalTour from "./TerminalTour";
import { parseSignature } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../../matcher/shared/abi.ts";
import {
  CHAIN_ID,
  ORDER_TYPES,
  TIF,
  eip712Domain,
  formatUsdc,
  loginMessage,
  orderToJson,
  premiumOf,
  type Address,
  type Hex,
  type Order,
} from "../../matcher/shared/orders.ts";
import { AccountPolls, pollGate, refreshThrough } from "../lib/account-poll";
import { ApiError, Channels, OutcomeUnknownError, READ_TIMEOUT_MS, rpc, WRITE_TIMEOUT_MS, writeOutcome } from "../lib/api";
import { cfg } from "../lib/config";
import { fmtDay, fmtSeconds, fmtStamp, fmtTime } from "../lib/format";
import { BookOrder, indexFresh, markText, mergeTickers, mergeTrades, QUOTE_MAX_AGE, quoteFresh, shownTrades, type Held } from "../lib/market";
import { closeExecution, orderStatus, tradeStatus } from "../lib/order-status";
import {
  RELAY_ERR,
  RELAY_STATUS_TEXT,
  clearPending,
  faucetUnits,
  grantId,
  grantJson,
  grantTyped,
  loadPending,
  PENDING_MS,
  randomNonce,
  relayDeadline,
  relayProblem,
  relaySubmit,
  revokeId,
  revokeJson,
  revokeTyped,
  savePending,
  sleep,
  waitRelay,
  type AccountRevoke,
  type PendingRelay,
  type RelayInfo,
  type RelayProblem,
  type RelayRecord,
  type RelayResult,
  type RelaySubmit,
  type RevokeSubmit,
  type SessionGrant,
} from "../lib/relay";
import {
  isOpenPosition,
  positionPhase,
  positionsFresh,
  positionsTabLabel,
  settlementUnknown,
  snapshotNote,
  unknownNote as unknownNoteFor,
  type PositionPhase,
} from "../lib/positions";
import { isLive, linkedSeries, liveExpiries, nearStrikes, nextExpiry, pickSeries, tradeStop } from "../lib/series";
import { forgetSession, loadSession, newSessionKey } from "../lib/session";
import { freeLots, restingEnd, restingText, ticketEffect } from "../lib/ticket";
import {
  AccountChangedError,
  answerPrompt,
  connectDev,
  connectInjected,
  disconnectWallet,
  isCurrentAccount,
  mainSignTypedData,
  mainWrite,
  publicClient,
  restoreWallet,
  useWallet,
} from "../lib/wallet";
import Modal from "./Modal";
import PayoffChart from "./PayoffChart";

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
  /** When the matcher answered (ms) and the time of its BTC index (s); an older matcher sends neither. */
  timestamp?: number;
  index_time?: number;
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
/** The gasless request shown in the banner; `sending`, `timeout` and `unknown` are this page's own states. */
type RelayJob = {
  kind: "grant" | "revoke";
  request_id: Hex;
  status: string;
  tx_hash: Hex | null;
  error: string | null;
  done: boolean;
};

/** At or below this the gasless join is offered first (0.001 ETH). */
const GAS_MIN = 10n ** 15n;
/** Below this a wallet cannot pay for one GIWA transaction (0.00001 ETH; one costs about 0.000005 to 0.00001). */
const GAS_TX_MIN = 10n ** 13n;
/** Session key lifetime, the same on the gas path and the gasless join. */
const SESSION_TTL = 24 * 3600;
const GAS_ETH = cfg.local ? "ETH on the local chain (Get gas)" : "GIWA Sepolia ETH";

const btc = (lots: number) => (lots / 100).toFixed(2);
const usd = (v: number, d = 2) => v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const at8 = (t: number) => {
  const d = new Date(t * 1000);
  return d.getUTCHours() === 8 && d.getUTCMinutes() === 0;
};
/** "Dec 4" for the weekly 08:00 UTC expiries, "Dec 1 14:30 UTC" for a short test series. */
const fmtExpiry = (t: number) => (at8(t) ? fmtDay(t) : `${fmtDay(t)} ${fmtTime(t)}`);
/** "Fri Dec 4 2026, 08:00 UTC" */
const fmtExpiryFull = (t: number) => {
  const d = new Date(t * 1000);
  return `${WEEKDAYS[d.getUTCDay()]} ${fmtDay(t)} ${d.getUTCFullYear()}, ${fmtTime(t)}`;
};
/** The contract as a person reads it: "BTC $61,000 Call · Dec 4". */
const titleOf = (i: { strike: number; option_type: "call" | "put"; expiry: number }) =>
  `BTC $${i.strike.toLocaleString("en-US")} ${i.option_type === "call" ? "Call" : "Put"} · ${fmtExpiry(i.expiry)}`;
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
const fmtWait = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `${Math.max(1, Math.ceil(s / 60))} min`);
const txLink = (hash: string) =>
  cfg.local ? (
    <span className="num">{short(hash)}</span>
  ) : (
    <a className="num" href={`${cfg.explorer}/tx/${hash}`} target="_blank" rel="noreferrer">
      {short(hash)}
    </a>
  );

type CloseResult = {
  orderId: string | null;
  lots: number;
  limit: number;
  filled: number;
  /** tUSDC received (closing a long) or paid (closing a short). */
  amount: number;
  avgPx: number | null;
  /** Against the position's average entry price; null without one. */
  pnl: number | null;
  remaining: number;
  released: number;
  status: string;
  reason: string | null;
  fillIds: string[];
};
type CloseFlow = {
  name: string;
  pi: Inst;
  long: boolean;
  /** Lots held when the dialog opened. */
  held: number;
  avg: number | null;
  lots: string;
  /** The user changed the amount; until then it follows what can be closed. */
  lotsTouched: boolean;
  limit: string;
  limitTouched: boolean;
  quote: any | null;
  quoteErr: string | null;
  /** "unknown": the order got no answer, so whether it closed anything is not known; Confirm is not offered again. */
  stage: "edit" | "sending" | "done" | "unknown";
  result: CloseResult | null;
  /** With stage "unknown": what the dialog says. */
  unknown?: string;
};
type CloseCalc = {
  ready: boolean;
  n: number | null;
  max: number;
  limit: number | null;
  suggested: number | null;
  estimate: number;
  estAvg: number | null;
  fillable: number;
  bound: number | null;
  estPnl: number | null;
  problem: string | null;
  manual: boolean;
  note: string | null;
};

/** Whether a CSS media query matches; false on the server and before the first effect. */
function useMedia(query: string): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const m = window.matchMedia(query);
    const update = () => setOn(m.matches);
    update();
    m.addEventListener("change", update);
    return () => m.removeEventListener("change", update);
  }, [query]);
  return on;
}

let nonceCounter = 0;
/** How long the automatic pick waits for a two-sided series near the index before it settles. */
const AUTO_PICK_MS = 30_000;

const newNonce = () => BigInt(Date.now()) * 1000n + BigInt(nonceCounter++ % 1000);

export default function Terminal() {
  const wallet = useWallet();
  const walletMenu = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    // The wallet menu closes on a click outside it or on Escape.
    const close = (e: Event) => {
      const m = walletMenu.current;
      if (!m?.open) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !m.contains(e.target as Node)) m.open = false;
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, []);
  const [instruments, setInstruments] = useState<Inst[]>([]);
  /** The last read of the instrument list failed. */
  const [listFailed, setListFailed] = useState(false);
  const [tickers, setTickers] = useState<Record<string, Held<Ticker>>>({});
  const [expiry, setExpiry] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /** The expiry whose series is still picked automatically (on load and after a roll); null once settled or after the user picks. */
  const [autoFor, setAutoFor] = useState<number | null>(null);
  /** When the automatic pick started; it gives up looking for a two-sided series after AUTO_PICK_MS. */
  const autoSince = useRef(0);
  /** The chain shows every strike of the expiry, not only those near the BTC index. */
  const [allStrikes, setAllStrikes] = useState(false);
  /** Seconds; ticks so that cut-offs move the view without a reload of the instrument list. */
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [bookFor, setBookFor] = useState<string | null>(null);
  const [book, setBook] = useState<{ bids: Level[]; asks: Level[]; publish_id: number }>({ bids: [], asks: [], publish_id: 0 });
  /** When the shown book arrived (ms); without the live socket it can be old. */
  const [bookAt, setBookAt] = useState(0);
  const [marketTrades, setMarketTrades] = useState<any[]>([]);
  const [wsUp, setWsUp] = useState(false);

  const [session, setSession] = useState<Session | null>(null);
  /** The account whose stored session key has been looked up and read on chain; until then (after a reload) the ticket waits instead of offering onboarding. */
  const [restoredFor, setRestoredFor] = useState<Address | null>(null);
  const [sessionOnChain, setSessionOnChain] = useState<{ expiry: number; revoked: boolean } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  /** The last read of the wallet and its session on GIWA failed. */
  const [chainFailed, setChainFailed] = useState(false);
  const [chainState, setChainState] = useState<{ eth: bigint; walletUsdc: bigint; clearing: bigint; faucetWait: number } | null>(null);
  const [balance, setBalance] = useState<any>(null);
  const [positions, setPositions] = useState<any[]>([]);
  /** The login token whose poll returned `positions` (null once polls keep failing); rows from an earlier session are a snapshot. */
  const [positionsFrom, setPositionsFrom] = useState<string | null>(null);
  /** When the account rows were last updated (ms). */
  const [accountAt, setAccountAt] = useState<number | null>(null);
  /** An order was sent and the rows do not show its effect yet: lots counted as free may be in use by it. */
  const [rowsBehind, setRowsBehind] = useState(false);
  const orderSentAt = useRef(0);
  const [openOrders, setOpenOrders] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [myTrades, setMyTrades] = useState<any[]>([]);
  /** The account the matcher has answered for at least once; until then the account tables say "loading", not "none". */
  const [loadedFor, setLoadedFor] = useState<Address | null>(null);
  const [tab, setTab] = useState<"positions" | "open" | "history" | "trades" | "balance">("positions");
  const [busy, setBusy] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: number; text: string; err?: boolean; unknown?: boolean }[]>([]);

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [lots, setLots] = useState("1");
  const [price, setPrice] = useState("");
  const [tif, setTif] = useState<"gtc" | "ioc">("gtc");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [manualExit, setManualExit] = useState<any | null>(null);
  const [manualPrice, setManualPrice] = useState("");
  const [manualLots, setManualLots] = useState("");
  /** Instruments where a normal Close found nothing executable inside the band. */
  const [closeBlocked, setCloseBlocked] = useState<Record<string, boolean>>({});
  /** The Close dialog: what closing returns now, then what filled. */
  const [closeFlow, setCloseFlow] = useState<CloseFlow | null>(null);
  /** undefined: not asked yet; null: this matcher has no relayer or did not answer. */
  const [relayInfo, setRelayInfo] = useState<RelayInfo | null | undefined>(undefined);
  const [relayJob, setRelayJob] = useState<RelayJob | null>(null);
  const [joinIssue, setJoinIssue] = useState<RelayProblem | null>(null);
  /** The gas path next to the gasless join; open by default on the local chain, where gas is free. */
  const [showGasPath, setShowGasPath] = useState(cfg.local);

  const channels = useRef<Channels | null>(null);
  const account = wallet.address;
  /** Stops every relay poll of the previous account. */
  const relayCtl = useRef(new AbortController());
  /** Only the latest gasless request updates the banner. */
  const relayJobId = useRef<Hex | null>(null);

  // `err` "unknown": an action whose outcome is not known (no answer); not
  // shown as a failure, and long enough to read what to check.
  const toast = useCallback((text: string, err: boolean | "unknown" = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, err: err === true, unknown: err === "unknown" }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), err === "unknown" ? 15_000 : err ? 7000 : 4500);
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
    let stop = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const ok = await loadInstruments().then(
        () => true,
        () => false,
      );
      if (stop) return;
      setListFailed(!ok);
      t = setTimeout(load, ok ? 15_000 : 3_000);
    };
    void load();
    const clock = setInterval(() => setNow(Date.now() / 1000), 5_000);
    return () => {
      stop = true;
      clearTimeout(t);
      clearInterval(clock);
    };
  }, [loadInstruments]);

  const expiries = useMemo(() => liveExpiries(instruments, now), [instruments, now]);
  const inst = instruments.find((i) => i.instrument_name === selected) ?? null;

  /** The contract named in the page link (`?instrument=BTC-…`), read once the list has loaded; null once handled. */
  const linked = useRef<string | null | undefined>(undefined);

  // Keep the view on a live expiry: the nearest one on load, and the next live
  // one when the shown expiry passes its cut-off or the selected series stops
  // trading (finalized, cancelled, hidden). The series is then picked again there.
  // A live contract named in the page link is opened on load instead, like a
  // pick of the user's, so the automatic pick never replaces it.
  useEffect(() => {
    if (!expiries.length) return;
    if (linked.current === undefined) linked.current = new URLSearchParams(window.location.search).get("instrument");
    if (linked.current) {
      const name = linked.current;
      linked.current = null;
      const l = linkedSeries(instruments, name, now);
      if (l && !selected) {
        setAutoFor(null);
        setExpiry(l.expiry);
        setSelected(l.instrument_name);
        return;
      }
      if (!l) toast(`${name} is not trading now; showing the series nearest the BTC index.`);
    }
    const selDead = !!selected && !(inst && isLive(inst, now));
    if (expiry != null && expiries.includes(expiry) && !selDead) return;
    const to = expiry != null && expiries.includes(expiry) ? expiry : nextExpiry(expiries, selDead && inst ? inst.expiry : (expiry ?? 0));
    setExpiry(to);
    if (!selected || selDead) {
      setSelected(null);
      setAutoFor(to);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiries, expiry, selected, inst, now]);

  const chainRows = useMemo(() => {
    const at = instruments.filter((i) => i.expiry === expiry);
    const strikes = [...new Set(at.map((i) => i.strike))].sort((a, b) => a - b);
    return strikes.map((k) => ({
      strike: k,
      call: at.find((i) => i.strike === k && i.option_type === "call"),
      put: at.find((i) => i.strike === k && i.option_type === "put"),
    }));
  }, [instruments, expiry]);

  /** Counts the rounds of ticker reads; they can overlap when answers are slow. */
  const tickerRound = useRef(0);
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      const round = ++tickerRound.current;
      const names = instruments.filter((i) => i.expiry === expiry || i.instrument_name === selected).map((i) => i.instrument_name);
      // Timed one by one: the round ends with its slowest answer.
      const res = await Promise.all(
        names.map((n) =>
          rpc<Ticker>("public/get_ticker", { instrument_name: n }).then(
            (t) => ({ ...t, round, received: Date.now() }),
            () => null,
          ),
        ),
      );
      // Set also when every read failed: the render then sees how old the held ones are.
      if (!stop) setTickers((prev) => mergeTickers(prev, res));
    };
    void poll();
    const t = setInterval(poll, 2_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [instruments, expiry, selected]);

  // The automatic pick (see pickSeries) settles on the first two-sided series;
  // until one is quoted, the closest strike stands in so the book still shows.
  // Without a two-sided series near the index it stops after AUTO_PICK_MS on
  // the closest strike, so a price move never switches the series later on.
  useEffect(() => {
    autoSince.current = Date.now();
  }, [autoFor]);
  useEffect(() => {
    if (autoFor == null) return;
    const pick = pickSeries(instruments, tickers, autoFor, now);
    if (!pick) return;
    setSelected(pick.name);
    if (pick.twoSided || Date.now() - autoSince.current > AUTO_PICK_MS) setAutoFor(null);
  }, [autoFor, instruments, tickers, now]);

  /** The contract the user clicked; any other one in the ticket was put there by the page. */
  const chosen = useRef<string | null>(null);
  /** A series the user picked: it replaces any automatic pick. */
  const chooseSeries = (name: string) => {
    setAutoFor(null);
    setFollow(null);
    chosen.current = name;
    setSelected(name);
  };
  /** The user is filling in the ticket: the contract in it stays. */
  const keepContract = () => setAutoFor(null);

  // An expiry tab carries the selection over: the same strike and type in the
  // new expiry, once its quote has arrived. Without that series, or without a
  // price on it, nothing stays selected, so the book and the ticket never show
  // a series of another expiry than the chain.
  const [follow, setFollow] = useState<string | null>(null);
  const switchExpiry = (e: number) => {
    setAutoFor(null);
    setExpiry(e);
    if (!inst) {
      setFollow(null);
      setAutoFor(e);
      return;
    }
    if (inst.expiry === e) return;
    const target = instruments.find((i) => i.expiry === e && i.strike === inst.strike && i.option_type === inst.option_type && isLive(i, now));
    setSelected(null);
    setFollow(target ? target.instrument_name : null);
  };
  useEffect(() => {
    if (!follow) return;
    const t = tickers[follow];
    if (!t) return;
    if (t.best_bid_price != null || t.best_ask_price != null) setSelected(follow);
    setFollow(null);
  }, [follow, tickers]);

  /** Reads the shown contract's book and trades over HTTP. */
  const readMarket = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!selected || !channels.current) return;
    let live = true;
    const order = new BookOrder();
    const show = (snapshot: typeof book) => {
      setBook(snapshot);
      setBookFor(selected);
      setBookAt(Date.now());
    };
    setBookFor(null);
    setBook({ bids: [], asks: [], publish_id: 0 });
    setMarketTrades([]);
    const read = () => {
      const usable = order.read();
      void rpc("public/get_order_book", { instrument_name: selected })
        .then((b) => live && usable() && show(b))
        .catch(() => undefined);
      void rpc("public/get_trade_history", { instrument_name: selected })
        .then((h) => live && setMarketTrades((t) => mergeTrades(t, h)))
        .catch(() => undefined);
    };
    readMarket.current = read;
    read();
    // Each message is a full book, so one that was missed needs no repair.
    const offBook = channels.current.subscribe(`orderbook.${selected}`, (d) => {
      order.pushed();
      show(d);
    });
    const offTrades = channels.current.subscribe(`trades.${selected}`, (d) => setMarketTrades((t) => mergeTrades(t, [d])));
    return () => {
      live = false;
      readMarket.current = null;
      offBook();
      offTrades();
    };
  }, [selected]);

  // Without the live socket the book and the trades are read like the tickers.
  // Once it is back it pushes the book at once, but not the trades missed meanwhile.
  useEffect(() => {
    readMarket.current?.();
    if (wsUp) return;
    const t = setInterval(() => readMarket.current?.(), 2_000);
    return () => clearInterval(t);
  }, [wsUp]);

  const tk = selected ? tickers[selected] : undefined;
  /** The selected contract's ticker while its answer is recent; prices and the band come from it only. */
  const tkNow = quoteFresh(tk, Date.now()) ? tk : undefined;
  // Keep the initial chain compact; IV and delta remain available on demand.
  const [showGreeks, setShowGreeks] = useState(false);
  const [showAccountDetails, setShowAccountDetails] = useState(false);
  const noDelta = !showGreeks;
  const noIv = !showGreeks;
  const sideCols = 5 - (noDelta ? 1 : 0) - (noIv ? 1 : 0);

  // The book opens centred on the spread for each contract, so a deep book
  // still shows the best ask and the best bid; later updates keep the user's scroll.
  const spreadRow = useRef<HTMLTableRowElement | null>(null);
  const centredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selected || centredFor.current === selected || (!book.asks.length && !book.bids.length)) return;
    const row = spreadRow.current;
    const box = row?.closest(".fill-inner") as HTMLElement | null;
    if (!row || !box) return;
    centredFor.current = selected;
    box.scrollTop = Math.max(0, row.offsetTop - (box.clientHeight - row.offsetHeight) / 2);
  }, [selected, book]);

  // ------------------------------------------------------------- account

  // Read through a ref: an action that set a new session key and then refreshes
  // from an older closure must still read the new key's state.
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  const readChain = useCallback(async () => {
    if (!account) return;
    const session = sessionRef.current;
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
    // The wallet moved to another account during the reads: these are not its numbers.
    if (!isCurrentAccount(account)) return;
    setChainState({ eth, walletUsdc, clearing: clearingBal, faucetWait: Number(wait) });
    // A newer key came in during the reads (the stored one after a reload, or
    // a new grant): its own read sets the session state, not this older one.
    if (sessionRef.current !== session) return;
    setSessionOnChain(sess ? { expiry: Number(sess[0]), revoked: sess[1] } : null);
    if (session) setRestoredFor(account);
  }, [account, session]);
  /** Never rejects: a failed read is said where the ticket waits for it, and the next one follows by itself. */
  const refreshChain = useCallback(async () => {
    try {
      await readChain();
      if (isCurrentAccount(account)) setChainFailed(false);
    } catch {
      if (isCurrentAccount(account)) setChainFailed(true);
    }
  }, [readChain, account]);

  // After a reload: the wallet comes back without a prompt, then its session
  // key from this browser, then the login (below) with that key.
  useEffect(() => {
    void restoreWallet().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!account) return;
    let live = true;
    void loadSession(account)
      .then((s) => {
        if (!live) return;
        setSession(s ? { signer: s.signer, expiry: s.expiry } : null);
        // No stored key: nothing to read on chain.
        if (!s) setRestoredFor(account);
      })
      .catch(() => live && setRestoredFor(account));
    return () => {
      live = false;
    };
  }, [account]);

  useEffect(() => {
    void refreshChain();
    const t = setInterval(() => void refreshChain(), 4_000);
    return () => clearInterval(t);
  }, [refreshChain]);

  const sessionActive = !!(session && sessionOnChain && !sessionOnChain.revoked && sessionOnChain.expiry > Date.now() / 1000);
  const restoring = !!account && restoredFor !== account;

  // The gasless relayer: what it offers this account today. Only an unknown
  // method (an older matcher) or "relay disabled" means there is none (null:
  // the gas path only). Any other failure (chain RPC hiccup, proxy 502,
  // network) keeps what is known and returns undefined.
  // Failed relay_info reads in a row; after 3 the gas path is shown as well (polling goes on).
  const [relayFails, setRelayFails] = useState(0);
  const loadRelayInfo = useCallback(async (): Promise<RelayInfo | null | undefined> => {
    if (!account) return undefined;
    try {
      const info = await rpc<RelayInfo>("public/relay_info", { account });
      if (!isCurrentAccount(account)) return undefined;
      setRelayInfo(info);
      setRelayFails(0);
      // A refusal that pointed to the gas path is lifted once the relayer can help again.
      if (info.enabled && info.budget.join_ok && (info.account?.joins_left_today ?? 1) > 0) setJoinIssue((j) => (j?.gasPath ? null : j));
      return info;
    } catch (e) {
      if (!(e instanceof ApiError && (e.code === -32601 || e.code === RELAY_ERR.DISABLED))) {
        setRelayFails((n) => n + 1);
        return undefined;
      }
      setRelayInfo(null);
      return null;
    }
  }, [account]);

  useEffect(() => {
    setRelayInfo(undefined);
    setRelayJob(null);
    setJoinIssue(null);
    relayJobId.current = null;
    if (!account) return;
    // A request sent before a reload is followed, not signed again.
    const ctl = new AbortController();
    relayCtl.current = ctl;
    const p = loadPending(account);
    if (p) void followRelay(account, p, null, true);
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, loadRelayInfo]);

  // Asked at once, then every 15 s during onboarding and every 60 s while a
  // session is active (Close session needs it too). A failed read is retried
  // sooner, with backoff.
  useEffect(() => {
    if (!account) return;
    let live = true;
    let fails = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const got = await loadRelayInfo();
      if (!live) return;
      fails = got === undefined ? fails + 1 : 0;
      const every = sessionActive ? 60_000 : 15_000;
      timer = setTimeout(tick, fails ? Math.min(every, 1_000 * 2 ** fails) : every);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [account, sessionActive, loadRelayInfo]);

  const relayOn = !!relayInfo?.enabled;

  const tokenRef = useRef<string | null>(null);
  tokenRef.current = token;
  /** Which account refresh answers may be shown, and when the shown positions stop being fresh. */
  const polls = useRef(new AccountPolls());

  const login = useCallback(async (): Promise<string> => {
    if (!account || !session) throw new Error("no session key");
    const mk = async () => {
      const ts = Date.now();
      const signature = await session.signer.signMessage({ message: loginMessage(account, session.signer.address, ts) });
      return { account, signer: session.signer.address, timestamp: ts, signature };
    };
    const r = await rpc<{ token: string }>("private/login", await mk());
    // A login that comes back after a switch in the wallet is not used.
    if (!isCurrentAccount(account)) throw new AccountChangedError();
    const prev = tokenRef.current;
    tokenRef.current = r.token;
    setToken(r.token);
    // A new login of the same session (matcher restart): the positions shown
    // came from this session, so they stay fresh. Any other login starts a new
    // session here, and a refresh still in flight from before it is dropped
    // (AccountPolls).
    if (prev) setPositionsFrom((f) => (f === prev ? r.token : f));
    else polls.current.newSession();
    channels.current?.setLogin(mk);
    return r.token;
  }, [account, session]);

  // One login at a time, shared by every call whose token was refused.
  const loginInFlight = useRef<Promise<string> | null>(null);
  const relogin = useCallback(() => {
    if (!loginInFlight.current) {
      const p: Promise<string> = login().finally(() => {
        if (loginInFlight.current === p) loginInFlight.current = null;
      });
      loginInFlight.current = p;
    }
    return loginInFlight.current;
  }, [login]);

  /**
   * Private call. After a matcher restart or the end of the login the token is
   * refused ("login required"): log in again with the session key (no wallet
   * prompt) and repeat the call once. The matcher checks the login before
   * anything else, so the refused attempt did nothing. Each attempt waits at
   * most `timeoutMs` for its answer (a read by default).
   */
  const priv = useCallback(
    async <T = any,>(method: string, params: unknown = {}, timeoutMs = READ_TIMEOUT_MS): Promise<T> => {
      const used = tokenRef.current;
      if (!used) throw new Error("not logged in");
      try {
        return await rpc<T>(method, params, used, timeoutMs);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== -32001) throw e;
        return rpc<T>(method, params, await relogin(), timeoutMs);
      }
    },
    [relogin],
  );

  /**
   * An order or a cancel. Without its answer (none within WRITE_TIMEOUT_MS, a
   * lost connection, a proxy error page) it may have gone through: that is an
   * OutcomeUnknownError, never a plain failure. A login on the way that gets
   * no answer means the call itself was never sent.
   */
  const privWrite = async <T = any,>(method: string, params: unknown): Promise<T> => {
    try {
      return await priv<T>(method, params, WRITE_TIMEOUT_MS);
    } catch (e) {
      throw writeOutcome(e, method);
    }
  };

  // Log in while a session is active and there is no token. A failed login
  // (matcher down or restarting) is retried with backoff instead of leaving
  // the account side dead until the page is reloaded.
  const [loginRetry, setLoginRetry] = useState(0);

  // Another account in the wallet (a switch in MetaMask): from this render on,
  // nothing of the previous account's is shown or used. Reset while rendering,
  // so no frame shows the new address with the old session, token or tables.
  // The previous account's session key stays stored in this browser for when
  // it comes back; it signs nothing while another account is selected.
  const [shownFor, setShownFor] = useState<Address | null>(account);
  if (shownFor !== account) {
    setShownFor(account);
    // Looked up again for this account, also when it is the one shown before
    // the switch (A -> B -> A): until then the ticket waits and the tables say
    // "loading", instead of offering onboarding or "none".
    setRestoredFor(null);
    setLoadedFor(null);
    setSession(null);
    setSessionOnChain(null);
    setToken(null);
    tokenRef.current = null;
    setChainState(null);
    setChainFailed(false);
    setAccountAt(null);
    setRowsBehind(false);
    setBalance(null);
    setPositions([]);
    setPositionsFrom(null);
    setOpenOrders([]);
    setOrders([]);
    setMyTrades([]);
    setManualExit(null);
    setCloseFlow(null);
    setCloseBlocked({});
    setRelayFails(0);
    setLoginRetry(0);
    // The previous account's login still in flight is not shared with this one.
    loginInFlight.current = null;
  }

  // The live socket drops the previous account's login, and says so once.
  const lastAccount = useRef<Address | null>(account);
  useEffect(() => {
    const prev = lastAccount.current;
    lastAccount.current = account;
    if (prev && account && prev.toLowerCase() !== account.toLowerCase())
      toast(`Wallet switched to ${short(account)}. Showing its balance, orders and session; ${short(prev)} places no orders from this page now.`);
    if (!account) return;
    return () => channels.current?.setLogin(null);
  }, [account, toast]);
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

  // Every read waits at most READ_TIMEOUT_MS. Polls that keep failing or go
  // unanswered (matcher down, key refused, a connection held open) leave the
  // rows a snapshot. An answer is not shown after a switch in the wallet, once
  // a newer session has logged in, or when a refresh started later has
  // already been shown (AccountPolls).
  const refreshAccount = useCallback(async () => {
    if (!token || !account) return;
    const asked = Date.now();
    await refreshThrough(
      polls.current,
      () =>
        Promise.all([
          priv("private/get_balance", {}),
          priv("private/get_positions", {}),
          priv("private/get_open_orders", {}),
          priv("private/get_orders", { limit: 50 }),
          priv("private/get_trades", {}),
        ]),
      ([b, p, o, h, t]) => {
        setBalance(b);
        setPositions(p);
        // The token in use when the answers came back: priv may have logged in
        // again (same session) on the way; after Close session it is null.
        setPositionsFrom(tokenRef.current);
        setOpenOrders(o);
        setOrders(h);
        setMyTrades(t);
        setLoadedFor(account);
        setAccountAt(Date.now());
        if (asked >= orderSentAt.current) setRowsBehind(false);
      },
      () => setPositionsFrom(null),
      () => isCurrentAccount(account),
    );
  }, [token, account, priv]);

  useEffect(() => {
    if (!token || !account || !channels.current) return;
    // One poll at a time. A failed one (matcher restarting, network) is tried
    // again on the next tick; a tick that finds the previous one unanswered
    // counts a missed round instead of piling up requests on a matcher that
    // holds them open. An account event while one is in flight asks for one
    // more right after it.
    const gate = pollGate(refreshAccount, () => {
      if (polls.current.overdue()) setPositionsFrom(null);
    });
    gate.tick();
    const t = setInterval(gate.tick, 1_500);
    const off = [
      channels.current.subscribe(`${account}.orders`, gate.nudge),
      channels.current.subscribe(`${account}.trades`, gate.nudge),
      channels.current.subscribe(`${account}.balances`, (b) => setBalance(b)),
    ];
    return () => {
      gate.stop();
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
      if (e instanceof OutcomeUnknownError) {
        // Not a failure: it may have gone through. The tables show it once the matcher answers.
        toast(`${label}: ${e.message}.`, "unknown");
        void refreshAccount().catch(() => undefined);
      } else toast(`${label}: ${e.shortMessage ?? e.message}`, true);
    } finally {
      setBusy(null);
      void refreshChain();
    }
  };

  /** Too little ETH for even one transaction; a low balance above this is still tried. */
  const noGas = !!chainState && chainState.eth < GAS_TX_MIN;

  /** A transaction from the main wallet: say so instead of letting the wallet fail on gas. */
  const requireGas = (what: string) => {
    if (noGas)
      throw new Error(`${what} is a transaction from your wallet and needs ${GAS_ETH} for gas; this wallet has ${chainState!.eth === 0n ? "none" : "too little"}`);
  };

  const getGas = () =>
    run("Get gas", async () => {
      await rpc("dev/fund_eth", { address: account });
      toast("Local gas added to this wallet");
    });

  const getUsdc = () =>
    run("Get test USDC", async () => {
      requireGas("The faucet");
      if (!account) return;
      await mainWrite("Get test USDC (faucet)", { address: cfg.token, abi: tokenAbi, functionName: "faucet" }, account);
      toast("25,000 test USDC added to your wallet");
    });

  const depositAndSession = () =>
    run(chainState && chainState.walletUsdc === 0n ? "Start session" : "Deposit and start session", async () => {
      if (!account || !chainState) return;
      requireGas(chainState.walletUsdc === 0n ? "Starting a session this way" : "The deposit");
      const amount = chainState.walletUsdc;
      const expiry = Math.floor(Date.now() / 1000) + SESSION_TTL;
      // Stored only once the wallet has sent the transaction: a refused prompt
      // leaves the previous key in place, and a reload while it is being
      // confirmed still finds the new one.
      const key = generatePrivateKey();
      const signer = privateKeyToAccount(key);
      // The transaction is on its way by then, so a browser that cannot store it only loses it on a reload.
      const storeKey = () =>
        newSessionKey(account, expiry, key).catch(() => toast("This browser did not store the session key: after a reload you will need a new session.", true));
      if (amount === 0n) {
        // Funds are already in the clearing account (a session ended or was
        // revoked): only a new session key is needed, one transaction.
        await mainWrite(
          "Authorize a new session key (24 h)",
          {
            address: cfg.clearing,
            abi: clearingAbi,
            functionName: "authorizeSession",
            args: [signer.address, BigInt(expiry)],
          },
          account,
          storeKey,
        );
        if (isCurrentAccount(account)) setSession({ signer, expiry });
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
      }, account);
      const { r, s: ss, v, yParity } = parseSignature(sig);
      const vv = Number(v ?? BigInt(27 + (yParity ?? 0)));
      await mainWrite(
        "Deposit and authorize session key (24 h)",
        {
          address: cfg.clearing,
          abi: clearingAbi,
          functionName: "depositWithPermit",
          args: [amount, deadline, vv, r, ss, signer.address, BigInt(expiry)],
        },
        account,
        storeKey,
      );
      // The key is stored for this account either way; it is shown only while the wallet is still on it.
      if (isCurrentAccount(account)) setSession({ signer, expiry });
      toast("Deposited. Session key active for 24 h");
    });

  // ------------------------------------------------------ gasless (relayer)

  const showJob = (kind: RelayJob["kind"], requestId: Hex, r: { status: string; tx_hash?: Hex | null; error?: string | null }, done = false) => {
    if (relayJobId.current?.toLowerCase() !== requestId.toLowerCase()) return;
    setRelayJob((j) => ({
      kind,
      request_id: requestId,
      status: r.status,
      tx_hash: r.tx_hash ?? (j?.request_id === requestId ? j.tx_hash : null),
      error: r.error ?? null,
      done,
    }));
  };

  /** What the chain says, whatever the relayer reported: the grant's key is live, or the revoked key is revoked. */
  const landedOnChain = async (acct: Address, p: PendingRelay) => {
    const [expiry, revoked] = (await publicClient
      .readContract({ address: cfg.clearing, abi: clearingAbi, functionName: "sessions", args: [acct, p.session_key] })
      .catch(() => [0n, false])) as readonly [bigint, boolean];
    return p.kind === "grant" ? !revoked && Number(expiry) > Date.now() / 1000 : revoked;
  };

  /** Bring the page in line with a final request: after a grant, wait until the chain shows the key and make it the session. */
  const settleRelay = async (acct: Address, p: PendingRelay, { outcome, record }: RelayResult, signal: AbortSignal): Promise<RelayResult> => {
    if (outcome === "aborted") return { outcome, record };
    if (outcome === "unknown") {
      clearPending(acct, p.request_id);
      showJob(p.kind, p.request_id, { status: "unknown" }, true);
      return { outcome, record };
    }
    const ok = outcome === "confirmed" || (await landedOnChain(acct, p));
    if (ok) {
      clearPending(acct, p.request_id);
      showJob(p.kind, p.request_id, { ...record, status: "confirmed" }, true);
      if (p.kind === "grant") {
        for (let i = 0; i < 10 && !signal.aborted && !(await landedOnChain(acct, p)); i++) await sleep(1_000, signal);
        const s = await loadSession(acct);
        if (!signal.aborted && isCurrentAccount(acct) && s && s.signer.address.toLowerCase() === p.session_key.toLowerCase()) setSession({ signer: s.signer, expiry: s.expiry });
      }
      void loadRelayInfo();
      return { outcome: "confirmed", record };
    }
    // Final: it failed, or its window passed and nothing can land any more.
    clearPending(acct, p.request_id);
    showJob(p.kind, p.request_id, { ...record, status: outcome === "timeout" ? "timeout" : record?.status ?? "failed" }, true);
    void loadRelayInfo();
    return { outcome, record };
  };

  /**
   * Follow one relayed request until it is final, then bring the page in line
   * (the login follows from there, as on the gas path). With no final answer
   * after 90 s it returns "timeout" but keeps following in the background
   * until the request's window ends, so the banner stays in flight and Join
   * stays off; `final` resolves then (at once for any other outcome).
   */
  const followRelay = async (acct: Address, p: PendingRelay, first: RelaySubmit | null, maybeUnknown: boolean) => {
    // After a switch in the wallet, the request stays saved for its account
    // and is followed again when that account is shown; this page leaves it.
    if (!isCurrentAccount(acct)) {
      const gone: RelayResult = { outcome: "aborted", record: null };
      return { ...gone, final: Promise.resolve(gone) };
    }
    const signal = relayCtl.current.signal;
    relayJobId.current = p.request_id;
    showJob(p.kind, p.request_id, first ?? { status: maybeUnknown ? "checking" : "queued" });
    const onUpdate = (r: RelayRecord) => showJob(p.kind, p.request_id, r);
    const res = await waitRelay(p.request_id, onUpdate, { signal, maybeUnknown });
    if (res.outcome !== "timeout") {
      const done = await settleRelay(acct, p, res, signal);
      return { ...done, final: Promise.resolve(done) };
    }
    const final = waitRelay(p.request_id, onUpdate, {
      signal,
      maybeUnknown: maybeUnknown && !res.record,
      timeoutMs: p.at + PENDING_MS - Date.now(),
      intervalMs: 5_000,
    }).then((r) => settleRelay(acct, p, { outcome: r.outcome, record: r.record ?? res.record }, signal));
    return { ...res, final };
  };

  // Judged by the key in use, which stays the last authorized one until a new
  // grant is final: a failed renewal is still a renewal and never claims the faucet.
  const renewing = !!sessionOnChain && sessionOnChain.expiry > 0 && !sessionOnChain.revoked && !sessionActive;

  /**
   * Join with an empty wallet: one EIP-712 signature authorizes a new session
   * key and (first time) credits the faucet amount straight into the trading
   * balance; the relayer pays the gas. A renewal never claims the faucet.
   */
  const joinGasless = (noFaucet = false) =>
    run(renewing ? "Renew session" : "Join without gas", async () => {
      if (!account || !chainState) return;
      setJoinIssue(null);
      const fail = (pr: RelayProblem) => {
        if (isCurrentAccount(account)) setJoinIssue(pr);
        throw new Error(pr.text);
      };
      const got = await loadRelayInfo();
      const info = got === undefined ? relayInfo : got;
      if (info === undefined) return fail({ text: "Could not reach the gasless relayer. Nothing was signed; try again" });
      if (!info?.enabled) return fail({ text: "The gasless relayer is switched off right now", gasPath: true });
      const now = Math.floor(Date.now() / 1000);
      const expiry = now + Math.min(SESSION_TTL, info.max_session_ttl_s || SESSION_TTL);
      const claimFaucet = !noFaucet && !renewing && !!info.account?.faucet_ready && chainState.clearing < faucetUnits(info);
      // The new key is stored only once the wallet has signed: a refused
      // prompt leaves the previous key in place.
      const key = generatePrivateKey();
      const signer = privateKeyToAccount(key);
      const grant: SessionGrant = {
        account,
        sessionKey: signer.address,
        sessionExpiry: BigInt(expiry),
        claimFaucet,
        deadline: relayDeadline(info),
        nonce: randomNonce(),
      };
      const signature = await mainSignTypedData(
        claimFaucet
          ? "Join without gas: authorize a 24 h session key and credit 25,000 test USDC to your trading balance. Writ pays the gas."
          : "Authorize a 24 h session key. Writ pays the gas.",
        grantTyped(grant),
        account,
      );
      await newSessionKey(account, expiry, key);
      let p: PendingRelay = { kind: "grant", request_id: grantId(grant), session_key: signer.address, expiry, claim_faucet: claimFaucet, at: Date.now() };
      savePending(account, p);
      if (isCurrentAccount(account)) {
        relayJobId.current = p.request_id;
        showJob("grant", p.request_id, { status: "sending" });
      }
      let first: RelaySubmit | null = null;
      try {
        first = await relaySubmit<RelaySubmit>("public/relay_session_grant", { grant: grantJson(grant), signature });
      } catch (e) {
        if (e instanceof ApiError) {
          clearPending(account, p.request_id);
          if (isCurrentAccount(account)) setRelayJob(null);
          void loadRelayInfo();
          return fail(relayProblem(e));
        }
        // No answer at all: the request may still have arrived. Its id is
        // known, so look it up below instead of asking for a new signature.
      }
      if (first && first.request_id.toLowerCase() !== p.request_id.toLowerCase()) {
        clearPending(account, p.request_id);
        p = { ...p, request_id: first.request_id };
        savePending(account, p);
      }
      // The session switches to the new key when the grant is final (settleRelay).
      const done = ({ outcome, record }: RelayResult): RelayProblem | null => {
        if (outcome === "confirmed") {
          setJoinIssue(null);
          toast(claimFaucet ? "Joined without gas: 25,000 test USDC in your trading balance, session key active for 24 h" : "Session key active for 24 h. Writ paid the gas");
        } else if (outcome === "unknown") {
          return { text: "The relayer did not receive the request. Nothing was sent; sign again", retry: true };
        } else if (outcome === "timeout") {
          return { text: "The request was not confirmed before its deadline. Nothing changed; sign again", retry: true };
        } else if (outcome === "failed") {
          const err = record?.error ?? "";
          return {
            text: `The relayer's transaction ${RELAY_STATUS_TEXT[record?.status ?? "failed"] ?? record?.status}${err ? `: ${err}` : ""}. Nothing changed; sign again`,
            noFaucet: claimFaucet && /faucet/i.test(err),
            retry: true,
          };
        }
        return null;
      };
      const f = await followRelay(account, p, first, !first);
      if (f.outcome === "timeout") {
        void f.final.then((r) => {
          const pr = done(r);
          if (pr) setJoinIssue(pr);
        });
        return fail({
          text: "No confirmation after 90 s. The request is processed at most once; this page keeps following it until its deadline, also after a reload, and Join stays off until then",
        });
      }
      const pr = done(f);
      if (pr) fail(pr);
    });

  // --------------------------------------------------------------- orders

  /** The account refresh that follows the last order sent; it never rejects. */
  const afterOrder = useRef<Promise<void>>(Promise.resolve());
  const rejectText = (reason: string) => (reason === "trading_closed" ? "trading in this contract has stopped" : reason);

  const submitTicket = () =>
    run("Order", async () => {
      if (!inst) return;
      const l = Number(lots);
      const p = Number(price);
      if (!(l >= 1) || !Number.isInteger(l)) throw new Error("amount must be whole lots (0.01 BTC each)");
      if (!(p >= 1) || !Number.isInteger(p)) throw new Error("price must be a whole USDC per BTC");
      const end = restingEnd(Date.now() / 1000, tradeStop(inst), sessionOnChain?.expiry ?? null);
      const r = await signAndSendFor(inst, {
        seriesId: BigInt(inst.series_id),
        isBuy: side === "buy",
        lots: BigInt(l),
        limitPrice: BigInt(p),
        tif: tif === "gtc" ? TIF.GTC : TIF.IOC,
        reduceOnly: tif === "ioc" && reduceOnly,
      });
      if (r.status === "rejected") {
        toast(`Order rejected: ${rejectText(r.reason)}`, true);
        return;
      }
      const legs = r.fills.flatMap((f: any) => f.legs) as { lots: number; price: number }[];
      const got = legs.reduce((a, x) => a + x.lots, 0);
      const amount = legs.reduce((a, x) => a + x.lots * x.price, 0) / 100;
      const rest = l - got;
      // Only an order the matcher still holds open rests in the book; a
      // cancelled one (an IOC remainder, or a self-match) says why.
      const st = r.order?.order_status ?? r.status;
      const why =
        r.reason === "self_match"
          ? "your own resting order is the best price; cancel it first"
          : r.reason === "ioc_remainder"
            ? "IOC cancels what does not fill at once"
            : r.reason ?? st;
      const restText = rest <= 0 ? "" : st === "open" ? `; ${btc(rest)} BTC rests in the book at ${p}, ${restingText(end)}` : `; the other ${btc(rest)} BTC was cancelled (${why})`;
      // Matched is not traded yet: the chain still decides the fill, and can execute less or none of it.
      if (got) toast(`Matched, awaiting confirmation: ${side} ${btc(got)} BTC for ${usd(amount)} tUSDC${restText}`);
      else if (st === "open") toast(`Order rests in the book: ${btc(l)} BTC at ${p}, ${restingText(end)}`);
      else toast(`Nothing filled: ${why}`, r.reason === "self_match");
      // The button stays off until the rows show this order, so the next one is priced with it.
      await afterOrder.current;
    });

  const cancel = (nonce: string) =>
    run("Cancel", async () => {
      if (!isCurrentAccount(account)) throw new AccountChangedError();
      const r = await privWrite("private/cancel", { nonce });
      if (!r.ok) throw new Error(r.reason);
      toast(`Cancelled ${r.remaining_cancelled} lot(s)`);
      void refreshAccount().catch(() => undefined);
    });

  const cancelOnChain = (nonce: string) =>
    run("Cancel on-chain", async () => {
      requireGas("Cancel on-chain");
      if (!account) return;
      await mainWrite("Close this order on-chain", { address: cfg.clearing, abi: clearingAbi, functionName: "cancelOrders", args: [[BigInt(nonce)]] }, account);
      toast("Order closed on-chain");
    });

  const cancelAllOnChain = () =>
    run("Cancel all on-chain", async () => {
      requireGas("Cancel all on-chain");
      if (!account) return;
      await mainWrite("Invalidate every order signed so far", { address: cfg.clearing, abi: clearingAbi, functionName: "bumpEpoch" }, account);
      toast("All signed orders invalidated");
    });

  /**
   * Close, in two steps: the dialog first shows what closing would return now
   * (from the counter orders this session order can reach, inside its band)
   * and the least it accepts; Confirm sends one reduce-only IOC order signed
   * by the session key. The same dialog then shows what filled.
   */
  // `left`: what the previous close in this dialog left open. The positions
  // read from the chain lag until that fill lands on GIWA, so it caps them.
  const openClose = (ps: any, left?: number) => {
    const pi = instruments.find((i) => i.instrument_name === ps.instrument_name);
    if (!pi || !account) return;
    chooseSeries(pi.instrument_name);
    const held = left != null ? Math.min(Math.abs(ps.amount_lots), left) : Math.abs(ps.amount_lots);
    setCloseFlow({
      name: pi.instrument_name,
      pi,
      long: ps.amount_lots > 0,
      held,
      avg: ps.average_price != null ? Number(ps.average_price) : null,
      lots: String(Math.min(held, 100)),
      lotsTouched: false,
      limit: "",
      limitTouched: false,
      quote: null,
      quoteErr: null,
      stage: "edit",
      result: null,
    });
  };

  const confirmClose = (c: CloseCalc) =>
    run("Close", async () => {
      const f = closeFlow;
      if (!f || f.stage !== "edit" || !c.ready || c.n == null || c.limit == null) return;
      if (!isCurrentAccount(account)) throw new AccountChangedError();
      setCloseFlow({ ...f, stage: "sending" });
      let r: any;
      try {
        r = await signAndSendFor(f.pi, {
          seriesId: BigInt(f.pi.series_id),
          isBuy: !f.long,
          lots: BigInt(c.n),
          limitPrice: BigInt(c.limit),
          tif: TIF.IOC,
          reduceOnly: true,
        });
      } catch (e) {
        if (e instanceof OutcomeUnknownError) {
          // It may have closed lots: the dialog says so instead of offering Confirm again.
          const unknown = `${e.noAnswer.message.replace(/^./, (x) => x.toUpperCase())}, so whether this close went through is not known: it may have. Positions and Trade history show it once the matcher answers; check them before closing again.`;
          setCloseFlow((x) => (x && x.name === f.name && x.stage === "sending" ? { ...x, stage: "unknown", unknown } : x));
          void refreshAccount().catch(() => undefined);
          return;
        }
        setCloseFlow((x) => (x && x.name === f.name && x.stage === "sending" ? { ...x, stage: "edit" } : x));
        throw e;
      }
      if (!isCurrentAccount(account)) return;
      const legs = r.fills.flatMap((x: any) => x.legs) as { lots: number; price: number }[];
      const filled = legs.reduce((a, l) => a + l.lots, 0);
      const amount = legs.reduce((a, l) => a + l.lots * l.price, 0) / 100;
      const result: CloseResult = {
        orderId: r.order?.order_id ?? null,
        lots: c.n,
        limit: c.limit,
        filled,
        amount,
        avgPx: filled ? (amount * 100) / filled : null,
        pnl: f.avg != null && filled ? (f.long ? amount - (f.avg * filled) / 100 : (f.avg * filled) / 100 - amount) : null,
        remaining: f.held - filled,
        released: f.long ? 0 : filled * Number(f.pi.collateral_per_lot),
        status: r.status,
        reason: r.reason ?? null,
        fillIds: r.fills.map((x: any) => x.fill_id),
      };
      setCloseFlow((x) => (x && x.name === f.name ? { ...x, stage: "done", result } : x));
      // Nothing traded for a band or mark reason: the main-wallet exit is offered next to Close.
      if (filled === 0 && (r.status !== "rejected" || ["price_band", "mark_unavailable", "bad_price"].includes(r.reason)))
        setCloseBlocked((b) => ({ ...b, [f.name]: true }));
    });

  // While the dialog waits for Confirm, the prices it shows follow the book.
  useEffect(() => {
    if (!closeFlow || closeFlow.stage !== "edit" || !account) return;
    const { name, long } = closeFlow;
    const acct = account;
    let live = true;
    const load = async () => {
      try {
        const q = await priv("private/get_exit_quote", { instrument_name: name, direction: long ? "sell" : "buy" });
        if (!live || !isCurrentAccount(acct)) return;
        setCloseFlow((f) => {
          if (!f || f.name !== name || f.stage !== "edit") return f;
          const cap = Math.min(f.held, 100, q.closable_lots ?? f.held);
          const lots = !f.lotsTouched && cap >= 1 ? String(cap) : f.lots;
          return { ...f, quote: q, quoteErr: null, lots };
        });
      } catch (e: any) {
        if (live) setCloseFlow((f) => (f && f.name === name && f.stage === "edit" ? { ...f, quoteErr: e.message ?? String(e) } : f));
      }
    };
    void load();
    const t = setInterval(load, 2_500);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeFlow?.name, closeFlow?.stage, account, priv]);

  const signAndSendFor = async (pi: Inst, o: Omit<Order, "account" | "signer" | "nonce" | "epoch" | "expiry">, opts: { main?: boolean; expirySec?: number } = {}) => {
    if (!account || !token) throw new Error("not ready");
    if (!isCurrentAccount(account)) throw new AccountChangedError();
    // The page's clock moves in steps; this is the moment that counts.
    if (!isLive(pi, Date.now() / 1000)) throw new Error(`trading in this contract stopped at ${fmtSeconds(tradeStop(pi))}; nothing was signed`);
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
      ? await mainSignTypedData("Sign one reduce-only exit order with your main wallet", typed, account)
      : await session!.signer.signTypedData(typed);
    // The wallet moved to another account since this order was started: the
    // previous account's session places nothing.
    if (!isCurrentAccount(account)) throw new AccountChangedError();
    // Until a refresh asked for after this one is shown, the rows do not know the order.
    const sent = () => {
      orderSentAt.current = Date.now();
      setRowsBehind(true);
    };
    sent();
    try {
      return await privWrite("private/order", { order: orderToJson(order), signature });
    } finally {
      sent();
      afterOrder.current = refreshAccount().catch(() => undefined);
    }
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
    const acct = account;
    const quote = await loadExitQuote(p).catch((e) => {
      toast(`Exit quote failed: ${e.message}`, true);
      return null;
    });
    // A quote that comes back after a switch in the wallet is the previous account's.
    if (!quote || !isCurrentAccount(acct)) return;
    setManualExit({ p, pi, best: quote.levels[0] ?? null, long, quote, ticker: tickers[p.instrument_name] });
    // The user sets the worst price; nothing is suggested. Size defaults to the position (max 100 lots per order).
    setManualPrice("");
    setManualLots(String(Math.max(0, exitCap(p, quote))));
  };

  // At most: the closable lots (not tied to own orders), what one order can fill (10 makers), 100 per order.
  const exitCap = (p: any, quote: any) => Math.min(Math.abs(p.amount_lots), 100, quote?.closable_lots ?? Math.abs(p.amount_lots), quote?.single_order_lots || 100);

  const refreshManualExit = async () => {
    if (!manualExit) return null;
    const acct = account;
    const quote = await loadExitQuote(manualExit.p).catch(() => null);
    if (!isCurrentAccount(acct)) throw new AccountChangedError();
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
      ).catch((e) => {
        // It may have gone through: the dialog does not stay open with Confirm (run says what to check).
        if (e instanceof OutcomeUnknownError) setManualExit(null);
        throw e;
      });
      setManualExit(null);
      if (r.status === "rejected") {
        toast(`Manual exit rejected: ${r.reason}`, true);
        return;
      }
      const filled = r.fills.reduce((a: number, f: any) => a + f.legs.reduce((x: number, l: any) => x + l.lots, 0), 0);
      toast(filled ? `Manual exit matched ${filled} lot(s), awaiting confirmation` : "Nothing filled: the counter orders changed before your order arrived.", !filled);
    });

  /**
   * Close the session. With the relayer: one signature, no gas; the matcher
   * cancels the key's open orders and refuses it at once, then the relayer
   * revokes it on chain. Without it: the direct revokeSession transaction.
   */
  const revokeSession = () =>
    run(relayOn ? "Close session" : "Revoke session", async () => {
      if (!account || !session) return;
      const key = session.signer.address;
      const forgetLocal = async () => {
        await forgetSession(account);
        // After a switch in the wallet, the page shows another account: leave its session alone.
        if (!isCurrentAccount(account)) return;
        channels.current?.setLogin(null);
        setSession(null);
        setToken(null);
      };
      // Without a known relayer, ask once more before the gas path: a failed
      // read must not leave a wallet without gas unable to close.
      let info = relayInfo;
      if (!info?.enabled) {
        const got = await loadRelayInfo();
        if (got !== undefined) info = got;
      }
      if (!info?.enabled) {
        if (info === undefined && noGas) throw new Error("Could not reach the gasless relayer. Nothing was signed; try again in a moment");
        requireGas("Revoking the session key on chain");
        await mainWrite("Revoke this session key", { address: cfg.clearing, abi: clearingAbi, functionName: "revokeSession", args: [key] }, account);
        await forgetLocal();
        toast("Session key revoked");
        return;
      }
      const revoke: AccountRevoke = { account, sessionKey: key, bumpEpoch: false, deadline: relayDeadline(info), nonce: randomNonce() };
      const signature = await mainSignTypedData("Close session: revoke this session key and cancel its open orders. Writ pays the gas.", revokeTyped(revoke), account);
      // Saved before the submit: a lost answer or a reload follows this
      // request by its id instead of signing again.
      let p: PendingRelay = { kind: "revoke", request_id: revokeId(revoke), session_key: key, expiry: session.expiry, claim_faucet: false, at: Date.now() };
      savePending(account, p);
      if (isCurrentAccount(account)) {
        relayJobId.current = p.request_id;
        showJob("revoke", p.request_id, { status: "sending" });
      }
      let r: RevokeSubmit | null = null;
      try {
        r = await relaySubmit<RevokeSubmit>("public/relay_revoke", { revoke: revokeJson(revoke), signature });
      } catch (e) {
        if (e instanceof ApiError) {
          clearPending(account, p.request_id);
          if (isCurrentAccount(account)) setRelayJob(null);
          // A refusal that carries offchain_cancelled came after the signature
          // was accepted: the matcher already cancelled the key's orders and
          // refuses it, only the on-chain revoke is not sponsored.
          const offchain =
            e.data?.offchain_applied === true ||
            (e.data?.offchain_applied === undefined &&
              (typeof e.data?.offchain_cancelled === "number" || [RELAY_ERR.RATE_LIMITED, RELAY_ERR.BUDGET, RELAY_ERR.NOT_SPONSORED].includes(e.code as any)));
          if (!offchain) {
            if (e.code === RELAY_ERR.DISABLED) void loadRelayInfo();
            throw new Error(relayProblem(e).text);
          }
          // The key leaves this browser.
          const n = Number(e.data?.offchain_cancelled ?? 0);
          await refreshAccount().catch(() => undefined);
          await forgetLocal();
          void loadRelayInfo();
          if (e.code === RELAY_ERR.NOT_SPONSORED) toast(`Nothing to close: no active session and no open orders${n ? ` (${n} order(s) cancelled)` : ""}. The key is removed from this browser.`);
          else
            toast(
              `Session closed for trading: ${n} open order(s) cancelled and the matcher refuses this key. ${relayProblem(e).text}, so it is not revoked on chain; the key is deleted from this browser and expires on chain on ${fmtDay(session.expiry)} at ${fmtTime(session.expiry)}.`,
            );
          return;
        }
        // No answer at all: the request may still have arrived. Its id is
        // known, so it is followed below instead of signed again.
      }
      if (r && r.request_id.toLowerCase() !== p.request_id.toLowerCase()) {
        clearPending(account, p.request_id);
        p = { ...p, request_id: r.request_id };
        savePending(account, p);
      }
      const onChain = ({ outcome, record }: RelayResult) => {
        if (outcome === "confirmed") toast(`Session key revoked on chain${record?.tx_hash ? ` (tx ${short(record.tx_hash)})` : ""}. Writ paid the gas`);
        else if (outcome === "failed" || outcome === "timeout")
          toast("The on-chain revoke did not go through. The matcher already refuses the key and it is deleted from this browser.", true);
      };
      if (r) {
        await refreshAccount().catch(() => undefined);
        await forgetLocal();
        toast(`Session closed: ${r.offchain_cancelled} open order(s) cancelled. ${r.sponsored === false ? "The on-chain revoke was not sponsored." : "Writ is revoking the key on chain…"}`);
        if (r.sponsored === false) {
          clearPending(account, p.request_id);
          if (isCurrentAccount(account)) setRelayJob(null);
          return;
        }
        // Followed in the background: the session is already closed for trading.
        void followRelay(account, p, r, false)
          .then((f) => f.final)
          .then(onChain);
        return;
      }
      // Whether it arrived decides the key: once the relayer has the request,
      // the matcher has cancelled the key's orders and refuses it.
      const f = await followRelay(account, p, null, true);
      if (f.outcome === "aborted") return;
      if (!f.record && f.outcome !== "confirmed")
        throw new Error(
          f.outcome === "unknown"
            ? "The relayer did not receive the request, so the session is still open. Close it again"
            : "No answer from the relayer for 90 s. This page keeps following the request; until it shows up the session stays open",
        );
      await refreshAccount().catch(() => undefined);
      await forgetLocal();
      if (f.outcome === "timeout") toast("Session closed for trading: the matcher refuses this key. Writ is revoking it on chain…");
      void f.final.then(onChain);
    });

  // ---------------------------------------------------------------- ticket math

  // Until the user takes the limit, it follows the live quote of the series:
  // the ask to buy, the bid to sell. So a maker requoting does not leave a limit
  // behind that no longer fills. With no quote on that side the limit starts at
  // the mark once and then keeps its value rather than chase every mark tick.
  // Typing takes the limit for the series, also across Buy/Sell. Focusing the
  // field takes it for the side shown, so the value is never replaced under
  // the caret and a later click sends exactly what the field and the button
  // show; switching side then starts from that side's quote, as before. The
  // best-quote link hands the limit back; another series starts from its own.
  /** `series:side` the limit was last taken from the quote for. */
  const pricedFor = useRef<string | null>(null);
  /** Who holds the limit: `series` once typed, `series:side` while only focused; null while it follows. */
  const [heldFor, setHeldFor] = useState<string | null>(null);
  const shownSeries = useRef<string | null>(null);
  const priceInput = useRef<HTMLInputElement | null>(null);
  // When the ticket moves the limit or the contract by itself the button waits
  // a moment, so a click aimed at the old order does not send the new one.
  const [settling, setSettling] = useState(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const settle = () => {
    setSettling(true);
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => setSettling(false), 800);
  };
  const quoteFor = (t: Ticker, s: "buy" | "sell") => String(Math.max(1, Math.round(s === "buy" ? (t.best_ask_price ?? t.mark_price!) : (t.best_bid_price ?? t.mark_price!))));
  const sideQuote = side === "buy" ? (tkNow?.best_ask_price ?? null) : (tkNow?.best_bid_price ?? null);
  // A mark made from an old BTC index is no price to start from.
  const hasMark = indexFresh(tk, Date.now()) && tk?.mark_price != null && tk.mark_price > 0;
  const here = selected ? `${selected}:${side}` : null;
  const held = !!selected && (heldFor === selected || heldFor === here);
  useEffect(() => {
    let hold = heldFor;
    let fresh = false;
    if (shownSeries.current !== selected) {
      shownSeries.current = selected;
      pricedFor.current = null;
      fresh = true;
      if (selected && selected !== chosen.current) settle();
      // An automatic pick can switch the series under a field that keeps its
      // focus: the new series' quote is shown once and then held, as a focus would.
      hold = priceInput.current != null && document.activeElement === priceInput.current ? here : null;
    } else if (hold !== null && hold !== selected && hold !== here) {
      hold = null; // a focus held only the side the user has now left
    }
    if (hold !== heldFor) setHeldFor(hold);
    if (!selected || !tk || (!fresh && hold !== null)) return;
    if (sideQuote == null && !hasMark) return;
    if (pricedFor.current === here && sideQuote == null) return;
    const requote = pricedFor.current === here;
    pricedFor.current = here;
    const next = quoteFor(tk, side);
    if (next === price) return;
    setPrice(next);
    if (requote) settle();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, side, sideQuote, hasMark, heldFor]);
  /** True while the ticket follows the quote, not a limit the user took. */
  const followsQuote = !!selected && !held;

  const myPos = positions.find((p) => p.instrument_name === selected)?.amount_lots ?? 0;
  const l = Number(lots) || 0;
  const p = Number(price) || 0;
  const lotsOk = Number.isInteger(l) && l >= 1 && l <= 100;
  const priceOk = Number.isInteger(p) && p >= 1;
  const collPerLot = inst ? Number(inst.collateral_per_lot) : 0;
  const reducing = tif === "ioc" && reduceOnly;
  // Positions are polled only with a session (token). Until the current
  // session's poll answers (or while it keeps failing), the rows are a snapshot.
  const positionsAreFresh = positionsFresh(token, positionsFrom);
  /** The rows show every order sent. While one is being sent the button is off, and its figures stay as they were. */
  const rowsKnown = positionsAreFresh && (!rowsBehind || busy === "Order");
  // Rows that are not current cover nothing: the ticket then shows the most a sell can lock.
  const free = selected && rowsKnown ? freeLots(myPos, selected, side, openOrders, myTrades) : 0;
  const effect = ticketEffect({ side, lots: lotsOk ? l : 0, price: priceOk ? p : 0, free, reduceOnly: reducing, collPerLot });
  /** A reduce-only order with nothing to close is refused by the matcher. */
  const nothingToClose = reducing && lotsOk && effect.acts === 0;
  // Prices are tUSDC per 1 BTC and a lot is 0.01 BTC: premium = lots x price x 0.01.
  // There is no trading fee, so at the limit this is the most a buy pays.
  const premium = lotsOk && priceOk && !nothingToClose ? formatUsdc(premiumOf(BigInt(effect.acts), BigInt(p))) : null;
  const premiumNum = premium ? (effect.acts * p) / 100 : 0;
  const lockNew = effect.lock;
  const breakeven = inst ? (inst.option_type === "call" ? inst.strike + p : inst.strike - p) : 0;
  // The order opens a new position only when it does not trade against one
  // this account already holds; otherwise it closes those lots first, and its
  // own payoff picture would mislead.
  const offsets = free > 0;
  /** The side of the position this order would trade against, and how much of it other orders of this account already use. */
  const against = side === "buy" ? Math.max(0, -myPos) : Math.max(0, myPos);
  const inUse = rowsKnown ? against - free : 0;
  const band = tkNow?.band ?? null;
  const bandWarn =
    band && p > 0 ? (side === "buy" ? (band.cap < 1 || p > band.cap ? `above the session band (max ${band.cap})` : null) : p < band.floor ? `below the session band (min ${band.floor})` : null) : null;

  /** The shown expiry's trading stop; all its series share one. */
  const stopAt = tradeStop(instruments.find((i) => i.expiry === expiry) ?? { cutoff: (expiry ?? 0) - 60 });
  const localFeed = tk?.index_source === "coinbase_spot" || tk?.iv_source?.startsWith("local_fixture");
  // From a ticker that is still polled (the selected series, else the shown
  // expiry), not the first one ever seen, which goes stale after a roll.
  const polled = [tk, ...chainRows.flatMap((r) => [tickers[r.call?.instrument_name ?? ""], tickers[r.put?.instrument_name ?? ""]])].filter((t) => t != null);
  const anyTicker = polled.find((t) => indexFresh(t, Date.now())) ?? polled[0];
  /** The last BTC index seen, and the same only while it is current: nothing old is shown as "now" or moves a result. */
  const lastIndex = anyTicker?.index_price ?? null;
  const spotPx = indexFresh(anyTicker, Date.now()) ? lastIndex : null;
  const quotesOld = polled.length > 0 && !polled.some((t) => quoteFresh(t, Date.now()));
  // The strikes shown: near the index unless "All strikes" is on, and always
  // those the user acts on in this expiry (the selected contract, open orders,
  // positions), so a price move hides nothing of theirs.
  const keepStrikes = instruments
    .filter((i) => i.expiry === expiry && (i.instrument_name === selected || openOrders.some((o) => o.instrument_name === i.instrument_name) || positions.some((p) => p.instrument_name === i.instrument_name && p.amount_lots !== 0)))
    .map((i) => i.strike);
  const nearSet = nearStrikes(chainRows.map((r) => r.strike), lastIndex, keepStrikes);
  const shownRows = allStrikes ? chainRows : chainRows.filter((r) => nearSet.has(r.strike));
  const hiddenStrikes = chainRows.length - chainRows.filter((r) => nearSet.has(r.strike)).length;
  // Where the BTC index falls between the strikes shown.
  const spotRow = spotPx == null || !shownRows.length ? -1 : (() => {
    const i = shownRows.findIndex((r) => r.strike > spotPx);
    return i < 0 ? shownRows.length : i;
  })();
  const sourceName = (s: string | null | undefined) =>
    s === "pyth" ? "Pyth BTC/USD" : s === "coinbase_spot" ? "Coinbase spot (local test feed)" : s ?? "—";

  // ------------------------------------------------------------------- render

  const listText = listFailed ? "Could not load the option chain: the matcher is not answering. This page keeps trying…" : "Loading the option chain…";
  const onboardingNeeded = !!account && !sessionActive && !restoring;
  // The account tables say "none" only once the matcher has answered for this account.
  const accountLoaded = !!account && loadedFor === account;
  const emptyText = (what: string) =>
    !account
      ? `Connect a wallet to see your ${what}.`
      : accountLoaded
        ? `No ${what}.`
        : restoring || sessionActive
          ? `Loading your ${what}…`
          : `Your ${what} show once a session is active.`;
  const ethOk = (chainState?.eth ?? 0n) > GAS_MIN;
  const usdcOk = (chainState?.walletUsdc ?? 0n) > 0n || (chainState?.clearing ?? 0n) > 0n;
  // Gasless join: the first step for a wallet without gas, while the relayer
  // can sponsor it today. Otherwise the gas path below.
  const lowEth = !!chainState && !ethOk;
  const relayAcct = relayInfo?.account;
  const relayJoinBlocked = !relayInfo?.enabled
    ? "The gasless relayer is switched off right now."
    : !relayInfo.budget.join_ok
      ? "Today's sponsored gas budget is used up."
      : relayAcct && relayAcct.joins_left_today <= 0
        ? "This wallet's gasless joins for today are used up."
        : null;
  const gasless = lowEth && relayInfo !== undefined && !relayJoinBlocked && !joinIssue?.gasPath;
  const grantInFlight = relayJob?.kind === "grant" && !relayJob.done;
  /** The session buttons' labels, also named by the positions note. */
  const gaslessLabel = joinIssue?.retry ? "Sign again" : renewing ? "Renew" : "Join";
  const gasPathLabel = (chainState?.walletUsdc ?? 0n) > 0n || (chainState?.clearing ?? 0n) === 0n ? "Deposit" : "Start session";
  const revokeInFlight = relayJob?.kind === "revoke" && !relayJob.done;
  const claimNow = !renewing && !!relayAcct?.faucet_ready && (chainState?.clearing ?? 0n) < faucetUnits(relayInfo);
  // A gasless request that went through is said by its toast; only one in
  // flight or one that failed keeps the strip, which would otherwise push the
  // ticket's button below the fold on a short screen right after a join.
  const relayLine = relayJob && !(relayJob.done && relayJob.status === "confirmed") && (
    <span data-testid="relay-status">
      {relayJob.kind === "grant" ? "Gasless join" : "Gasless close"}: {RELAY_STATUS_TEXT[relayJob.status] ?? relayJob.status}
      {relayJob.error ? ` (${relayJob.error})` : ""}
      {relayJob.tx_hash && <> · tx {txLink(relayJob.tx_hash)}</>}
      {relayJob.done && (
        <>
          {" "}
          <button className="btn small link" onClick={() => setRelayJob(null)}>
            dismiss
          </button>
        </>
      )}
    </span>
  );
  const gasNote = lowEth && <div className="dim">These steps are transactions from your wallet and need {GAS_ETH} for gas; this wallet has {noGas ? "none" : "very little"}.</div>;

  const nameOf = (n: string) => {
    const i = instruments.find((x) => x.instrument_name === n);
    return i ? titleOf(i) : n;
  };
  // Positions that can still trade or are not settled yet first, then the ones that ended.
  const posRows = positions
    .map((ps) => ({ ps, ph: positionPhase(ps, instruments.find((x) => x.instrument_name === ps.instrument_name), now, positionsAreFresh) }))
    .sort((a, b) => Number(isOpenPosition(b.ph)) - Number(isOpenPosition(a.ph)));
  const unknownCount = posRows.filter((r) => settlementUnknown(r.ph)).length;
  // The ticket's button that starts a session (the onboarding steps below),
  // named in the note only while it can be pressed.
  const sessionStarting = !!busy || grantInFlight;
  const sessionButton = gasless
    ? sessionStarting
      ? null
      : gaslessLabel
    : lowEth && relayInfo === undefined
      ? null
      : usdcOk && !busy
        ? gasPathLabel
        : null;
  const sessionNeed = { active: sessionActive, signedIn: !!token, renew: renewing, starting: sessionStarting, button: sessionButton };
  const unknownNote = unknownNoteFor(unknownCount, sessionNeed);
  const lastUpdate = accountAt != null ? fmtStamp(accountAt / 1000) : null;
  const spendable = balance && `Spendable ${usd(Number(balance.free))} tUSDC${positionsAreFresh ? "" : " at the last update"}. `;
  /** An order or fill that was still open is only known to have been so at the last update. */
  const asOf = (st: { label: string; tone: string }, open: boolean) => (open && !positionsAreFresh ? { ...st, label: `${st.label} at the last update` } : st);
  const orderState = (o: any) => asOf(orderStatus(o), o.order_status === "open");
  const tradeState = (t: any) => asOf(tradeStatus(t.status), t.status === "matched");
  /** The Realized hover of an ended row: premium of the lots held at the end, settlement cash, earlier closed trades. */
  const pnlSplit = (trades: number, cash: number, total: number) => {
    const sg = (v: number) => `${v > 0 ? "+" : ""}${usd(v)}`;
    const premium = total - trades - cash;
    return `Premium ${sg(premium)} + settlement ${sg(cash)}${trades !== 0 ? ` + closed trades ${sg(trades)}` : ""} = ${sg(total)} tUSDC`;
  };
  /** The row's own line once it can no longer be traded. */
  const endText = (lotsHeld: number, ph: PositionPhase): string => {
    switch (ph.phase) {
      case "flat":
        return "Closed";
      case "cutoff":
        return `Trading closed · expires ${fmtTime(ph.expiry)}`;
      case "awaiting":
        return "Expired · waiting for the settlement price";
      case "cancelled": {
        // credited null: this account's processing is not known (no fresh position data).
        const released = ph.credited === true ? "released" : ph.credited === false ? "being released" : "released at settlement";
        return lotsHeld > 0 ? "Series cancelled (no settlement price) · no payout" : `Series cancelled (no settlement price) · collateral ${released}`;
      }
      case "settled": {
        const at = ph.price != null ? `Expired, settled at $${usd(ph.price)}` : "Expired, settled";
        if (ph.cash == null) return at;
        const amt = `${usd(Math.abs(ph.cash))} tUSDC`;
        const released = ph.credited === true ? "released" : ph.credited === false ? "being released" : "released at settlement";
        const how =
          ph.cash > 0
            ? ph.credited === true
              ? `${amt} paid to you`
              : ph.credited === false
                ? `${amt} to you, being credited`
                : `${amt} to you`
            : ph.cash < 0
              ? ph.credited === true
                ? `${amt} paid from your collateral`
                : ph.credited === false
                  ? `${amt} due from your collateral, being processed`
                  : `${amt} due from your collateral`
              : lotsHeld > 0
                ? "expired worthless"
                : `expired worthless, collateral ${released}`;
        return `${at} · ${how}`;
      }
      default:
        return "";
    }
  };
  const bestPx = sideQuote;
  const bookOld = !wsUp && bookFor === selected && Date.now() - bookAt > QUOTE_MAX_AGE * 1000;
  const recentTrades = shownTrades(marketTrades);
  // Taking the best quote hands the limit back to the quote it follows.
  const editLots = (v: string) => {
    keepContract();
    setLots(v);
  };
  const setTicketPrice = (v: number) => {
    keepContract();
    pricedFor.current = here;
    setHeldFor(null);
    setPrice(String(Math.max(1, Math.round(v))));
  };
  // The hint is shown only while the field really holds the best price.
  const showsBest = followsQuote && bestPx != null && price === String(Math.max(1, Math.round(bestPx)));
  // A limit short of the other side's best price fills nothing at once: a GTC
  // then rests in the book and an IOC is cancelled. The ticket says so in the
  // line under the headline, which keeps the ticket's height. A limit outside
  // the session band is refused instead (its own line below says so), and with
  // no valid mark there is no band and the matcher takes no order at all.
  const resting = inst ? restingText(restingEnd(Date.now() / 1000, tradeStop(inst), sessionActive ? sessionOnChain!.expiry : null)) : "";
  const reaches = bestPx != null && (side === "buy" ? p >= bestPx : p <= bestPx);
  const missText =
    tk && !tkNow
      ? "Prices are not updated: the matcher is not answering. This page keeps trying."
      : tkNow && !band
        ? `No valid mark right now (${markText(tkNow.mark_status)}), so the matcher takes no order in this contract.`
        : !tkNow || !priceOk || bandWarn || reaches
          ? null
          : `${bestPx != null ? `${side === "buy" ? "Below the best ask" : "Above the best bid"} ${usd(bestPx, 0)}` : `No ${side === "buy" ? "ask" : "bid"} right now`}: ${
              tif === "ioc"
                ? "as IOC nothing fills and it is cancelled at once"
                : `it rests in the book for a ${side === "buy" ? "seller" : "buyer"} at ${usd(p, 0)} or ${side === "buy" ? "less" : "more"}, ${resting}`
            }.`;
  const nothingText = !account
    ? "Reduce-only closes an open position; connect a wallet that holds one."
    : !rowsKnown
      ? "Reduce-only closes an open position, and your positions are not updated right now."
      : inUse > 0
        ? "Nothing to close: these lots are already used by your own earlier orders. Cancel those first."
        : `Nothing to close: you hold no ${side === "sell" ? "long" : "short"} position in this contract.`;
  const lotsError = lotsOk ? null : Number.isInteger(l) && l > 100 ? "One order takes at most 100 lots (1 BTC)." : "Enter a whole number of lots (1 lot = 0.01 BTC).";
  const isCall = inst?.option_type === "call";
  const strikeTxt = inst ? `$${inst.strike.toLocaleString("en-US")}` : "";
  // The order seen as a new position, at its limit: a buyer loses at most the
  // premium; a seller's loss stops at the collateral locked per lot.
  const maxLoss = side === "buy" ? premiumNum : Math.max(0, l * collPerLot - premiumNum);
  const maxLossWhen =
    side === "buy"
      ? `the premium, if BTC ends at or ${isCall ? "below" : "above"} ${strikeTxt}`
      : isCall
        ? `collateral minus premium, if BTC ends at or above $${inst ? (inst.strike + collPerLot * 100).toLocaleString("en-US") : ""}`
        : "collateral minus premium, if BTC ends at $0";
  const maxProfit =
    side === "buy"
      ? isCall
        ? "no cap above breakeven"
        : `${usd(Math.max(0, (l * (inst?.strike ?? 0)) / 100 - premiumNum))} tUSDC at BTC $0`
      : `${premium ?? "—"} tUSDC, the premium`;

  // ------------------------------------------------------------ close math

  const closeCalc: CloseCalc | null = (() => {
    const f = closeFlow;
    if (!f) return null;
    const q = f.quote;
    const band: { floor: number; cap: number } | null = q?.band ?? null;
    const max = Math.max(0, Math.min(f.held, 100, q?.closable_lots ?? f.held));
    const n0 = Number(f.lots);
    const n = Number.isInteger(n0) && n0 >= 1 && n0 <= max ? n0 : null;
    // The counter orders a limit reaches, best first, for n lots.
    // One order fills at most single_order_lots (it reaches at most 10 maker orders).
    const walk = (lim: number) => {
      let rem = Math.min(n ?? 0, q?.single_order_lots || 100);
      let sum = 0;
      let got = 0;
      let worst: number | null = null;
      for (const lv of (q?.levels ?? []) as { price: number; lots: number }[]) {
        if (rem <= 0) break;
        if (f.long ? lv.price < lim : lv.price > lim) continue;
        const take = Math.min(rem, lv.lots);
        sum += take * lv.price;
        rem -= take;
        got += take;
        worst = lv.price;
      }
      return { sum, got, worst };
    };
    const bandLim = band ? (f.long ? band.floor : band.cap) : null;
    const reach = bandLim != null ? walk(bandLim) : { sum: 0, got: 0, worst: null };
    // 5% room past the worst price needed right now, never outside the session band.
    const suggested =
      reach.worst == null || !band ? null : f.long ? Math.max(band.floor, Math.floor(reach.worst * 0.95)) : Math.min(band.cap, Math.ceil(reach.worst * 1.05));
    const typed = Number(f.limit);
    const limit = f.limitTouched ? (f.limit !== "" && Number.isInteger(typed) && typed >= 1 ? typed : null) : suggested;
    const inBand = limit != null && band != null && (f.long ? limit >= band.floor : limit <= band.cap);
    const w = limit != null && inBand ? walk(limit) : reach;
    const estimate = w.sum / 100;
    const other = f.long ? "buyer" : "seller";
    const problem =
      !q && !f.quoteErr
        ? "Reading the best prices…"
        : f.quoteErr
          ? `Could not read the prices: ${f.quoteErr}`
          : !band || q.mark_status !== "ok"
            ? "There is no valid mark right now, so a session close cannot trade."
            : !f.long && band.cap < 1
              ? "The session band allows no buy in this series."
              : max < 1
                ? "Nothing can be closed now: these lots are tied to your own resting orders. Cancel them first."
                : n == null
                  ? `Amount must be 1 to ${max} lots.`
                  : reach.got === 0
                    ? q.blocked_by_own_order != null
                      ? `Your own ${f.long ? "bid" : "ask"} at ${q.blocked_by_own_order} is first in the book; cancel it first.`
                      : `No ${other} inside the session band right now.`
                    : limit == null
                        ? `Set the ${f.long ? "lowest" : "highest"} price you accept.`
                        : !inBand
                          ? `The session band allows ${f.long ? `no sale below ${band.floor}` : `no buy above ${band.cap}`}.`
                          : w.got === 0
                            ? `No ${other} reaches your price right now; nothing would fill.`
                            : null;
    const manual = !!q && (!band || q.mark_status !== "ok" || (!f.long && band.cap < 1) || (n != null && reach.got === 0 && q.blocked_by_own_order == null));
    const note =
      problem || n == null
        ? null
        : w.got < n && q?.blocked_by_own_order != null
          ? `Your own ${f.long ? "bid" : "ask"} at ${q.blocked_by_own_order} is next in the book, so this close stops after ${btc(w.got)} BTC; cancel it to close more.`
          : w.got < n
          ? `Only ${btc(w.got)} BTC can be ${f.long ? "sold" : "bought back"} at your price right now; the rest stays open.`
          : f.held > max
            ? `One order closes at most ${btc(max)} BTC here; close again for the rest.`
            : null;
    return {
      ready: !problem && !!n && limit != null,
      n,
      max,
      limit,
      suggested,
      estimate,
      estAvg: w.got ? w.sum / w.got : null,
      fillable: w.got,
      bound: n != null && limit != null ? (n * limit) / 100 : null,
      estPnl: f.avg != null && w.got ? (f.long ? estimate - (f.avg * w.got) / 100 : (f.avg * w.got) / 100 - estimate) : null,
      problem,
      manual,
      note,
    };
  })();
  const signed = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${usd(Math.abs(v))}`;
  const closeReason = (r: string | null) =>
    r === "nothing_to_close"
      ? "These lots are tied to your own resting orders. Cancel them first."
      : r === "price_band"
        ? "The price moved outside the session band before the order arrived."
        : r === "mark_unavailable"
          ? "There was no valid mark when the order arrived."
          : r
            ? `The matcher rejected the order (${r}).`
            : "No counter order was at your price when the order arrived.";

  const onboardingBlock = (
    <div className="onboard">
      {lowEth && relayInfo === undefined ? (
        <div className="muted">
          {relayFails >= 3 ? "Could not reach the gasless relayer; retrying. You can also use the gas path below." : "Checking whether you can join without gas…"}
        </div>
      ) : gasless ? (
        <>
          <div className="muted">
            {renewing
              ? "Your session has ended. Renew it with one signature; no ETH needed."
              : "No GIWA ETH needed. One signature, then orders and cancels never open your wallet."}
          </div>
          <div className={`step ${sessionActive ? "done" : ""}`}>
            <span className="n">1</span>
            <span>
              {renewing ? "Renew your session for 24 h" : `Join without gas · ${claimNow ? "25,000 test USDC + 24 h session" : "24 h session"}`} · 1 signature
            </span>
            <button className="btn small primary" data-testid="join-gasless" onClick={() => joinGasless()} disabled={!!busy || grantInFlight}>
              {gaslessLabel}
            </button>
          </div>
          <div className="dim" style={{ fontSize: 11.5 }} data-testid="join-notice">
            Your wallet signs once and Writ pays the gas.{claimNow ? " 25,000 test USDC arrive in your trading balance." : ""} Withdrawing to your
            wallet later needs GIWA Sepolia ETH.
          </div>
          {!claimNow && !renewing && (chainState?.clearing ?? 0n) === 0n && relayAcct && !relayAcct.faucet_ready && (
            <div className="dim" style={{ fontSize: 11.5 }}>
              The test USDC faucet for this wallet is ready again in {fmtWait(relayAcct.faucet_cooldown_s)}; until then the trading balance stays empty.
            </div>
          )}
          {(chainState?.walletUsdc ?? 0n) > 0n && (
            <div className="dim" style={{ fontSize: 11.5 }}>
              Your wallet already holds {usd(Number(chainState!.walletUsdc) / 1e6)} test USDC. Moving it into the trading balance is a deposit transaction
              and needs GIWA Sepolia ETH.
            </div>
          )}
        </>
      ) : (
        lowEth &&
        relayJoinBlocked &&
        relayInfo !== null && <div className="muted">{relayJoinBlocked} Joining without gas is not available right now.</div>
      )}
      {joinIssue && (
        <div className="neg" data-testid="join-issue">
          {joinIssue.text}.{joinIssue.gasPath ? ` Use the gas path below (needs ${GAS_ETH}), or try again tomorrow.` : ""}
          {joinIssue.noFaucet && (
            <>
              {" "}
              <button className="btn small link" data-testid="join-no-faucet" onClick={() => joinGasless(true)} disabled={!!busy || grantInFlight}>
                Join without the faucet
              </button>
            </>
          )}
        </div>
      )}
      {gasless && (
        <button className="btn small link" style={{ alignSelf: "flex-start" }} onClick={() => setShowGasPath((v) => !v)}>
          {showGasPath ? "Hide the gas path" : "Have GIWA Sepolia ETH? Use the gas path instead"}
        </button>
      )}
      {(!gasless || showGasPath) && !(lowEth && relayInfo === undefined && relayFails < 3) && (
        <>
          <div className="muted">Three steps the first time. After this, orders and cancels do not open your wallet.</div>
          {gasNote}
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
            <button className="btn small" data-testid="get-usdc" onClick={getUsdc} disabled={noGas || usdcOk || !!busy}>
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
              {gasPathLabel}
            </button>
          </div>
        </>
      )}
      {(busy || grantInFlight) && (
        <div className="muted" data-testid="onboard-busy">
          {busy ?? "Join without gas"}
          {grantInFlight ? `: ${RELAY_STATUS_TEXT[relayJob!.status] ?? relayJob!.status}` : ""}…
        </div>
      )}
    </div>
  );

  // What the ticket ends with: the order button once a session is active,
  // otherwise the one step that comes first. Choosing a contract, an amount
  // and a price never needs a wallet.
  const action = !account ? (
    <div className="action">
      {cfg.local ? (
        <button className="btn primary wide" data-testid="ticket-connect" onClick={() => connectDev()}>
          Connect test wallet to {side}
        </button>
      ) : (
        <button className="btn primary wide" data-testid="ticket-connect" onClick={() => void connectInjected().catch((e) => toast(e.message, true))}>
          Connect wallet to {side}
        </button>
      )}
      <div className="dim small">Choosing a contract and an amount needs no wallet; placing the order does.</div>
    </div>
  ) : restoring ? (
    <div className="muted" data-testid="session-restoring">
      {chainFailed ? "Could not read your session from GIWA. This page keeps trying…" : "Looking up the session key saved in this browser…"}
    </div>
  ) : onboardingNeeded ? (
    onboardingBlock
  ) : inst ? (
    <div className="action">
      <button
        className={`btn wide ${side === "buy" ? "primary" : "sell"}`}
        data-testid="ticket-submit"
        onClick={submitTicket}
        disabled={!!busy || !token || !premium || !!lotsError || settling}
      >
        {side === "buy" ? "Buy" : "Sell"} {l} lot{l === 1 ? "" : "s"} · {strikeTxt} {isCall ? "Call" : "Put"}
      </button>
      <div className="dim small">
        {spendable}Signed in this browser with your session key; your wallet does not open.
      </div>
    </div>
  ) : null;

  return (
    <div className="app">
      <header className="top">
        <div className="brand" aria-label="Writ Trader">
          <img className="brand-mark brand-glyph" src="/writ-glyph.svg" width="36" height="24" alt="" />
          <span className="brand-word">Writ</span>
          <span className="brand-product">Trader</span>
        </div>
        <span className="header-market">Terminal</span>
        <a className="header-link" href="/evidence" data-testid="evidence-link" title="GIWA Sepolia transactions from the preview, each with what it proves">Evidence <span aria-hidden="true">↗</span></a>
        <div className="spacer" />
        {localFeed && <span className="local-feed">Local test feed</span>}

        <TerminalTour ready={!!inst && bookFor === inst.instrument_name} blocked={!!wallet.prompt || !!busy || !!closeFlow || !!manualExit} contractId={inst?.instrument_name ?? null} context={inst ? {type: inst.option_type, strike: inst.strike, expiry: inst.expiry, side, lots: l, premium, collateral: usd(lockNew), offsets, bid: book.bids[0]?.price ?? null, ask: book.asks[0]?.price ?? null} : null} />
        <details className="connection-details">
          <summary><span className={`connection-dot ${wsUp ? "live" : ""}`} /><span>GIWA Sepolia</span><span className="connection-chevron" aria-hidden="true">⌄</span></summary>
          <div className="connection-popover">
            <div className="eyebrow">Environment & session</div>
            {account && <div className="kv"><span>{balance && !positionsAreFresh ? "Spendable at the last update · tUSDC" : "Spendable · tUSDC"}</span><span className="num" data-testid="hdr-free">{balance ? usd(Number(balance.free)) : "—"}</span></div>}
            <div className="kv"><span>Network</span><span data-testid="network-tag">GIWA Sepolia testnet</span></div>
            <div className="kv"><span>Funds</span><span data-testid="test-money-tag">Test USDC · no real value</span></div>
            <div className="kv"><span>Market data</span><span>{wsUp ? "Live connection" : "Offline — reconnecting"}</span></div>
            {localFeed && <div className="dim small">Local test feed · not market data</div>}
            {account && <><div className="kv"><span>Session</span><span data-testid="hdr-session">{restoring ? "checking…" : sessionActive ? `until ${fmtDay(sessionOnChain!.expiry)} ${fmtTime(sessionOnChain!.expiry)}` : "none"}</span></div><div className="kv"><span>Wallet requests</span><span className="num" data-testid="wallet-requests">{wallet.requests}</span></div></>}
            {sessionActive && (
              <div className="session-tools">
                <button
                  className="btn small"
                  data-testid="close-session"
                  onClick={revokeSession}
                  disabled={!!busy || revokeInFlight}
                  title={relayOn ? "One signature from your main wallet; Writ pays the gas" : `revokeSession: a transaction from your main wallet; needs ${GAS_ETH}`}
                >
                  {relayOn ? "Close session" : "Revoke session"}
                </button>
                <button className="btn small" onClick={cancelAllOnChain} disabled={!!busy} title={`bumpEpoch: a transaction from your main wallet; needs ${GAS_ETH}`}>
                  Cancel all on-chain
                </button>
              </div>
            )}
          </div>
        </details>
        {account ? (
          <details className="wallet-menu" ref={walletMenu}>
            <summary className="wallet-address" data-testid="wallet-pill">
              <img className="wallet-chain" src="/networks/giwa.png" width="22" height="22" alt="GIWA Sepolia" />
              <span className="wallet-short num">{cfg.local ? "Test wallet" : short(account)}</span>
              <span className={`connection-dot ${sessionActive ? "live" : ""}`} title={sessionActive ? "Trading session active" : "No trading session"} />
              <span className="connection-chevron" aria-hidden="true">⌄</span>
            </summary>
            <div className="wallet-popover">
              <div className="wallet-popover-head">
                <img className="wallet-chain" src="/networks/giwa.png" width="32" height="32" alt="" />
                <div>
                  <strong className="num">{cfg.local ? "Test wallet" : short(account)}</strong>
                  <span>GIWA Sepolia testnet</span>
                </div>
              </div>
              <button className="btn wallet-disconnect" data-testid="wallet-disconnect" onClick={() => { if (walletMenu.current) walletMenu.current.open = false; void disconnectWallet(); }}>Disconnect</button>
            </div>
          </details>
        ) : cfg.local ? <button className="btn primary" data-testid="connect-dev" onClick={() => connectDev()}>Connect test wallet</button> : <button className="btn primary" onClick={() => void connectInjected().catch((e) => toast(e.message, true))}>Connect wallet</button>}
      </header>

      {relayLine && <div className="strip">{relayLine}</div>}

      <main className="workspace">
        <div className="left">
          <div className="market-heading"><div><h1>Bitcoin options</h1><p>Cash-settled in test USDC</p></div><div className="index-summary"><span>BTC / USD · {sourceName(anyTicker?.index_source)} index{lastIndex != null && spotPx == null && <span data-testid="btc-spot-old"> · not updated{anyTicker?.index_time ? ` since ${fmtSeconds(anyTicker.index_time)}` : ""}</span>}</span><strong className="num" style={lastIndex != null && spotPx == null ? { color: "var(--dim)" } : undefined} data-testid="btc-spot">{lastIndex != null ? `$${usd(lastIndex)}` : "—"}</strong></div></div>
        <div className="market">
        <section className="panel chain-panel">
          <div className="chain-head"><h2>Option chain</h2><button className="btn link chain-details" onClick={()=>setShowGreeks(!showGreeks)} aria-expanded={showGreeks} data-testid="chain-details">{showGreeks ? "Hide IV / delta" : "IV / delta"}</button>
            {(hiddenStrikes > 0 || allStrikes) && (
              <div className="tabs pills strike-range" role="group" aria-label="Strikes shown">
                <button className={!allStrikes ? "on" : ""} aria-pressed={!allStrikes} onClick={() => setAllStrikes(false)} data-testid="strikes-near" title="The strikes nearest the BTC index, and any you hold or have orders in">
                  Near spot
                </button>
                <button className={allStrikes ? "on" : ""} aria-pressed={allStrikes} onClick={() => setAllStrikes(true)} data-testid="strikes-all" title="Every listed strike of this expiry">
                  All strikes ({chainRows.length})
                </button>
              </div>
            )}
            <div className="chain-expiry">

              <div className="tabs pills">
                {expiries.map((e) => (
                  <button key={e} className={e === expiry ? "on" : ""} data-testid={`expiry-${e}`} onClick={() => switchExpiry(e)} title={fmtExpiryFull(e)}>
                    {fmtExpiry(e)}
                  </button>
                ))}
              </div>

            </div>
          </div>
          <div className="scroll">
            <table className={`chain ${showGreeks ? "expanded" : ""}`}>
              <thead>
                <tr className="sides">
                  <th colSpan={sideCols} className="side-calls">
                    Calls <span>pay if BTC ends above the strike</span>
                  </th>
                  <th className="strike" />
                  <th colSpan={sideCols} className="side-puts">
                    Puts <span>pay if BTC ends below the strike</span>
                  </th>
                </tr>
                <tr>
                  {!noIv && <th>IV</th>}
                  {!noDelta && <th>Δ</th>}
                  <th>Mark</th>
                  <th>Bid</th>
                  <th>Ask</th>
                  <th className="strike">Strike · USD</th>
                  <th>Bid</th>
                  <th>Ask</th>
                  <th>Mark</th>
                  {!noDelta && <th>Δ</th>}
                  {!noIv && <th>IV</th>}
                </tr>
              </thead>
              <tbody>
                {shownRows.flatMap((r, idx) => {
                  // A quote that is no longer updated is left out, and so is a mark or delta made from an old index.
                  const quote = (i: Inst | undefined) => (i && quoteFresh(tickers[i.instrument_name], Date.now()) ? tickers[i.instrument_name] : undefined);
                  const model = (i: Inst | undefined) => (i && indexFresh(tickers[i.instrument_name], Date.now()) ? tickers[i.instrument_name] : undefined);
                  const c = quote(r.call);
                  const pu = quote(r.put);
                  const selCall = !!r.call && selected === r.call.instrument_name;
                  const selPut = !!r.put && selected === r.put.instrument_name;
                  // In the money now: a call below the index, a put above it.
                  const itmCall = spotPx != null && r.strike < spotPx;
                  const itmPut = spotPx != null && r.strike > spotPx;
                  const cell = (i: Inst | undefined, v: React.ReactNode, cls: string, id: string, on: boolean, itm: boolean) => (
                    <td
                      className={`cell num ${cls}${on ? " on" : ""}${itm ? " itm" : ""}`}
                      role={i ? "button" : undefined}
                      tabIndex={i ? 0 : undefined}
                      aria-label={i ? `Select ${titleOf(i)}` : undefined}
                      aria-pressed={i ? on : undefined}
                      onKeyDown={(e) => { if (i && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); chooseSeries(i.instrument_name); } }}
                      data-testid={i ? `chain-${id}-${i.instrument_name}` : undefined}
                      title={i ? `Open ${titleOf(i)} in the ticket` : undefined}
                      onClick={() => i && chooseSeries(i.instrument_name)}
                    >
                      {v}
                    </td>
                  );
                  const px = (v: number | null | undefined) => (v != null ? usd(v, 0) : "—");
                  const row = (
                    <tr key={r.strike}>
                      {!noIv && cell(r.call, c?.iv ? `${(c.iv * 100).toFixed(1)}%` : "—", "dim", "iv", selCall, itmCall)}
                      {!noDelta && cell(r.call, model(r.call)?.delta?.toFixed(2) ?? "—", "dim", "delta", selCall, itmCall)}
                      {cell(r.call, px(model(r.call)?.mark_price), "mark", "mark", selCall, itmCall)}
                      {cell(r.call, px(c?.best_bid_price), "bid", "bid", selCall, itmCall)}
                      {cell(r.call, px(c?.best_ask_price), "ask edge", "ask", selCall, itmCall)}
                      <td className={`strike num${selCall || selPut ? " on" : ""}`} data-testid={`chain-strike-${r.strike}`}>
                        <span>{r.strike.toLocaleString("en-US")}</span>
                        {(selCall || selPut) && <span className="selected-contract-side">{selCall ? "Call" : "Put"} selected</span>}
                      </td>
                      {cell(r.put, px(pu?.best_bid_price), "bid edge", "bid", selPut, itmPut)}
                      {cell(r.put, px(pu?.best_ask_price), "ask", "ask", selPut, itmPut)}
                      {cell(r.put, px(model(r.put)?.mark_price), "mark", "mark", selPut, itmPut)}
                      {!noDelta && cell(r.put, model(r.put)?.delta?.toFixed(2) ?? "—", "dim", "delta", selPut, itmPut)}
                      {!noIv && cell(r.put, pu?.iv ? `${(pu.iv * 100).toFixed(1)}%` : "—", "dim", "iv", selPut, itmPut)}
                    </tr>
                  );
                  const marker =
                    spotPx != null && idx === spotRow ? (
                      <tr key="spot" className="spot-row" data-testid="chain-spot">
                        <td colSpan={sideCols * 2 + 1}>
                          <span className="num">BTC now ${usd(spotPx, 0)}</span>
                        </td>
                      </tr>
                    ) : null;
                  const tail =
                    spotPx != null && idx === shownRows.length - 1 && spotRow === shownRows.length ? (
                      <tr key="spot" className="spot-row" data-testid="chain-spot">
                        <td colSpan={sideCols * 2 + 1}>
                          <span className="num">BTC now ${usd(spotPx, 0)}</span>
                        </td>
                      </tr>
                    ) : null;
                  return [marker, row, tail].filter(Boolean);
                })}
              </tbody>
            </table>
            {expiry && (
              <div className="chain-note">
                {quotesOld ? <span data-testid="quotes-old">Quotes are not updated: the matcher is not answering</span> : "Quotes in tUSDC per BTC"}
                {!allStrikes && hiddenStrikes > 0 && (
                  <button className="btn link" onClick={() => setAllStrikes(true)} data-testid="strikes-hidden">
                    {hiddenStrikes} more {hiddenStrikes === 1 ? "strike" : "strikes"} away from spot
                  </button>
                )}
                <span>Expiry {fmtTime(expiry)}</span>
              </div>
            )}
          </div>
        </section>

        <section className="panel book-panel">
          <h3>
            Order book{" "}
            <span className="h3-title" data-testid="book-instrument" title={selected ?? undefined}>
              {inst ? titleOf(inst) : ""}
            </span>
          </h3>
          {selected ? (
            <div className="fill">
            <div className="fill-inner">
              <table className={`depth-table ${[...book.asks,...book.bids].every(l=>l.team_lots != null && l.team_lots>=l.lots) ? "team-only" : "mixed-sources"}`}>
                <thead>
                  <tr>
                    <th>Price</th>
                    <th>Size BTC</th>
                    <th>Total BTC</th>
                    <th className="l">Maker</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="book-side-label"><td colSpan={4} className="ask">Asks</td></tr>
                  {!book.asks.length && <tr><td colSpan={4} className="market-empty">No asks right now.</td></tr>}
                  {[...book.asks].reverse().map((lv) => (
                    <tr key={`a${lv.price}`} className="book-row" data-tour={lv.price === book.asks[0]?.price ? "best-ask" : undefined}>
                      <td className="num ask"><span className="depth ask-depth" style={{ width: `${(lv.cumulative / Math.max(1, ...book.asks.map(x => x.cumulative))) * 100}%` }} /><span className="depth-price">{usd(lv.price, 0)} <small className="side-key">Ask</small></span><small className="level-source">{teamLabel(lv)||"external maker"}</small></td>
                      <td className="num">{btc(lv.lots)}</td>
                      <td className="num dim"><span className="cumulative-depth" style={{width:`${100*lv.cumulative/Math.max(1,...book.asks.map(x=>x.cumulative))}%`}}/><span className="depth-value">{btc(lv.cumulative)}</span></td>
                      <td className="l dim" style={wrap}>{teamLabel(lv)}</td>
                    </tr>
                  ))}
                  <tr ref={spreadRow}>
                    <td colSpan={4} className="spread num">
                      <span className="book-mark"><span>Mark</span><strong>{hasMark ? usd(tk!.mark_price!) : "—"}</strong></span>
                      <span className="book-spread">{bookOld ? "Order book not updated" : book.asks[0] && book.bids[0] ? `Spread ${usd(book.asks[0].price - book.bids[0].price, 0)}` : "No two-sided market"} · {tk && !tkNow ? "Mark not updated" : markText(tk?.mark_status)}</span>
                    </td>
                  </tr>
                  <tr className="book-side-label"><td colSpan={4} className="bid">Bids</td></tr>
                  {!book.bids.length && <tr><td colSpan={4} className="market-empty">No bids right now.</td></tr>}
                  {book.bids.map((lv) => (
                    <tr key={`b${lv.price}`} className="book-row" data-tour={lv.price === book.bids[0]?.price ? "best-bid" : undefined}>
                      <td className="num bid"><span className="depth bid-depth" style={{ width: `${(lv.cumulative / Math.max(1, ...book.bids.map(x => x.cumulative))) * 100}%` }} /><span className="depth-price">{usd(lv.price, 0)} <small className="side-key">Bid</small></span><small className="level-source">{teamLabel(lv)||"external maker"}</small></td>
                      <td className="num">{btc(lv.lots)}</td>
                      <td className="num dim"><span className="cumulative-depth" style={{width:`${100*lv.cumulative/Math.max(1,...book.bids.map(x=>x.cumulative))}%`}}/><span className="depth-value">{btc(lv.cumulative)}</span></td>
                      <td className="l dim" style={wrap}>{teamLabel(lv)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="book-source">{[...book.asks,...book.bids].length > 0 && [...book.asks,...book.bids].every(l=>l.team_lots != null && l.team_lots >= l.lots) ? "All quotes from the team maker" : "Maker sources shown per level"}</div>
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
                  {!recentTrades.length && <tr><td colSpan={3} className="market-empty">No trades in this contract yet.</td></tr>}
                  {recentTrades.slice(0, 12).map((t) =>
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
            </div>
          ) : (
            <div className="empty" data-testid="book-empty">
              {!instruments.length
                ? listText
                : !expiries.length
                  ? "No live series right now."
                  : autoFor != null
                    ? "Finding the series nearest the BTC index…"
                    : follow != null
                      ? "Loading the same strike in this expiry…"
                      : "Select a bid or ask in the chain."}
            </div>
          )}
        </section>

        </div>
        <section className="panel account">
          <div className="account-bar">
            <div className="tabs">
              <div className="position-tabs" data-tour="position-tabs">
              {(["positions", "open"] as const).map((t) => (
                <button
                  key={t}
                  className={tab === t ? "on" : ""}
                  data-testid={`tab-${t}`}
                  onClick={() => setTab(t)}
                  title={t === "positions" && unknownCount > 0 ? unknownNote : undefined}
                >
                  {{
                    // Rows whose settlement is unknown (not freshly polled) are shown apart, so the count is not read as a firm 0.
                    positions: accountLoaded
                      ? positionsTabLabel(posRows.filter((r) => isOpenPosition(r.ph)).length, unknownCount, sessionActive, positionsAreFresh)
                      : "Positions",
                    open: accountLoaded ? `Open orders (${openOrders.length}${openOrders.length > 0 && !positionsAreFresh ? " not updated" : ""})` : "Open orders",
                    history: "Order history",
                    trades: "Trades",
                    balance: "Balance",
                  }[t]}
                </button>
              ))}
              </div>
              {(["history","trades","balance"] as const).map(t=><button key={t} className={tab===t?"on":""} data-testid={`tab-${t}`} onClick={()=>setTab(t)}>{{history:"Order history",trades:"Trades",balance:"Balance"}[t]}</button>)}
            </div>
            <button className="btn link account-detail-toggle" onClick={()=>setShowAccountDetails(!showAccountDetails)} aria-expanded={showAccountDetails} data-testid="position-details">{showAccountDetails ? "Less detail" : "More detail"}</button>
          </div>
          <div className="scroll">
            {tab === "positions" && account && balance?.pending_complete === false && (
              <div className="dim" data-testid="positions-incomplete" style={{ padding: "8px 12px" }}>
                The matcher is still reading past trades: a position on a settled series may be missing here for a few minutes.
              </div>
            )}
            {tab === "positions" && (
              <table className={`positions-table ${showAccountDetails ? "expanded" : ""} ${!account ? "no-account" : ""}`}>
                <thead>
                  <tr>
                    <th className="l">Contract</th>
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
                  {unknownCount > 0 && (
                    <tr>
                      <td colSpan={8} className="l stale-note" data-testid="positions-needs-session">
                        {unknownNote}
                      </td>
                    </tr>
                  )}
                  {!positionsAreFresh && posRows.some((r) => r.ph.phase === "live") && (
                    <tr>
                      <td colSpan={8} className="l stale-note" data-testid="positions-not-updated">
                        {snapshotNote("positions", lastUpdate, sessionNeed)}
                      </td>
                    </tr>
                  )}
                  {posRows.map(({ ps, ph }) => {
                    const live = ph.phase === "live";
                    // The matcher makes both from its BTC index; without a current one they say nothing about now.
                    const marked = live && positionsAreFresh && ps.mark_status !== "index_stale";
                    const final = ph.phase === "settled" || ph.phase === "cancelled" ? ph : null;
                    return (
                      <tr key={ps.instrument_name} className={live ? undefined : "ended"} data-testid={`position-${ps.instrument_name}`}>
                        <td className="l" title={ps.instrument_name}>
                          {ps.instrument_name.startsWith("BTC-") ? nameOf(ps.instrument_name).split(" · ")[0] : nameOf(ps.instrument_name)}<span className="position-subline">{instruments.find(i=>i.instrument_name===ps.instrument_name) ? fmtExpiry(instruments.find(i=>i.instrument_name===ps.instrument_name)!.expiry) : nameOf(ps.instrument_name).split(" · ").slice(1).join(" · ")} · {ps.amount_lots>0?"Long":ps.amount_lots<0?"Short":"Flat"}</span>
                          {!live && (
                            <div className="status-text" data-testid={`position-status-${ps.instrument_name}`}>
                              {endText(ps.amount_lots, ph)}
                            </div>
                          )}
                        </td>
                        <td className={`num ${ps.amount_lots > 0 ? "pos" : ps.amount_lots < 0 ? "neg" : ""}`}>{btc(ps.amount_lots)}</td>
                        <td className="num">{ps.average_price ?? "—"}</td>
                        <td className="num">{marked ? (ps.mark_price ?? "—") : "—"}</td>
                        <td className={`num ${marked && ps.unrealized_pnl != null ? (ps.unrealized_pnl >= 0 ? "pos" : "neg") : ""}`}>{marked && ps.unrealized_pnl != null ? usd(ps.unrealized_pnl) : "—"}</td>
                        {final?.total != null ? (
                          <td
                            className={`num ${final.total >= 0 ? "pos" : "neg"}`}
                            data-testid={`position-result-${ps.instrument_name}`}
                            title={pnlSplit(ps.realized_pnl, final.cash ?? 0, final.total)}
                          >
                            {usd(final.total)}
                          </td>
                        ) : (
                          <td className={`num ${ps.realized_pnl >= 0 ? "pos" : "neg"}`}>{usd(ps.realized_pnl)}</td>
                        )}
                        <td className="num">{usd(Number(ps.collateral_locked))}</td>
                        <td>
                          {live && positionsAreFresh && (
                            <>
                              <button className="btn small" data-testid={`close-${ps.instrument_name}`} onClick={() => openClose(ps)} disabled={!!busy}>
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
                    );
                  })}
                  {positions.length === 0 && (
                    <tr>
                      <td colSpan={8} className="empty" data-testid="positions-empty">
                        {emptyText("positions")}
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
                    <th className="l">Contract</th>
                    <th>Side</th>
                    <th>Limit</th>
                    <th>Size BTC</th>
                    <th>Filled</th>
                    <th>Pending</th>
                    <th>TIF</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {!positionsAreFresh && openOrders.length > 0 && (
                    <tr>
                      <td colSpan={9} className="l stale-note" data-testid="orders-not-updated">
                        {snapshotNote("orders", lastUpdate, sessionNeed)}
                      </td>
                    </tr>
                  )}
                  {openOrders.map((o) => (
                    <tr key={o.order_id}>
                      <td className="l" title={o.instrument_name}>{nameOf(o.instrument_name)}</td>
                      <td className={o.direction === "buy" ? "bid" : "ask"}>{o.direction}</td>
                      <td className="num">{o.limit_price}</td>
                      <td className="num">{btc(o.amount_lots)}</td>
                      <td className="num">{btc(o.filled_lots)}</td>
                      <td className="num">{btc(o.pending_lots)}</td>
                      <td>{o.time_in_force}</td>
                      <td><span className={`order-state ${orderState(o).tone}`} title={`Signed by ${o.signed_by}`}>{orderState(o).label}</span></td>
                      <td>
                        <button className="btn small" data-testid={`cancel-${o.nonce}`} onClick={() => cancel(o.nonce)} disabled={!!busy || !token}>
                          Cancel
                        </button>{" "}
                        <button
                          className="btn small link"
                          onClick={() => cancelOnChain(o.nonce)}
                          disabled={!!busy}
                          title={`cancelOrders: a transaction from your main wallet; needs ${GAS_ETH}. Cancel needs no gas.`}
                        >
                          Cancel on-chain
                        </button>
                      </td>
                    </tr>
                  ))}
                  {openOrders.length === 0 && (
                    <tr>
                      <td colSpan={9} className="empty" data-testid="open-empty">
                        {emptyText("open orders")}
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
                    <th className="l">Contract</th>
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
                      <td className="l num dim">{fmtStamp(o.creation_timestamp / 1000)}</td>
                      <td className="l" title={o.instrument_name}>{nameOf(o.instrument_name)}</td>
                      <td className={o.direction === "buy" ? "bid" : "ask"}>
                        {o.direction}
                        {o.reduce_only ? " · RO" : ""}
                      </td>
                      <td className="num">{o.limit_price}</td>
                      <td className="num">{btc(o.amount_lots)}</td>
                      <td className="num">{btc(o.filled_lots)}</td>
                      <td data-testid={`status-${o.nonce}`}><span className={`order-state ${orderState(o).tone}`}>{orderState(o).label}</span></td>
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
                    <th className="l">Contract</th>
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
                      <td className="l num dim">{fmtStamp(t.timestamp / 1000)}</td>
                      <td className="l" title={t.instrument_name}>{nameOf(t.instrument_name)}</td>
                      <td className={t.direction === "buy" ? "bid" : "ask"}>{t.direction}</td>
                      <td className="num">{t.price}</td>
                      <td className="num">{btc(t.lots)}</td>
                      <td>{t.liquidity}</td>
                      <td className="l dim">{teamFlag(t.counterparty_team_maker)}</td>
                      <td><span className={`order-state ${tradeState(t).tone}`}>{tradeState(t).label}</span></td>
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
                {!positionsAreFresh && <div className="dim" data-testid="balance-not-updated" style={{ marginBottom: 6 }}>Not updated now{lastUpdate ? `; as of ${lastUpdate}` : ""}.</div>}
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
                  <span className="num" data-testid="bal-processing">
                    {usd(Number(balance.pending_credit) + Number(balance.pending_release))}
                    {balance.pending_complete === false ? " · incomplete" : ""}
                  </span>
                </div>
                {balance.pending_complete === false && (
                  <div className="dim" data-testid="bal-incomplete" style={{ marginBottom: 6 }}>
                    The matcher is still reading past trades, so a settled series may be missing from this figure. It is not a
                    confirmed 0; check again in a few minutes.
                  </div>
                )}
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
        <div className="market-footer"><span>{expiry ? `Trading stops at ${fmtSeconds(stopAt)}` : "Waiting for series"}</span><span title="Test tokens only; this is not a mainnet risk engine">{inst?.label || "Test USDC · no real value"}</span></div>
        </div>

        <section className="panel ticket-panel" data-side={side}>
          <h3>Order ticket <span className="section-hint">Limit order · {tif.toUpperCase()}</span></h3>
          <div className="scroll">
            {inst ? (
              <div className="ticket">
                <div className="contract">
                  <div className={`contract-kind ${inst.option_type}`}>{inst.option_type === "call" ? "Call option" : "Put option"}<span>{fmtTime(inst.expiry)}</span></div>
                  <div className="contract-title" data-testid="ticket-title">
                    ${inst.strike.toLocaleString("en-US")} {inst.option_type === "call" ? "Call" : "Put"}
                  </div>
                  <div className="contract-meta">BTC · {fmtExpiryFull(inst.expiry)}</div>
                  <div className="dim">
                    {offsets ? `This ${side} offsets your existing ${myPos>0?"long":"short"} position first.` : side === "buy" ? `At expiry, you receive the amount ${inst.option_type === "call" ? "above" : "below"} $${inst.strike.toLocaleString("en-US")} on 0.01 BTC per lot.` : `${inst.option_type === "call" ? "Above" : "Below"} $${inst.strike.toLocaleString("en-US")} at expiry, you pay the buyer the difference on 0.01 BTC per lot${inst.option_type === "call" ? ", up to your locked collateral" : ""}.`}
                  </div>
                  {inst.label && (
                    <span className="tag series-tag" data-testid="series-label">
                      {inst.label}
                    </span>
                  )}
                </div>
                <div className="seg">
                  <button className={`buy ${side === "buy" ? "on" : ""}`} aria-pressed={side === "buy"} data-testid="side-buy" onClick={() => { keepContract(); setSide("buy"); }}>
                    Buy
                  </button>
                  <button className={`sell ${side === "sell" ? "on" : ""}`} aria-pressed={side === "sell"} data-testid="side-sell" onClick={() => { keepContract(); setSide("sell"); }}>
                    Sell
                  </button>
                </div>
                <div className="row2">
                  <div className="field">
                    <label htmlFor="ticket-lots">Amount</label>
                    <div className="stepper">
                      <button type="button" aria-label="One lot less" data-testid="lots-minus" onClick={() => editLots(String(Math.max(1, (Math.floor(l) || 1) - 1)))} disabled={l <= 1}>
                        −
                      </button>
                      <input id="ticket-lots" className="num" inputMode="numeric" data-testid="ticket-lots" value={lots} onFocus={keepContract} onChange={(e) => editLots(e.target.value.trim())} />
                      <button type="button" aria-label="One lot more" data-testid="lots-plus" onClick={() => editLots(String(Math.min(100, (Math.floor(l) || 0) + 1)))} disabled={l >= 100}>
                        +
                      </button>
                    </div>
                  </div>
                  <div className="field">
                    <label htmlFor="ticket-price">Limit price</label>
                    <input
                      id="ticket-price"
                      className="num"
                      inputMode="numeric"
                      data-testid="ticket-price"
                      value={price}
                      ref={priceInput}
                      onFocus={() => {
                        keepContract();
                        setHeldFor((h) => (h === selected ? h : here));
                      }}
                      onChange={(e) => {
                        setHeldFor(selected);
                        setPrice(e.target.value.trim());
                      }}
                    />
                  </div>
                </div>
                <div className="quote-line dim"><span data-testid={showsBest ? "limit-follows" : undefined}>{showsBest ? `Following best ${side === "buy" ? "ask" : "bid"}` : `Best ${side === "buy" ? "ask" : "bid"}`}</span> · {bestPx != null ? <button className="btn link num" data-testid="use-best" onClick={()=>setTicketPrice(bestPx)} title="Use this price as the limit; it then follows the best price">{usd(bestPx,0)}</button> : "none"}</div>
                <div className={`headline ${side}`} data-testid="ticket-premium">
                  {premium ? (
                    <>
                      <div className="big" data-testid="ticket-headline">
                        <span className="premium-label">{side === "buy" ? "Maximum" : "Minimum"} premium if filled</span>
                        <b className="num premium-amount" data-testid="ticket-premium-total">
                          {premium}<span className="premium-currency"> tUSDC</span>
                        </b>
                        <span className="premium-basis">{btc(effect.acts)} BTC × {usd(p, 0)} tUSDC / BTC · {effect.acts} lot{effect.acts===1?"":"s"}</span>
                      </div>

                    </>
                  ) : (
                    <div className="dim">{lotsError ?? (nothingToClose ? nothingText : "Enter a whole price in tUSDC per BTC.")}</div>
                  )}
                </div>
                {premium && side === "sell" && <div className="collateral-summary" data-tour="collateral"><span>{offsets ? "Additional collateral to lock" : against > 0 && !rowsKnown ? "Collateral to lock, at most" : "Collateral to lock"}</span><strong className="num" data-testid="ticket-lock">{usd(lockNew)} tUSDC</strong></div>}
                <div className="ticket-state">                      {missText ? (
                        <div className="dim miss" data-testid="ticket-misses">
                          {missText}
                        </div>
                      ) : (
                        <div className="dim">
                          {side === "buy" ? "A better ask lowers what you pay." : "A better bid increases what you receive."} No trading fee.
                        </div>
                      )}</div>
                {premium && offsets && (<div className="note" data-testid="ticket-offsets">
                        You hold {btc(against)} BTC {myPos > 0 ? "long" : "short"} in this contract{inUse > 0 ? `, ${btc(inUse)} of it already used by your own earlier orders` : ""}. This {side} closes{" "}
                        {btc(effect.closes)} BTC of it first
                        {effect.opens > 0 ? ` and opens ${btc(effect.opens)} BTC ${side === "buy" ? "long" : "short"}` : ""}{reducing && l > effect.acts ? "; reduce-only leaves the rest of the order unfilled" : ""}. Close in Positions shows
                        what a close returns.
                      </div>)}
                {premium && !offsets && side === "sell" && inUse > 0 && (<div className="note" data-testid="ticket-in-use">
                        Your {btc(against)} BTC long here is already used by your own earlier sells, so this sell locks full collateral. Cancel those to sell the long instead.
                      </div>)}
                {bandWarn && <div className="neg">Limit is {bandWarn}; it will be rejected.</div>}
                {account && balance && premium && effect.needs > Number(balance.free) && (
                  <div className="neg" data-testid="ticket-too-much">{side === "sell" ? "The collateral" : "This"} is more than your spendable balance ({usd(Number(balance.free))} tUSDC{positionsAreFresh ? "" : " at the last update"}); the order {rowsKnown ? "would" : "may"} be rejected.</div>
                )}
                {/* The button (or the Join step) sits right under the amounts it acts on; the payoff chart follows, so both sides fit a 768 px screen. */}
                {action}
                {premium && !offsets && <section className="expiry-analysis"><h4>At expiry</h4><div className="figures">
                        <div className="kv">
                          <span>Maximum loss</span>
                          <span className="num" data-testid="ticket-max-loss" title={maxLossWhen}>
                            {usd(maxLoss)} tUSDC
                          </span>
                        </div>
                        <div className="kv sub">
                          <span>{maxLossWhen}</span>
                        </div>
                        <div className="kv">
                          <span>Breakeven</span>
                          <span className="num" data-testid="ticket-breakeven">
                            ${usd(breakeven, 0)}
                          </span>
                        </div>
                        <div className="kv">
                          <span>Maximum profit</span>
                          <span className="num" data-testid="ticket-max-profit" title={maxProfit}>
                            {side === "buy" && isCall ? "Uncapped" : maxProfit.replace(/ tUSDC.*$/, " tUSDC")}
                          </span>
                        </div>

                      </div><PayoffChart type={inst.option_type} strike={inst.strike} price={p} lots={l} long={side === "buy"} collPerLot={collPerLot} spot={spotPx} compact /></section>}
                <div className="ticket-details"><details className="more">
                  <summary>
                    Order options · {tif === "gtc" ? "GTC" : "IOC"}
                    {tif === "ioc" && reduceOnly ? ", reduce-only" : ""}
                  </summary>
                  <div className="row2">
                    <div className="field">
                      <label htmlFor="ticket-tif">Time in force</label>
                      <select id="ticket-tif" data-testid="ticket-tif" value={tif} onFocus={keepContract} onChange={(e) => setTif(e.target.value as any)}>
                        <option value="gtc">GTC (rests)</option>
                        <option value="ioc">IOC</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="ticket-reduce-only">Reduce-only</label>
                      <select id="ticket-reduce-only" onFocus={keepContract} value={reduceOnly ? "yes" : "no"} disabled={tif !== "ioc"} onChange={(e) => setReduceOnly(e.target.value === "yes")}>
                        <option value="no">No</option>
                        <option value="yes">Yes</option>
                      </select>
                    </div>
                  </div>
                  <div className="dim small">
                    GTC rests in the book until it fills or you cancel it, {resting}. IOC fills what it can at once and cancels the rest.
                  </div>
                </details>
                <details className="more" data-testid="contract-details">
                  <summary>Contract details</summary><p className="dim small">{maxLossWhen}</p>
                  <div className="kv">
                    <span>Instrument</span>
                    <span className="num">{inst.instrument_name}</span>
                  </div>
                  <div className="kv">
                    <span>Series type</span>
                    <span>{inst.label}</span>
                  </div>
                  <div className="kv">
                    <span>Series id</span>
                    <span className="num">{inst.series_id}</span>
                  </div>
                  <div className="kv">
                    <span>Style</span>
                    <span>European {inst.option_type}, cash-settled in tUSDC</span>
                  </div>
                  <div className="kv">
                    <span>Payoff per lot</span>
                    <span className="num">{inst.option_type === "call" ? "max(S − K, 0)" : "max(K − S, 0)"} × 0.01</span>
                  </div>
                  <div className="kv">
                    <span>Trading stops</span>
                    <span className="num">{fmtSeconds(tradeStop(inst))}</span>
                  </div>
                  <div className="kv">
                    <span>Mark (model)</span>
                    <span className="num">
                      {hasMark ? usd(tk!.mark_price!) : "—"} · {tk && !tkNow ? "not updated" : markText(tk?.mark_status)}
                    </span>
                  </div>
                  <div className="kv">
                    <span>IV · delta</span>
                    <span className="num">
                      {tkNow?.iv ? `${(tkNow.iv * 100).toFixed(1)}%` : "—"} ({tk?.iv_source ?? "—"}) · {(hasMark && tk?.delta?.toFixed(2)) || "—"}
                    </span>
                  </div>
                  <div className="kv">
                    <span>Session band</span>
                    <span className="num">{band ? `${band.floor} – ${band.cap || "no buys"}` : "—"}</span>
                  </div>
                  <div className="kv">
                    <span>Short collateral per lot</span>
                    <span className="num">{usd(collPerLot)} tUSDC</span>
                  </div>
                  <div className="kv">
                    <span>Index</span>
                    <span className="num">
                      {tk?.index_price != null ? usd(tk.index_price) : "—"} · {sourceName(tk?.index_source)}{tk?.index_price != null && !indexFresh(tk, Date.now()) ? " · not updated" : ""}
                    </span>
                  </div>
                  <div className="dim small">
                    Settlement: {inst.settlement}. Series state: <span data-testid="series-state">{inst.state}</span>
                    {inst.state === "finalized" && inst.settlement_price != null && (
                      <>
                        {" "}
                        at {usd(inst.settlement_price)} · payoff per lot {inst.payoff_per_lot}
                      </>
                    )}
                    {inst.fallback_recorded && inst.state === "open" && <> · fallback price recorded (used only if no normal price by T+7 days)</>}
                    {inst.state === "cancelled" && <> · no price by the deadline: collateral released, no payoff</>}.
                  </div>
                  <div className="dim small" data-testid="preview-notes">
                    Marks are a model estimate (Black-Scholes, r = 0). Prototype on the GIWA Sepolia testnet with test USDC; the team maker is labelled
                    in the book, and its depth is not organic volume.
                  </div>
                </details></div>
              </div>
            ) : (
              <>
                <div className="empty">
                  {!instruments.length ? listText : !expiries.length ? "No live series right now." : "Click a call or a put in the chain to open it here."}
                </div>
                {account && (restoring || onboardingNeeded) && <div className="ticket">{action}</div>}
              </>
            )}
          </div>
        </section>
      </main>

      {wallet.prompt && (
        <Modal labelledBy="wallet-prompt-title" onClose={() => answerPrompt(false)}>
            <h4 id="wallet-prompt-title">Main wallet · {wallet.prompt.kind}</h4>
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
        </Modal>
      )}

      {closeFlow && closeCalc && (
        <Modal labelledBy="close-title" className="close-modal" testId="close-modal" onClose={closeFlow.stage === "sending" ? undefined : () => setCloseFlow(null)}>
            {closeFlow.stage === "unknown" ? (
              <>
                <h4 id="close-title" data-testid="close-result-title">Outcome not known · {titleOf(closeFlow.pi)}</h4>
                <div className="muted" data-testid="close-unknown">
                  {closeFlow.unknown}
                </div>
                <button className="btn wide" data-testid="close-done" onClick={() => setCloseFlow(null)}>
                  Done
                </button>
              </>
            ) : closeFlow.stage !== "done" || !closeFlow.result ? (
              <>
                <h4 id="close-title">Close · {titleOf(closeFlow.pi)}</h4>
                <div className="muted">
                  You hold {btc(closeFlow.held)} BTC {closeFlow.long ? "long" : "short"}
                  {closeFlow.avg != null ? `, ${closeFlow.long ? "bought" : "sold"} on average at ${usd(closeFlow.avg, 0)} tUSDC per BTC` : ""}.
                </div>
                <div className="close-stage-label estimate">Estimate · before execution</div>
                <div className="field">
                  <label htmlFor="close-lots">Amount to close · lots (max {closeCalc.max})</label>
                  <div className="stepper">
                    <button
                      type="button"
                      aria-label="One lot less"
                      onClick={() => setCloseFlow({ ...closeFlow, lotsTouched: true, lots: String(Math.max(1, (Math.floor(Number(closeFlow.lots)) || 1) - 1)) })}
                      disabled={closeFlow.stage !== "edit" || Number(closeFlow.lots) <= 1}
                    >
                      −
                    </button>
                    <input
                      id="close-lots"
                      className="num"
                      inputMode="numeric"
                      data-testid="close-lots"
                      value={closeFlow.lots}
                      disabled={closeFlow.stage !== "edit"}
                      onChange={(e) => setCloseFlow({ ...closeFlow, lotsTouched: true, lots: e.target.value.trim() })}
                    />
                    <button
                      type="button"
                      aria-label="One lot more"
                      onClick={() => setCloseFlow({ ...closeFlow, lotsTouched: true, lots: String(Math.min(closeCalc.max, (Math.floor(Number(closeFlow.lots)) || 0) + 1)) })}
                      disabled={closeFlow.stage !== "edit" || Number(closeFlow.lots) >= closeCalc.max}
                    >
                      +
                    </button>
                  </div>
                  <div className="dim small">{closeCalc.n != null ? `${btc(closeCalc.n)} BTC` : ""}</div>
                </div>
                <div className={`headline ${closeFlow.long ? "sell" : ""}`}>
                  <div className="kv big">
                    <span>{closeFlow.long ? "You get now (estimate)" : "You pay now (estimate)"}</span>
                    <b className="num" data-testid="close-estimate">
                      {closeCalc.fillable ? `${usd(closeCalc.estimate)} tUSDC` : "—"}
                    </b>
                  </div>
                  <div className="dim">
                    {closeCalc.estAvg != null
                      ? `${btc(closeCalc.fillable)} BTC at ${usd(closeCalc.estAvg, 0)} tUSDC per BTC on average, from the best ${closeFlow.long ? "bids" : "asks"} now.`
                      : `From the best ${closeFlow.long ? "bids" : "asks"} in the book, refreshed every few seconds.`}
                  </div>
                </div>
                <div className="figures">
                  <div className="kv">
                    <span>{closeFlow.long ? "Lowest you accept" : "Most you pay"}</span>
                    <span className="num" data-testid="close-min">
                      {closeCalc.bound != null ? `${usd(closeCalc.bound)} tUSDC` : "—"}
                    </span>
                  </div>
                  <div className="kv sub">
                    <span>
                      {closeCalc.limit != null ? `your limit ${closeCalc.limit} tUSDC per BTC; nothing ${closeFlow.long ? "sells below" : "is bought above"} it` : ""}
                    </span>
                  </div>
                  {closeCalc.estPnl != null && (
                    <div className="kv">
                      <span>Profit / loss (estimate)</span>
                      <span className={`num ${closeCalc.estPnl >= 0 ? "pos" : "neg"}`} data-testid="close-est-pnl">
                        {signed(closeCalc.estPnl)} tUSDC
                      </span>
                    </div>
                  )}
                </div>
                <div className="field">
                  <label htmlFor="close-limit">{closeFlow.long ? "Lowest price you accept" : "Highest price you pay"} · tUSDC per BTC</label>
                  <input
                    id="close-limit"
                    className="num"
                    inputMode="numeric"
                    data-testid="close-limit"
                    disabled={closeFlow.stage !== "edit"}
                    value={closeFlow.limitTouched ? closeFlow.limit : closeCalc.suggested != null ? String(closeCalc.suggested) : ""}
                    onChange={(e) => setCloseFlow({ ...closeFlow, limit: e.target.value.trim(), limitTouched: true })}
                  />
                  <div className="dim small">
                    {closeFlow.limitTouched && closeCalc.suggested != null ? (
                      <button className="btn link" onClick={() => setCloseFlow({ ...closeFlow, limit: "", limitTouched: false })}>
                        Use {closeCalc.suggested} (5% room, follows the book)
                      </button>
                    ) : (
                      `Set 5% ${closeFlow.long ? "under" : "over"} the worst price needed now, inside the session band${closeFlow.quote?.band ? ` (${closeFlow.quote.band.floor}–${closeFlow.quote.band.cap})` : ""}.`
                    )}
                  </div>
                </div>
                {closeCalc.problem && (
                  <div className={closeCalc.problem.startsWith("Reading") ? "dim" : "neg"} data-testid="close-problem">
                    {closeCalc.problem}
                  </div>
                )}
                {closeCalc.note && <div className="note">{closeCalc.note}</div>}
                {myTrades.some((t) => t.instrument_name === closeFlow.name && t.status === "matched") && (
                  <div className="dim small" data-testid="close-pending">
                    A trade in this contract is still being recorded on GIWA; the size here catches up when it lands, in a few seconds.
                  </div>
                )}
                {closeCalc.manual && (
                  <button
                    className="btn small link"
                    style={{ alignSelf: "flex-start" }}
                    data-testid="close-manual"
                    onClick={() => {
                      const ps = positions.find((x) => x.instrument_name === closeFlow.name);
                      setCloseFlow(null);
                      if (ps) void openManualExit(ps);
                    }}
                  >
                    Use Manual exit instead (signed by your main wallet, no session band)
                  </button>
                )}
                <div className="row2">
                  <button className="btn" data-testid="close-back" onClick={() => setCloseFlow(null)} disabled={closeFlow.stage === "sending"}>
                    Back
                  </button>
                  <button
                    className={`btn ${closeFlow.long ? "sell" : "primary"}`}
                    data-testid="close-confirm"
                    onClick={() => confirmClose(closeCalc)}
                    disabled={!closeCalc.ready || closeFlow.stage !== "edit" || !!busy}
                  >
                    {closeFlow.stage === "sending"
                      ? "Closing…"
                      : `${closeFlow.long ? "Sell" : "Buy back"} ${closeCalc.n ?? "—"} ${closeFlow.pi.option_type} lot${closeCalc.n === 1 ? "" : "s"}`}
                  </button>
                </div>
                <div className="dim small">
                  One reduce-only order: it fills what it can at once and cancels the rest (IOC). Signed in this browser with your session key; your wallet does
                  not open.
                </div>
              </>
            ) : (
              (() => {
                const matched = closeFlow.result;
                const execution = closeExecution(matched.orderId, matched.fillIds, orders, myTrades);
                if (execution.state === "pending") return (
                  <>
                    <h4 id="close-title">Close matched · awaiting confirmation</h4>
                    <div className="close-stage-label estimate" data-testid="close-confirmation-pending">Awaiting blockchain confirmation</div>
                    <div className="note">The order has been matched. The final amount and position change appear here after confirmation; the matched indication is not a completed trade.</div>
                    <button className="btn wide" data-testid="close-done" onClick={() => setCloseFlow(null)}>Done</button>
                  </>
                );
                const r: CloseResult = { ...matched,
                  filled: execution.filled,
                  amount: execution.amount,
                  avgPx: execution.filled ? execution.amount * 100 / execution.filled : null,
                  pnl: closeFlow.avg != null && execution.filled ? (closeFlow.long ? execution.amount - closeFlow.avg * execution.filled / 100 : closeFlow.avg * execution.filled / 100 - execution.amount) : null,
                  remaining: closeFlow.held - execution.filled,
                  released: closeFlow.long ? 0 : execution.filled * Number(closeFlow.pi.collateral_per_lot),
                };
                const fills = myTrades.filter((t) => r.fillIds.includes(t.fill_id));
                const tx = fills.find((t) => t.tx_hash)?.tx_hash;
                return (
                  <>
                    <h4 id="close-title" data-testid="close-result-title">
                      {r.filled === 0 ? "Nothing closed" : r.remaining > 0 ? "Partly closed" : "Position closed"} · {titleOf(closeFlow.pi)}
                    </h4>
                    {r.filled > 0 && <div className="close-stage-label confirmed">Executed · confirmed fill</div>}
                    {r.filled > 0 ? (
                      <div className={`headline ${closeFlow.long ? "sell" : ""}`} data-testid="close-result">
                        <div className="big" data-testid="close-filled">
                          {closeFlow.long ? "Sold" : "Bought back"} {btc(r.filled)} BTC for{" "}
                          <b className="num">{usd(r.amount)} tUSDC</b>
                        </div>
                        <div className="dim">
                          {r.avgPx != null ? `${usd(r.avgPx, 0)} tUSDC per BTC on average` : ""} · your limit was {r.limit}
                        </div>
                      </div>
                    ) : (
                      <div className="neg" data-testid="close-result">
                        {execution.state === "reverted" ? "The blockchain execution reverted. No close was completed." : matched.fillIds.length ? "No lots were executed by this close. Check Positions for the current position." : r.status === "rejected" ? closeReason(r.reason) : closeReason(null)}
                      </div>
                    )}
                    <div className="figures">
                      {r.filled > 0 && (
                        <div className="kv">
                          <span>Profit / loss</span>
                          <span className={`num ${(r.pnl ?? 0) >= 0 ? "pos" : "neg"}`} data-testid="close-pnl">
                            {r.pnl != null ? `${signed(r.pnl)} tUSDC` : "—"}
                          </span>
                        </div>
                      )}
                      {r.filled > 0 && r.pnl != null && closeFlow.avg != null && (
                        <div className="kv sub">
                          <span>
                            against your average {closeFlow.long ? "buy" : "sale"} price of {usd(closeFlow.avg, 0)} on these {btc(r.filled)} BTC
                          </span>
                        </div>
                      )}
                      <div className="kv">
                        <span>Remaining position</span>
                        <span className="num" data-testid="close-remaining">
                          {r.remaining > 0 ? `${btc(r.remaining)} BTC ${closeFlow.long ? "long" : "short"}` : "none"}
                        </span>
                      </div>
                      {r.released > 0 && (
                        <div className="kv">
                          <span>Collateral released</span>
                          <span className="num">{usd(r.released)} tUSDC</span>
                        </div>
                      )}
                      {r.filled > 0 && (
                        <div className="kv">
                          <span>On GIWA</span>
                          <span data-testid="close-settlement">{tx ? txLink(tx) : fills.length ? `recording… (${fills.map((t) => t.status).join(", ")})` : "recording…"}</span>
                        </div>
                      )}
                    </div>
                    <div className={r.remaining > 0 ? "row2" : ""}>
                      <button className={`btn ${r.remaining > 0 ? "" : "wide"}`} data-testid="close-done" onClick={() => setCloseFlow(null)}>
                        Done
                      </button>
                      {r.remaining > 0 && (
                        <button
                          className="btn"
                          data-testid="close-again"
                          onClick={() => {
                            const ps = positions.find((x) => x.instrument_name === closeFlow.name && x.amount_lots !== 0);
                            setCloseFlow(null);
                            if (ps) openClose(ps, r.remaining);
                          }}
                        >
                          {r.filled > 0 ? "Close the rest" : "Try again"}
                        </button>
                      )}
                    </div>
                  </>
                );
              })()
            )}
        </Modal>
      )}

      {manualExit && (
        <Modal labelledBy="exit-title" onClose={busy ? undefined : () => setManualExit(null)}>
            <h4 id="exit-title">Manual exit · {manualExit.p.instrument_name}</h4>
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
                <label htmlFor="exit-lots">Amount (lots, max {exitCap(manualExit.p, manualExit.quote)})</label>
                <input id="exit-lots" className="num" data-testid="exit-lots" value={manualLots} onChange={(e) => setManualLots(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="exit-price">{manualExit.long ? "Lowest price you accept" : "Highest price you accept"}</label>
                <input id="exit-price" className="num" data-testid="exit-price" placeholder="you decide" value={manualPrice} onChange={(e) => setManualPrice(e.target.value)} />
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
              <button className="btn" onClick={() => void refreshManualExit().catch(() => undefined)}>
                Refresh
              </button>
            </div>
            <button className="btn primary" data-testid="exit-sign" onClick={confirmManualExit} disabled={!manualExit.best || !!busy}>
              Sign with main wallet
            </button>
        </Modal>
      )}

      <div className="toasts" role="status" aria-live="polite" aria-atomic="false" data-live="">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.err ? " err" : ""}${t.unknown ? " unknown" : ""}`} data-testid={t.unknown ? "toast-unknown" : undefined}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
