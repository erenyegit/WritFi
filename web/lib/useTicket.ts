"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { decodeEventLog, erc20Abi, TransactionReceiptNotFoundError, type TransactionReceipt } from "viem";
import { usePublicClient, useSwitchChain } from "wagmi";

import { coreAbi, faucetAbi } from "@/lib/abi";
import { BTC_ADDRESS, CORE_ADDRESS, USDC_ADDRESS } from "@/lib/addresses";
import { ApiError, getQuote, getWalletRoom, type Market, type SignedQuote, type WalletCap, type WalletRoom } from "@/lib/api";
import { giwaSepolia } from "@/lib/chain";
import { syncTrades } from "@/lib/early/client";
import {
  earnAmounts,
  estimatedPremium,
  floorEarnLot,
  makerEarnCapacity,
  quoteMatchesSelection,
  roomWithQuote,
  validEarnSize,
} from "@/lib/earnSelection";
import { leastPremium, type Terms } from "@/lib/earnScenario";
import { fmtBtc, fmtUsd0 } from "@/lib/format";
import { useTx, useWallet } from "@/lib/hooks";
import { marketFull, marketFullText } from "@/lib/marketFull";
import { QUOTE_RETRY_MS, quoteRetryable } from "@/lib/quoteRetry";
import { aheadOf, localDeadline, needsFreshQuote, withLocalFreesAt } from "@/lib/quoteTiming";

export type Side = "put" | "call";

const LOT = 0.0001;
/** How a transaction that opens a position is named while it runs. */
export const WRITE_LABEL = "Write option";
/** Past its quote's deadline by this long, an unmined opening can only revert. */
const LANDED_BY_S = 60;

const floorLot = floorEarnLot;
const ceilLot = (v: number) => Math.ceil(v / LOT - 1e-9) * LOT;

/** A quote with its life on this device's clock (quoteTiming.ts): when it arrived and when it runs out. */
export type HeldQuote = SignedQuote & { arrivedAt: number; until: number };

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

/** The WP counted for the position a transaction opened, and any that waits for the end of its day. */
export interface Earned {
  hash: string;
  own: number | null;
  total: number;
  capped: boolean;
  pending: number;
}

/**
 * A position this ticket opened, with its own terms. The selection can move on
 * while the transaction is under way, by hand or because the listed strikes
 * follow spot, and the result has to say what was really signed.
 */
