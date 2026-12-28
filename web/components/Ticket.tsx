"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { decodeEventLog, erc20Abi, type TransactionReceipt } from "viem";
import { useSwitchChain } from "wagmi";

import { coreAbi, faucetAbi } from "@/lib/abi";
import { BTC_ADDRESS, CORE_ADDRESS, GAS_FAUCET_URL, USDC_ADDRESS, txUrl } from "@/lib/addresses";
import { ApiError, getQuote, getWalletRoom, type Market, type SignedQuote, type WalletCap, type WalletRoom } from "@/lib/api";
import { giwaSepolia } from "@/lib/chain";
import { connectError } from "@/lib/connectError";
import { syncTrades } from "@/lib/early/client";
import { EXTRA_POSITIONS_PER_DAY } from "@/lib/early/tradePoints";
import { isGridExpiry, SETTLE_AFTER_SEC } from "@/lib/expiry";
import {
  fmtBtc,
  fmtDay,
  fmtPct,
  fmtTimeKst,
  fmtTimeUtc,
  fmtUsd,
  fmtUsd0,
  fmtPremium,
  fmtUsdcAmount,
  fmtUsdcPair,
} from "@/lib/format";
import { txLine, useTx, useWallet } from "@/lib/hooks";
import { marketFull, marketFullText } from "@/lib/marketFull";
import { QUOTE_RETRY_MS, quoteRetryable } from "@/lib/quoteRetry";
import { aheadOf, localDeadline, needsFreshQuote, withLocalFreesAt } from "@/lib/quoteTiming";
import {
  earnAmounts,
  estimatedPremium,
  floorEarnLot,
  makerEarnCapacity,
  quoteMatchesSelection,
  roomWithQuote,
  validEarnSize,
} from "@/lib/earnSelection";
import { requestWalletConnect } from "@/lib/walletLinks";

import type { Side } from "./RateBoard";

const SIZES = ["0.001", "0.005", "0.01", "0.05"];
const LOT = 0.0001;
/** A re-quote this much worse than what was on screen needs a second look. */
const DRIFT = 0.005;

const floorLot = floorEarnLot;
const ceilLot = (v: number) => Math.ceil(v / LOT - 1e-9) * LOT;

/** A quote with its life on this device's clock (quoteTiming.ts): when it arrived and when it runs out. */
type HeldQuote = SignedQuote & { arrivedAt: number; until: number };

/** The id of the position a receipt opened, or null when it opened none. */
function openedId(receipt: TransactionReceipt): bigint | null {
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: coreAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "OptionWritten") return ev.args.id;
    } catch {
      // not ours
    }
  }
  return null;
}

/**
 * A position this ticket opened, with its own terms. The selection can move on
 * while the transaction is under way, by hand or because the listed strikes
 * follow spot, and the result has to say what was really signed.
 */
interface Opened {
  key: string;
  writer: string;
  id: bigint | null;
  hash: `0x${string}`;
  premium: bigint;
  isPut: boolean;
  strike: number;
  qty: number;
  expiry: number;
  collateral: bigint;
}

export function Ticket({
  market,
  side,
  expiry,
  strike,
  now,
  initialSize = "0.01",
  maxSize = Infinity,
  size: controlledSize,
  onSizeChange,
}: {
  market: Market;
  side: Side;
  expiry: number;
  strike: number;
  now: number;
  /** The size the ticket opens with, in BTC. */
  initialSize?: string;
  /** The most this ticket takes, in BTC, below the maker's and the wallet's limits. */
  maxSize?: number;
  size?: string;
  onSizeChange?: (size: string) => void;
}) {
  const isPut = side === "put";
  const token = isPut ? "USDC" : "BTC";
  const wallet = useWallet();
  const tx = useTx();
  const { switchChain, isPending: switching, error: switchError } = useSwitchChain();
  const sizeId = useId();

  // ---------------------------------------------------------------- size
  const [localSize, setLocalSize] = useState(initialSize);
  const size = controlledSize ?? localSize;
  const setSize = (value: string) => onSizeChange ? onSizeChange(value) : setLocalSize(value);
  const qty = Number(size);
  const qtyValid = validEarnSize(size);
  const key = `${wallet.address}|${side}|${strike}|${expiry}|${size}`;
  /** The current question, for a transaction that outlives the one it was signed for. */
  const keyNow = useRef(key);
  keyNow.current = key;

  const [rawQuote, setQuote] = useState<HeldQuote | null>(null);
  const quote = rawQuote && quoteMatchesSelection(rawQuote.quote, { writer: wallet.address, isPut, strike, size, expiry }) ? rawQuote : null;

  /** How far this device's clock is ahead of the server's, in seconds, as of the last answer that said. */
  const clockAhead = useRef(0);

  // ---------------------------------------------------------------- wallet cap
  /**
   * Where this wallet stands against the Earn wallet cap (strike x size of its
   * open positions and its quotes still able to land): the room a new question
   * finds, so the ticket shows the real largest size, zero included, before it
   * asks for a quote.
   */
  const [walletRoom, setWalletRoom] = useState<WalletRoom | null>(null);
  const [walletRoomTick, setWalletRoomTick] = useState(0);
  /**
   * The exact room the desk gave the current question, from its last quote or
   * refusal, until `until` (unix seconds). A quote's room refreshes with every
   * quote. A refusal's holds until the wallet's earlier quotes that took part
   * of the room run out (freesAt), or 20 seconds when only open positions did;
   * then the ticket asks again.
   */
  const [questionRoom, setQuestionRoom] = useState<{ key: string; cap: WalletCap; until: number } | null>(null);
  const answerRoom = questionRoom && questionRoom.key === key && now < questionRoom.until ? questionRoom.cap : null;
  /**
   * While the current question has a quote, its room is the exact one and
   * refreshes with every quote: the separate read waits, so an open ticket
   * costs no extra chain reads.
   */
  const roomFromAnswer = useRef(false);
  roomFromAnswer.current = !!answerRoom && questionRoom?.until === Infinity;
  useEffect(() => setWalletRoom(null), [wallet.address]);
  useEffect(() => {
    const addr = wallet.address;
    if (!addr) return;
    let live = true;
    const load = (always: boolean) => {
      if (!always && roomFromAnswer.current) return;
      getWalletRoom(addr)
        .then((r) => {
          if (!live) return;
          if (r.capped) clockAhead.current = aheadOf(r.now, Math.floor(Date.now() / 1000), clockAhead.current);
          setWalletRoom(r.capped ? withLocalFreesAt(r, clockAhead.current) : r);
        })
        .catch(() => undefined);
    };
    load(true);
    const t = setInterval(() => load(false), 20_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [wallet.address, walletRoomTick]);
  const cap: WalletCap | null = answerRoom ?? (walletRoom?.capped ? walletRoom : null);
  // Read the room again once what holds it back has run out: a refusal's
  // earlier quotes, or the quotes the last read counted.
  useEffect(() => {
    const refusalUntil = questionRoom && questionRoom.until !== Infinity ? questionRoom.until : Infinity;
    const readUntil = walletRoom?.capped && walletRoom.freesAt !== undefined ? walletRoom.freesAt + 1 : Infinity;
    const until = Math.min(refusalUntil, readUntil);
    if (!Number.isFinite(until)) return;
    // Should `until` be past already (an answer without the server's clock, on a device that is ahead),
    // wait a while instead of asking twice a second.
    const wait = until * 1000 - Date.now();
    const t = setTimeout(() => setWalletRoomTick((n) => n + 1), wait > 0 ? Math.max(500, wait) : 5_000);
    return () => clearTimeout(t);
  }, [questionRoom, walletRoom]);
  const capHeldFor = cap?.freesAt !== undefined ? Math.max(1, cap.freesAt - now) : null;
  const capQty = cap ? floorLot(Math.max(0, cap.roomUsdc) / strike) : Infinity;

  const limits = market.limits;
  const ei = market.expiries.indexOf(expiry);
  const si = market[side].strikes.indexOf(strike);
  const cell = ei >= 0 && si >= 0 ? market[side].cells[ei]?.[si] : null;
  const minQty = limits ? Math.max(LOT, ceilLot(limits.minNotionalUsdc / strike)) : LOT;
  const quotedQty = quote ? qty : 0;
  const makerMax = roomWithQuote(makerEarnCapacity(isPut, strike, cell?.premiumPerBtc, market.maker), quotedQty);
  const walletMax = isPut
    ? wallet.usdc !== undefined
      ? Number(wallet.usdc) / 1e6 / strike
      : Infinity
    : wallet.btc !== undefined
      ? Number(wallet.btc) / 1e8
      : Infinity;
  const notionalMax = limits ? limits.maxNotionalUsdc / strike : Infinity;
  const globalRoom = limits
    ? roomWithQuote(Math.max(0, limits.maxTotalNotionalUsdc - limits.openNotionalUsdc) / strike, quotedQty)
    : Infinity;
  const maxQty = floorLot(Math.min(makerMax, walletMax, notionalMax, maxSize, globalRoom, capQty));
  const makerRoom = floorLot(Math.min(market.maker?.active === false ? 0 : makerMax, notionalMax, globalRoom));
  const availableRoom = floorLot(Math.min(makerRoom, maxSize, capQty));
  const suggestSize = !!market.maker && qtyValid && qty > availableRoom + 1e-12 && Number.isFinite(availableRoom) && availableRoom >= minQty;
  // Everyone's room together, not this size: no side, price or amount would fit. Not while this ticket holds a quote, which has its room.
  const full = !quote && marketFull(limits);
  const sizeProblem = full
    ? marketFullText(now)
    : makerRoom < minQty
    ? `The maker has no room for ${isPut ? "puts" : "calls"} at this price right now. Try the other side or check back soon.`
    : cap && capQty < minQty
    ? capHeldFor !== null
      ? `A wallet can have up to ${fmtUsd0(cap.capUsdc)} of positions open at a time (strike × size). Quotes this wallet asked for moments ago still hold part of it for up to ${capHeldFor}s; the ticket asks again then.`
      : `A wallet can have up to ${fmtUsd0(cap.capUsdc)} of positions open at a time (strike × size). ${
          cap.roomUsdc >= 1
            ? `This one has about ${fmtUsd0(Math.floor(cap.roomUsdc))} left, less than the smallest size here.`
            : "This one has no room left."
        } Once a position has passed its fixing, settle it in Portfolio to make room.`
    : !qtyValid
    ? size.trim() === ""
      ? "Enter a size."
      : "Sizes go in steps of 0.0001 BTC."
    : qty < minQty - 1e-12
      ? `The smallest size at this strike is ${fmtBtc(minQty)} BTC.`
      : qty > maxSize + 1e-12
        ? `This ticket takes up to ${fmtBtc(maxSize)} BTC.`
        : cap && qty > capQty + 1e-12
        ? capHeldFor !== null
          ? `This wallet can take up to ${fmtBtc(capQty)} BTC here right now: quotes it asked for moments ago still hold part of its ${fmtUsd0(cap.capUsdc)} limit (strike × size) for up to ${capHeldFor}s.`
          : `This wallet can take up to ${fmtBtc(capQty)} BTC here: a wallet can have up to ${fmtUsd0(cap.capUsdc)} of positions open at a time (strike × size).`
        : qty > makerRoom + 1e-12
          ? `The maker can take up to ${fmtBtc(makerRoom)} BTC here right now.`
          : null;

  // ---------------------------------------------------------------- amounts
  const amounts = earnAmounts(strike, size);
  const qtySats = amounts?.sats ?? 0n;
  /** USDC (1e6) for a put, BTC (1e8) for a covered call. Mirrors the contract. */
  const collateral = isPut ? amounts?.notional ?? 0n : qtySats;
  const notionalUsdc = amounts?.notional ?? 0n;

  // ---------------------------------------------------------------- quote
  const [quoteError, setQuoteError] = useState<string | null>(null);
  /** The last request failed for a reason that passes, so the ticket asks again by itself (quoteRetry.ts). */
  const [retrying, setRetrying] = useState(false);
  /** Set when the beta refused the wallet itself; the fix is on Early access. */
  const [signInNeeded, setSignInNeeded] = useState(false);
  /**
   * The wallet the beta last turned away for having as many positions open as
   * it allows. The limit is the wallet's, whatever the ticket asks, so it holds
   * through a new size or strike until a quote for that wallet comes back.
   */
  const [limitedWallet, setLimitedWallet] = useState<string | null>(null);
  const atLimit = !!wallet.address && limitedWallet === wallet.address;
  const [quoting, setQuoting] = useState(false);
  const [stage, setStage] = useState<"edit" | "review">("edit");
  const [drift, setDrift] = useState<{ from: bigint; to: bigint } | null>(null);
  const [openedHere, setOpened] = useState<Opened | null>(null);
  /** Shown until dismissed, and only to the wallet it belongs to. */
  const opened = openedHere && openedHere.writer === wallet.address ? openedHere : null;
  /** The question on screen is the one just answered with a position: nothing to quote until "Write another". */
  const done = opened?.key === key;
  /**
   * Writ Points once Early access has counted the opening: this position's own
   * (null when its id did not decode), and all the call added, which takes in
   * earlier positions counted at the same time.
   */
  const [earned, setEarned] = useState<Earned | null>(null);
  const requestId = useRef(0);

  const canQuote = !!wallet.address && !wallet.wrongChain && qtyValid && !sizeProblem;

  const fetchQuote = useCallback(async () => {
    if (!wallet.address || !canQuote) return null;
    const id = ++requestId.current;
    setQuoting(true);
    try {
      const signed = await getQuote({ writer: wallet.address, isPut, strike, qty, expiry });
      if (id !== requestId.current) return null;
      if (!quoteMatchesSelection(signed.quote, {writer: wallet.address, isPut, strike, size, expiry})) {
        throw new Error("The maker quote does not match this selection. Please request a fresh quote.");
      }
      const arrivedAt = Math.floor(Date.now() / 1000);
      const until = localDeadline(Number(signed.quote.quoteDeadline), signed.now, arrivedAt);
      const q: HeldQuote = { ...signed, arrivedAt, until };
      clockAhead.current = until - Number(signed.quote.quoteDeadline);
      setQuestionRoom(q.wallet ? { key, cap: withLocalFreesAt(q.wallet, clockAhead.current), until: Infinity } : null);
      setQuote(q);
      setQuoteError(null);
      setLimitedWallet(null);
      return q;
    } catch (e) {
      if (id !== requestId.current) return null;
      setQuote(null);
      setQuoteError(e instanceof TypeError ? "We could not reach the desk. Check your connection." : (e as Error).message);
      setRetrying(quoteRetryable(e));
      setSignInNeeded(e instanceof ApiError && (e.code === "signin" || e.code === "wrong_wallet"));
      setLimitedWallet(e instanceof ApiError && e.code === "wallet_limit" ? wallet.address : null);
      // The exact room for this question: the size check below then says what fits.
      if (e instanceof ApiError && e.code === "wallet_cap" && e.wallet) {
        const at = Math.floor(Date.now() / 1000);
        clockAhead.current = aheadOf(e.now, at, clockAhead.current);
        const room = withLocalFreesAt(e.wallet, clockAhead.current);
        setQuestionRoom({ key, cap: room, until: room.freesAt !== undefined ? room.freesAt + 1 : at + 20 });
      }
      return null;
    } finally {
      if (id === requestId.current) setQuoting(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, canQuote]);

  // A new question gets a new quote, a moment after the last keystroke.
  useEffect(() => {
    ++requestId.current;
    setQuote(null);
    setQuoting(false);
    setQuoteError(null);
    setDrift(null);
    setStage("edit");
    if (!canQuote || done) return;
    const t = setTimeout(fetchQuote, 350);
    return () => { clearTimeout(t); ++requestId.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, canQuote]);

  // Keep the quote fresh while the writer is still choosing. During review it
  // is frozen, so the panel they are reading does not change under them.
  const deadline = quote?.until ?? 0;
  const left = deadline - now;
  useEffect(() => {
    if (!quote || stage !== "edit" || tx.busy || quoting) return;
    if (left <= 4) fetchQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now]);

  // A refusal that passes would otherwise leave the ticket without a price until
  // the writer changed something. Slowly, and not from a tab nobody is looking at.
  useEffect(() => {
    if (!quoteError || !retrying || quote || quoting || done || !canQuote || tx.busy) return;
    const t = setInterval(() => {
      if (!document.hidden) fetchQuote();
    }, QUOTE_RETRY_MS);
    return () => clearInterval(t);
  }, [quoteError, retrying, quote, quoting, done, canQuote, tx.busy, fetchQuote]);

  // ---------------------------------------------------------------- actions
  const balance = isPut ? wallet.usdc : wallet.btc;
  const allowance = isPut ? wallet.usdcAllowance : wallet.btcAllowance;
  const tokenAddress = isPut ? USDC_ADDRESS : BTC_ADDRESS;
  const short = balance !== undefined && qtyValid && balance < collateral;
  const needsApproval = allowance !== undefined && qtyValid && allowance < collateral;
  const noGas = wallet.eth !== undefined && wallet.eth === 0n;

  // After a claim or an approval, the wallet reads have to come from its block
  // or a later one before this ticket trusts them. useTx waits for that, but a
  // slow or failing RPC can leave them older, and an older read would offer the
  // same transaction again. Until then the button says what it is waiting for.
  const [heldFor, setHeldFor] = useState<{ block: bigint; label: string } | null>(null);
  const holding = heldFor && !(wallet.readAt !== undefined && wallet.readAt >= heldFor.block) ? heldFor.label : null;
  useEffect(() => {
    if (!holding) return;
    const t = setInterval(wallet.refetch, 2_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holding]);

  const claim = async () => {
    const receipt = await tx.send(`Claim test ${token}`, { abi: faucetAbi, address: tokenAddress, functionName: "faucet" });
    if (receipt) setHeldFor({ block: receipt.blockNumber, label: `Updating your ${token} balance…` });
  };

  const approve = async () => {
    const receipt = await tx.send(`Approve ${token}`, {
      abi: erc20Abi,
      address: tokenAddress,
      functionName: "approve",
      // Exactly what this trade locks. An unlimited approval on an unaudited
      // contract is a risk nobody needs to take for one position.
      args: [CORE_ADDRESS, collateral],
    });
    if (receipt) setHeldFor({ block: receipt.blockNumber, label: "Updating your approval…" });
  };

  const sign = async () => {
    let q = quote;
    // The wallet's confirmation and the block both come out of what is left of
    // the quote: a quote that has used up much of its life while the writer was
    // reading goes for a fresh one first (see quoteTiming.ts). If the new price
    // is materially worse, stop and show both numbers.
    if (!q || needsFreshQuote(q.until - Math.floor(Date.now() / 1000), q.until - q.arrivedAt)) {
      const before = q ? BigInt(q.quote.premium) : null;
      q = await fetchQuote();
      if (!q) return;
      const after = BigInt(q.quote.premium);
      if (before !== null && Number(after) < Number(before) * (1 - DRIFT)) {
        setDrift({ from: before, to: after });
        return;
      }
    }
    setDrift(null);
    const w = q.quote;
    const receipt = await tx.send("Write option", {
      abi: coreAbi,
      address: CORE_ADDRESS,
      functionName: "writeOption",
      args: [
        {
          writer: w.writer,
          maker: w.maker,
          isPut: w.isPut,
          strike: BigInt(w.strike),
          qty: BigInt(w.qty),
          expiry: BigInt(w.expiry),
          premium: BigInt(w.premium),
          quoteDeadline: BigInt(w.quoteDeadline),
          nonce: BigInt(w.nonce),
        },
        q.signature,
      ],
      verify: (r) => {
        if (openedId(r) === null) throw new Error("The transaction went through but opened no position. Check Portfolio.");
      },
    });
    if (!receipt) return;
    const id = openedId(receipt);
    const hash = receipt.transactionHash;
    setOpened({ key, writer: wallet.address!, id, hash, premium: BigInt(w.premium), isPut, strike, qty, expiry, collateral });
    if (keyNow.current === key) {
      // Its quote is used. A new question asked meanwhile keeps its own state.
      ++requestId.current;
      setQuoting(false);
      setQuote(null);
      setStage("edit");
    }
    wallet.refetch();
    // The new position takes from the wallet cap: read where the wallet stands again.
    setWalletRoomTick((n) => n + 1);
    // Writ Points for it, counted from this opening's OptionWritten log. A wallet
    // not signed in to Early access, or points not open, answers with an error:
    // the screen then just says nothing about points.
    setEarned(null);
    syncTrades(receipt.transactionHash)
      .then((r) =>
        setEarned({
          hash,
          own: id === null ? null : (r.added.positions.find((p) => p.position === String(id))?.points ?? 0),
          total: r.added.points,
          // Counted past the day's limit of extra positions: no WP for it.
          capped: (r.added.capped ?? 0) > 0,
          // The wallet's first position: its WP wait for the end of the UTC day.
          pending: r.added.pending ?? 0,
        }),
      )
      .catch(() => setEarned(null));
  };

  // ---------------------------------------------------------------- CTA
  const cta = ((): { label: string; onClick?: () => void; href?: string; to?: string; disabled?: boolean } => {
    if (limits?.paused) return { label: "New positions are paused", disabled: true };
    if (full && !wallet.wrongChain && !tx.busy) return { label: "Earn is full right now", disabled: true };
    if (!wallet.isConnected && sizeProblem) return { label: "Adjust the size to continue", disabled: true };
    if (!wallet.isConnected) {
      return {
        label: "Connect a wallet",
        onClick: requestWalletConnect,
      };
    }
    if (wallet.wrongChain) {
      if (switching) return { label: "Switching to GIWA Sepolia…", disabled: true };
      return { label: "Switch to GIWA Sepolia", onClick: () => switchChain({ chainId: giwaSepolia.id }) };
    }
    // The beta allows no more open positions for this wallet: nothing here can be
    // signed, so there is nothing to claim or approve either.
    if (atLimit) return { label: "View open position", to: "/positions" };
    if (sizeProblem) return { label: "Adjust the size", disabled: true };
    if (noGas) return { label: "Get test ETH for gas ↗", href: GAS_FAUCET_URL };
    if (holding) return { label: holding, disabled: true };
    if (short) return { label: `Claim test ${token}`, onClick: claim };
    // Approve only once the desk has quoted this trade: a quote it refused (the
    // wallet's limit, a closed beta, a size cap) is a trade an allowance cannot help.
    if (!quote) {
      if (quoteError && !quoting) return { label: "Try again", onClick: () => void fetchQuote() };
      return { label: "Asking makers…", disabled: true };
    }
    if (needsApproval) return { label: `Approve ${isPut ? fmtUsdcAmount(collateral) : fmtBtc(qty)} ${token}`, onClick: approve };
    if (stage === "edit") return { label: "Review", onClick: () => setStage("review") };
    return {
      label: `Sign and receive ${fmtPremium(BigInt(quote.quote.premium))} USDC`,
      onClick: sign,
    };
  })();

  // ---------------------------------------------------------------- render
  const premium = quote ? BigInt(quote.quote.premium) : cell ? estimatedPremium(cell.premiumPerBtc, size) : null;
  const firm = !!quote;
  const apr = quote ? quote.meta.aprPct : cell?.aprPct;
  const prob = quote ? quote.meta.probAssigned : cell?.probAssigned;
  const premiumPerBtc = premium !== null && qtyValid ? Number(premium) / 1e6 / qty : null;
  const effective = premiumPerBtc === null ? null : isPut ? strike - premiumPerBtc : strike + premiumPerBtc;

  const openedPanel = opened && (
    <OpenedPanel
      opened={opened}
      earned={earned?.hash === opened.hash ? earned : null}
      dismissLabel={done ? "Write another" : "Close"}
      onDismiss={() => {
        setOpened(null);
        if (!done) return;
        tx.reset();
        fetchQuote();
      }}
    />
  );
  if (done) return openedPanel;

  return (
    <>
    {openedPanel}
    <div className={`sheet earn-ticket ${openedPanel ? "mt-4" : ""}`} data-testid="earn-ticket">
      {/* ------------------------------------------------ the question */}
      <div className="earn-ticket-heading">
        <div className="label">02 / Your position · {isPut ? "Buy lower" : "Sell higher"}</div>
        <h2 className="display mt-2 text-[22px] leading-snug">
          {isPut ? "Buy" : "Sell"} BTC at {fmtUsd0(strike)} on {fmtDay(expiry)}
        </h2>
        <p className="mt-1 text-[13px] text-ink-500">
          Fixing at {fmtTimeUtc(expiry)} · {fmtTimeKst(expiry)}
        </p>
      </div>

      {/* ------------------------------------------------ size */}
      <div className="earn-size-section">
        <div className="flex items-baseline justify-between">
          <label htmlFor={sizeId} className="label">
            Your amount
          </label>
          {wallet.isConnected && balance !== undefined && (
            <span className="text-[12.5px] text-ink-400">
              You have {isPut ? `${fmtUsdcAmount(balance)} USDC` : `${fmtBtc(Number(balance) / 1e8)} BTC`}
            </span>
          )}
        </div>
        <div className="earn-size-controls"><div className="relative">
          <input
            id={sizeId}
            className="field pr-14"
            inputMode="decimal"
            autoComplete="off"
            value={size}
            disabled={stage !== "edit" || tx.busy}
            onChange={(e) => setSize(e.target.value.replace(",", ".").replace(/[^0-9.]/g, ""))}
          />
          <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 font-mono text-[14px] text-ink-400">
            BTC
          </span>
        </div>
        <div className="earn-size-presets flex flex-wrap gap-1.5">
          {SIZES.filter((s) => Number(s) <= maxSize + 1e-12).map((s) => (
            <button
              key={s}
              className="chip"
              data-active={size === s}
              aria-pressed={size === s}
              disabled={stage !== "edit" || tx.busy}
              onClick={() => setSize(s)}
            >
              {s}
            </button>
          ))}
          {wallet.isConnected && Number.isFinite(maxQty) && maxQty >= minQty && (
            <button
              className="chip"
              disabled={stage !== "edit" || tx.busy}
              onClick={() => setSize(maxQty.toFixed(4).replace(/0+$/, "").replace(/\.$/, ""))}
            >
              Max
            </button>
          )}
        </div></div>
        {full && <div className="earn-capacity" role="status" data-testid="earn-full"><p>{sizeProblem}</p></div>}
        {!full && !suggestSize && sizeProblem && size !== "" && <p className="mt-2 text-[12px] text-bad" role="status">{sizeProblem}</p>}
        {suggestSize && (
          <div className="earn-capacity" role="status" data-testid="earn-capacity">
            <p>Your {fmtBtc(qty)} BTC is unchanged. Available capacity is approximately {fmtBtc(availableRoom)} BTC right now.</p>
            <button type="button" disabled={stage !== "edit" || tx.busy} onClick={() => setSize(availableRoom.toFixed(4).replace(/0+$/, "").replace(/\.$/, ""))}>Use {fmtBtc(availableRoom)} BTC</button>
          </div>
        )}
      </div>

      {/* ------------------------------------------------ what you get now */}
      <div className="earn-money-section">
        <div className="earn-money-pair">
          <div><span className="label">You lock until expiry</span><strong className="earn-money-value num" data-testid="earn-collateral">{qtyValid ? isPut ? fmtUsdcAmount(collateral) : fmtBtc(qty) : "—"}</strong><span className="earn-money-unit">test {token}</span></div>
          <div><span className="label">{firm ? "Signed maker premium" : "Est. premium today"}</span><strong className="earn-money-value num" data-testid="earn-premium">{premium === null ? "—" : `${firm ? "" : "≈ "}${fmtPremium(premium)}`}</strong><span className="earn-money-unit">test USDC · paid upfront</span></div>
        </div>
        <div className="earn-quote-status flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1" data-connected={wallet.isConnected}>
          <span className="text-[12px] text-ink-400">
            {firm
              ? `Best of ${quote?.competingBids ?? 1} maker${(quote?.competingBids ?? 1) === 1 ? "" : "s"}`
              : wallet.isConnected
                ? quoting
                  ? "Asking makers…"
                  : "Indicative"
                : "Indicative, connect for a firm price"}
          </span>
        </div>

        {firm && stage === "edit" && (
          <div className="mt-4">
            <div className="h-[2px] w-full bg-paper-line">
              <div
                key={quote?.quote.nonce}
                className="quote-timer"
                style={{
                  animation: `quote-drain ${Math.max(0, deadline - Math.floor(Date.now() / 1000))}s linear forwards`,
                }}
              />
            </div>
            <p className="mt-1.5 text-[12px] text-ink-400">
              {left > 0 ? `Quote holds for ${left}s, then refreshes.` : "Refreshing…"}
            </p>
          </div>
        )}
        {quoteError && (
          <p className="mt-3 text-[13.5px] text-bad">
            {quoteError}
            {signInNeeded && (
              <>
                {" "}
                <Link href="/early" className="link">
                  Go to Early access
                </Link>
              </>
            )}
          </p>
        )}
      </div>

      {/* ------------------------------------------------ at expiry */}
      <div className="earn-outcomes" data-testid="earn-outcomes">
        <div className="label">
          At the fixing, {fmtTimeUtc(expiry)} on {fmtDay(expiry)}
        </div>
        <ul className="mt-3 space-y-3 text-[14px]">
          <Outcome
            when={isPut ? `BTC at or above ${fmtUsd0(strike)}` : `BTC at or below ${fmtUsd0(strike)}`}
            then={
              isPut
                ? `${qtyValid ? fmtUsdcAmount(collateral) : "—"} test USDC returns to your wallet.`
                : `${qtyValid ? fmtBtc(qty) : "—"} test BTC returns to your wallet.`
            }
          />
          <Outcome
            when={isPut ? `BTC below ${fmtUsd0(strike)}` : `BTC above ${fmtUsd0(strike)}`}
            then={
              isPut
                ? `${qtyValid ? fmtBtc(qty) : "—"} test BTC arrives in your wallet. Your locked USDC buys it at ${fmtUsd0(strike)}.`
                : `${qtyValid ? fmtUsdcAmount(notionalUsdc) : "—"} test USDC arrives in your wallet. Your locked BTC is sold at ${fmtUsd0(strike)}.`
            }
          />
        </ul>
        <p className="mt-3 text-[13px] text-ink-500">Either way, the premium is yours to keep.</p>
      </div>

        <details className="earn-pricing-details"><summary>Pricing details · annual rate & model</summary><dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-[13.5px]">
          {/* Annualized, minutes to a fixing read as hundreds of percent: true, and not a rate anyone earns. */}
          {isGridExpiry(expiry) && (
            <>
              <dt className="text-ink-500">Annual rate</dt>
              <dd className="num text-right text-ink">{apr === undefined ? "—" : fmtPct(apr)}</dd>
            </>
          )}
          <dt className="text-ink-500">{isPut ? "Your buy price, net" : "Your sell price, net"}</dt>
          <dd className="num text-right text-ink">{effective === null ? "—" : fmtUsd(effective)}</dd>
          <dt className="text-ink-500">Chance of assignment</dt>
          <dd className="num text-right text-ink">
            {prob === undefined ? "—" : `${Math.round(prob * 100)}%`}
            <span className="ml-1 font-sans text-[11.5px] text-ink-400">model</span>
          </dd>
        </dl></details>
      {/* ------------------------------------------------ review */}
      {stage === "review" && quote && (
        <div className="border-b border-paper-line bg-paper-sunk px-5 py-5">
          <div className="label">Check before you sign</div>
          <div className="mt-3 space-y-1.5 text-[14px]">
            <Leader label="You lock" value={isPut ? `${fmtUsdcAmount(collateral)} USDC` : `${fmtBtc(qty)} BTC`} />
            <Leader label="You receive now" value={`${fmtPremium(BigInt(quote.quote.premium))} USDC`} />
            <Leader label={isPut ? "You may buy" : "You may sell"} value={`${fmtBtc(qty)} BTC at ${fmtUsd0(strike)}`} />
            <Leader label="Fixing" value={`${fmtDay(expiry)}, ${fmtTimeUtc(expiry)}`} />
            <Leader label="Price source" value="Pyth BTC/USD" />
          </div>
          <p className="mt-3 text-[12.5px] leading-relaxed text-ink-500">
            Your collateral stays locked until the fixing; positions cannot be closed early. Testnet contracts,
            unaudited.
          </p>
        </div>
      )}

      {/* ------------------------------------------------ action */}
      <div className="earn-ticket-action">
        {drift && (
          <p className="mb-3 text-[13.5px] text-warn">
            The price moved from {fmtUsdcPair(drift.from, drift.to)[0]} to {fmtUsdcPair(drift.from, drift.to)[1]} USDC while you were
            reading. Nothing was sent. Sign again to accept the new price.
          </p>
        )}
        {cta.to ? (
          <Link className="btn-primary h-12 w-full" href={cta.to}>
            {cta.label}
          </Link>
        ) : cta.href ? (
          <a className="btn-primary h-12 w-full" href={cta.href} target="_blank" rel="noreferrer">
            {cta.label}
          </a>
        ) : (
          <button
            className="btn-primary h-12 w-full"
            disabled={cta.disabled || tx.busy}
            onClick={cta.onClick}
          >
            {tx.busy ? txLine(tx.state) : cta.label}
          </button>
        )}
        {stage === "review" && !tx.busy && (
          <button className="mt-2 w-full py-2 text-[13.5px] text-ink-500 hover:text-ink" onClick={() => setStage("edit")}>
            Back
          </button>
        )}
        {wallet.wrongChain && switchError && !switching && (
          <p className="mt-3 text-[13.5px] text-bad" role="alert">{connectError(switchError)}</p>
        )}
        {tx.state.status === "error" && (
          <div className="mt-3 text-[13.5px]">
            <p className="text-bad">{tx.state.error}</p>
            {/* A quote that ran out, or was used, is fixed by a fresh one: one click, then sign again. */}
            {(tx.state.reason === "QuoteExpired" || tx.state.reason === "NonceAlreadyUsed") && (
              <button
                className="btn-quiet btn-sm mt-2"
                disabled={quoting}
                onClick={async () => {
                  tx.reset();
                  setDrift(null);
                  await fetchQuote();
                }}
              >
                {quoting ? "Getting a fresh quote…" : "Get a fresh quote"}
              </button>
            )}
          </div>
        )}
        {tx.state.status === "done" && tx.state.label !== "Write option" && (
          <p className="mt-3 text-[13.5px] text-good">{tx.state.label}: done.</p>
        )}
        {short && wallet.isConnected && !tx.busy && !holding && (
          <p className="mt-3 text-[12.5px] text-ink-500">
            This needs {isPut ? `${fmtUsdcAmount(collateral)} USDC` : `${fmtBtc(qty)} BTC`}. The test faucet gives{" "}
            {isPut ? "2,000 USDC" : "1 BTC"} every 8 hours.
          </p>
        )}
      </div>
    </div>
    </>
  );
}

/** The WP counted for the position a transaction opened, and any that waits for the end of its day. */
interface Earned {
  hash: string;
  own: number | null;
  total: number;
  capped: boolean;
  pending: number;
}

/** What the last signature opened, in the terms it was signed for. */
function OpenedPanel({
  opened,
  earned,
  dismissLabel,
  onDismiss,
}: {
  opened: Opened;
  earned: Earned | null;
  dismissLabel: string;
  onDismiss: () => void;
}) {
  const { isPut, strike, qty, expiry, collateral } = opened;
  return (
    <div className="sheet p-6" role="status">
      <div className="label">Position opened{opened.id !== null ? ` · #${opened.id}` : ""}</div>
      <p className="display mt-3 text-[28px] leading-tight">{fmtPremium(opened.premium)} USDC is in your wallet.</p>
      <p className="mt-3 text-[14.5px] text-ink-500">
        {isPut
          ? `At ${fmtTimeUtc(expiry)} on ${fmtDay(expiry)}, if BTC is below ${fmtUsd0(strike)} you buy ${fmtBtc(qty)} BTC at that price; otherwise your ${fmtUsdcAmount(collateral)} USDC comes back.`
          : `At ${fmtTimeUtc(expiry)} on ${fmtDay(expiry)}, if BTC is above ${fmtUsd0(strike)} you sell ${fmtBtc(qty)} BTC at that price; otherwise your BTC comes back.`}{" "}
        {isGridExpiry(expiry)
          ? "Settlement happens by itself shortly after the fixing."
          : `From ${fmtTimeUtc(expiry + SETTLE_AFTER_SEC)} you can settle it in Portfolio; if you don't, the keeper settles it for you.`}
      </p>
      {earned && earned.total === 0 && earned.capped && (
        <p className="mt-3 text-[14.5px] text-ink">
          Counted, with no WP: today&apos;s {EXTRA_POSITIONS_PER_DAY} extra positions have earned theirs. The limit goes
          by the day a position is checked (UTC), not the day it was opened; positions checked from 00:00 UTC earn
          again.{" "}
          <Link href="/early#steps" className="link">
            See your points
          </Link>
        </p>
      )}
      {earned && earned.total > 0 && (
        <p className="mt-3 text-[14.5px] text-ink">
          {!earned.own
            ? `${earned.total} WP added to your Early access pass for your positions.`
            : earned.total > earned.own
              ? `+${earned.own} WP for this position. With earlier positions counted now, ${earned.total} WP in all were added to your Early access pass.`
              : `+${earned.own} WP for this position, added to your Early access pass.`}{" "}
          <Link href="/early#steps" className="link">
            See your points
          </Link>
        </p>
      )}
      {earned && earned.pending > 0 && (
        <p className="mt-3 text-[14.5px] text-ink">
          {earned.pending} WP for your first position are pending. They are not in your total yet, and are confirmed
          after this day ends at 00:00 UTC.{" "}
          <Link href="/early#steps" className="link">
            See your points
          </Link>
        </p>
      )}
      <div className="mt-6 flex flex-wrap gap-2">
        <Link href="/positions" className="btn-ink btn-sm">
          View in portfolio
        </Link>
        <a href={txUrl(opened.hash)} target="_blank" rel="noreferrer" className="btn-quiet btn-sm">
          Transaction ↗
        </a>
        <button className="btn-quiet btn-sm" onClick={onDismiss}>
          {dismissLabel}
        </button>
      </div>
    </div>
  );
}

function Outcome({ when, then }: { when: string; then: string }) {
  return (
    <li className="grid grid-cols-[auto_1fr] gap-x-3">
      <span className="mt-[7px] h-[7px] w-[7px] rounded-full border border-ink-400" aria-hidden="true" />
      <div>
        <div className="text-[13px] text-ink-500">If {when}</div>
        <div className="text-ink">{then}</div>
      </div>
    </li>
  );
}

function Leader({ label, value }: { label: string; value: string }) {
  return (
    <div className="dotted-row">
      <span className="text-ink-500">{label}</span>
      <span className="leader" />
      <span className="num text-right text-ink">{value}</span>
    </div>
  );
}