export interface Opened {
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

/** An opening on its way: the same terms, before there is a position, and until when its quote can land. */
interface Sent extends Omit<Opened, "id"> {
  deadline: number;
}

/**
 * Everything one Earn ticket knows and can do, apart from how it looks: the
 * size it may take, the maker's signed quote and its life, balances and
 * approvals, and the transaction with its result. The question (side, target,
 * expiry, size) belongs to whoever renders it.
 */
export function useTicket({
  market,
  side,
  expiry,
  strike,
  now,
  size,
  maxSize = Infinity,
}: {
  market: Market;
  side: Side;
  expiry: number;
  strike: number;
  now: number;
  /** BTC, as text; "" while the amount on screen is not one. */
  size: string;
  /** The most this ticket takes, in BTC, below the maker's and the wallet's limits. */
  maxSize?: number;
}) {
  const isPut = side === "put";
  const token = isPut ? "USDC" : "BTC";
  const wallet = useWallet();
  const tx = useTx();
  const { switchChain, isPending: switching, error: switchError } = useSwitchChain();
  const client = usePublicClient({ chainId: giwaSepolia.id });

  // ---------------------------------------------------------------- size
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
  /**
   * The most this ticket could take whatever the wallet holds, and which limit
   * sets it: the maker and the desk, this wallet's own cap, or the ticket's.
   */
  const room = {
    qty: availableRoom,
    by: makerRoom <= Math.min(capQty, maxSize) ? ("maker" as const) : capQty <= maxSize ? ("wallet" as const) : ("ticket" as const),
  };
  /**
   * Why this size cannot be quoted, and what kind of limit it is: "market" (no
   * one has room: no side, price or amount would fit), "full" (the maker has no
   * room on this side), "wallet" (this wallet's own cap leaves no
   * room), "amount" (not a size, or below the smallest one), or "room" (a
   * smaller size would do).
   */
  const problem = ((): { kind: "market" | "full" | "wallet" | "amount" | "room"; text: string } | null => {
    // Not while this ticket holds a quote, which has its room.
    if (!quote && marketFull(limits)) return { kind: "market", text: marketFullText(now) };
    if (makerRoom < minQty) {
      return { kind: "full", text: `The maker has no room for ${isPut ? "buy" : "sell"} offers at this price right now. Your amount is unchanged.` };
    }
    if (cap && capQty < minQty) {
      const limit = `A wallet can have up to ${fmtUsd0(cap.capUsdc)} of positions open at a time (target × BTC).`;
      return {
        kind: "wallet",
        text:
          capHeldFor !== null
            ? `${limit} Quotes this wallet asked for moments ago still hold part of it for up to ${capHeldFor}s; a new one is asked for then.`
            : `${limit} ${
                cap.roomUsdc >= 1
                  ? `This one has about ${fmtUsd0(Math.floor(cap.roomUsdc))} left, less than the smallest amount here.`
                  : "This one has no room left."
              } Once a position has passed its expiry, settle it in Portfolio to make room.`,
      };
    }
    if (!qtyValid) return { kind: "amount", text: "Amounts go in steps of 0.0001 BTC." };
    if (qty < minQty - 1e-12) return { kind: "amount", text: `The smallest amount at this price is ${fmtBtc(minQty)} BTC.` };
    if (qty > maxSize + 1e-12) return { kind: "room", text: `This ticket takes up to ${fmtBtc(maxSize)} BTC. Your ${fmtBtc(qty)} BTC is unchanged.` };
    if (cap && qty > capQty + 1e-12) {
      return {
        kind: "room",
        text:
          capHeldFor !== null
            ? `This wallet can take up to ${fmtBtc(capQty)} BTC here right now: quotes it asked for moments ago still hold part of its ${fmtUsd0(cap.capUsdc)} limit for up to ${capHeldFor}s.`
            : `This wallet can take up to ${fmtBtc(capQty)} BTC here: a wallet can have up to ${fmtUsd0(cap.capUsdc)} of positions open at a time (target × BTC).`,
      };
    }
    if (qty > makerRoom + 1e-12) {
      return { kind: "room", text: `Only about ${fmtBtc(makerRoom)} BTC is available at this price right now. Your ${fmtBtc(qty)} BTC is unchanged.` };
    }
    return null;
  })();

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

  /** An opening sent from here whose receipt never came: no second one until it is known how it went. */
  const [sentHere, setUnconfirmed] = useState<Sent | null>(null);
  const unconfirmed = sentHere && sentHere.writer === wallet.address ? sentHere : null;

  const canQuote = !!wallet.address && !wallet.wrongChain && qtyValid && !problem && !unconfirmed;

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
      // Nothing left to review: the ticket says what went wrong.
      setStage("edit");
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
    return !!receipt;
  };

  /**
   * A fresh quote for the one on screen that ran out. The writer stays in
   * review and sees both premiums when they differ.
   */
  const refreshQuote = async () => {
    const before = quote ? BigInt(quote.quote.premium) : null;
    const q = await fetchQuote();
    if (!q) return;
    const after = BigInt(q.quote.premium);
    setDrift(before !== null && before !== after ? { from: before, to: after } : null);
  };

  /** What follows a confirmed opening: its result on screen, fresh reads, and its Writ Points. */
  const finish = (receipt: TransactionReceipt, sent: Omit<Sent, "deadline">) => {
    const id = openedId(receipt);
    const hash = receipt.transactionHash;
    setUnconfirmed(null);
    setOpened({ ...sent, id, hash });
    if (keyNow.current === sent.key) {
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
    syncTrades(hash)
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

  const sign = async () => {
    if (unconfirmed) return;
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
      if (before !== null && after < leastPremium(before)) {
        setDrift({ from: before, to: after });
        return;
      }
    }
    setDrift(null);
    const w = q.quote;
    const terms = { key, writer: wallet.address!, premium: BigInt(w.premium), isPut, strike, qty, expiry, collateral };
    const { receipt, unconfirmed: hash } = await tx.attempt(WRITE_LABEL, {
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
    if (receipt) finish(receipt, { ...terms, hash: receipt.transactionHash });
    else if (hash) {
      setUnconfirmed({ ...terms, hash, deadline: q.until });
      setStage("edit");
    }
  };

  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  /** Looks the unconfirmed opening up again. It only reads: nothing is sent. */
  const checkSent = async () => {
    if (!unconfirmed || !client || checking) return;
    setChecking(true);
    setCheckNote(null);
    try {
      const receipt = await client.getTransactionReceipt({ hash: unconfirmed.hash });
      tx.reset();
      if (receipt.status === "success" && openedId(receipt) !== null) finish(receipt, unconfirmed);
      else {
        setUnconfirmed(null);
        setCheckNote("That transaction did not open a position. Your collateral was not taken.");
      }
    } catch (e) {
      setCheckNote(
        e instanceof TransactionReceiptNotFoundError
          ? "The network has no result for it yet."
          : "We could not reach the network. Try again in a moment.",
      );
    } finally {
      setChecking(false);
    }
  };
  /**
   * The contract refuses a quote past its deadline, so an opening still unmined
   * well after it can no longer happen under this quote and the ticket may let go.
   */
  const canLetGo = !!unconfirmed && now > unconfirmed.deadline + LANDED_BY_S;
  const letGo = () => {
    if (!canLetGo) return;
    setUnconfirmed(null);
    setCheckNote(null);
    tx.reset();
  };

  // ---------------------------------------------------------------- figures
  const premium = quote ? BigInt(quote.quote.premium) : cell ? estimatedPremium(cell.premiumPerBtc, size) : null;
  /** The position on screen, signed or estimated; null while there is no amount or price for one. */
  const terms: Terms | null =
    amounts && premium !== null ? { isPut, strike, sats: amounts.sats, notional: amounts.notional, premium } : null;

  /** Closes the result. The question it answered is quoted again. */
  const dismissOpened = () => {
    setOpened(null);
    if (!done) return;
    tx.reset();
    if (canQuote) void fetchQuote();
  };

  return {
    /** Changes with the question: the wallet, side, target, expiry or size. */
    key,
    isPut,
    token,
    side,
    strike,
    expiry,
    now,
    wallet,
    tx,
    // the question
    qty,
    qtyValid,
    problem,
    /** Seconds until this wallet's earlier quotes give their share of its cap back, when they hold any. */
    capHeldFor,
    minQty,
    maxQty,
    room,
    /** The most this ticket ever takes, whatever room there is. */
    maxSize,
    walletCap: cap,
    /** The most a smaller size could be right now, when that is what is in the way. */
    suggested: suggestSize ? availableRoom : null,
    collateral,
    // the quote
    quote,
    firm: !!quote,
    terms,
    premium,
    left,
    quoting,
    quoteError,
    signInNeeded,
    atLimit,
    fetchQuote,
    refreshQuote,
    drift,
    setDrift,
    aprPct: quote ? quote.meta.aprPct : cell?.aprPct,
    probAssigned: quote ? quote.meta.probAssigned : cell?.probAssigned,
    // the steps
    stage,
    setStage,
    paused: !!limits?.paused,
    noGas,
    short,
    needsApproval,
    holding,
    claim,
    approve,
    sign,
    switching,
    switchError,
    switchNetwork: () => switchChain({ chainId: giwaSepolia.id }),
    // the result
    opened,
    earned: earned && opened && earned.hash === opened.hash ? earned : null,
    dismissOpened,
    unconfirmed,
    checkSent,
    checking,
    checkNote,
    canLetGo,
    letGo,
  };
}

export type EarnTicket = ReturnType<typeof useTicket>;
