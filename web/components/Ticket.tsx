"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { decodeEventLog, erc20Abi } from "viem";
import { useConnect, useSwitchChain } from "wagmi";

import { coreAbi, faucetAbi } from "@/lib/abi";
import { BTC_ADDRESS, CORE_ADDRESS, GAS_FAUCET_URL, USDC_ADDRESS, txUrl } from "@/lib/addresses";
import { ApiError, getQuote, type Market, type SignedQuote } from "@/lib/api";
import { giwaSepolia } from "@/lib/chain";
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
import { needsFreshQuote } from "@/lib/quoteTiming";

import type { Side } from "./RateBoard";

const SIZES = ["0.001", "0.005", "0.01", "0.05"];
const LOT = 0.0001;
/** A re-quote this much worse than what was on screen needs a second look. */
const DRIFT = 0.005;

const floorLot = (v: number) => Math.floor(v / LOT + 1e-9) * LOT;
const ceilLot = (v: number) => Math.ceil(v / LOT - 1e-9) * LOT;
const toSats = (btc: number) => BigInt(Math.round(btc * 1e8));
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function Ticket({
  market,
  side,
  expiry,
  strike,
  now,
  initialSize = "0.01",
  maxSize = Infinity,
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
}) {
  const isPut = side === "put";
  const token = isPut ? "USDC" : "BTC";
  const wallet = useWallet();
  const tx = useTx();
  const { connect, connectors, isPending: connecting } = useConnect();
  const { switchChain } = useSwitchChain();

  // ---------------------------------------------------------------- size
  const [size, setSize] = useState(initialSize);
  const qty = Number(size);
  const qtyValid = Number.isFinite(qty) && qty > 0 && Math.abs(qty / LOT - Math.round(qty / LOT)) < 1e-6;

  const limits = market.limits;
  const minQty = limits ? Math.max(LOT, ceilLot(limits.minNotionalUsdc / strike)) : LOT;
  const makerMax = market.maker
    ? isPut
      ? market.maker.putCapacityBtc
      : // The maker reserves the strike in cash and also pays the premium from it.
        market.maker.callCapacityUsdc / (strike * 1.05)
    : Infinity;
  const walletMax = isPut
    ? wallet.usdc !== undefined
      ? Number(wallet.usdc) / 1e6 / strike
      : Infinity
    : wallet.btc !== undefined
      ? Number(wallet.btc) / 1e8
      : Infinity;
  const notionalMax = limits ? limits.maxNotionalUsdc / strike : Infinity;
  const maxQty = floorLot(Math.min(makerMax, walletMax, notionalMax, maxSize));

  const makerRoom = floorLot(Math.min(makerMax, notionalMax));
  const sizeProblem = makerRoom < minQty
    ? `The maker has no room for ${isPut ? "puts" : "calls"} at this price right now. Try the other side or check back soon.`
    : !qtyValid
    ? size.trim() === ""
      ? "Enter a size."
      : "Sizes go in steps of 0.0001 BTC."
    : qty < minQty - 1e-12
      ? `The smallest size at this strike is ${fmtBtc(minQty)} BTC.`
      : qty > maxSize + 1e-12
        ? `This ticket takes up to ${fmtBtc(maxSize)} BTC.`
        : qty > makerRoom + 1e-12
          ? `The maker can take up to ${fmtBtc(makerRoom)} BTC here right now.`
          : null;

  // ---------------------------------------------------------------- amounts
  const qtySats = qtyValid ? toSats(qty) : 0n;
  const strike8 = BigInt(strike) * 100_000_000n;
  /** USDC (1e6) for a put, BTC (1e8) for a covered call. Mirrors the contract. */
  const collateral = isPut ? ceilDiv(strike8 * qtySats, 10n ** 10n) : qtySats;
  const notionalUsdc = ceilDiv(strike8 * qtySats, 10n ** 10n);

  const ei = market.expiries.indexOf(expiry);
  const si = market[side].strikes.indexOf(strike);
  const cell = ei >= 0 && si >= 0 ? market[side].cells[ei][si] : null;

  // ---------------------------------------------------------------- quote
  const [quote, setQuote] = useState<SignedQuote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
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
  const [stage, setStage] = useState<"edit" | "review" | "done">("edit");
  const [drift, setDrift] = useState<{ from: bigint; to: bigint } | null>(null);
  const [opened, setOpened] = useState<{ id: bigint | null; hash: `0x${string}`; premium: bigint } | null>(null);
  /**
   * Writ Points once Early access has counted the opening: this position's own
   * (null when its id did not decode), and all the call added, which takes in
   * earlier positions counted at the same time.
   */
  const [earned, setEarned] = useState<{ own: number | null; total: number; capped: boolean } | null>(null);
  const requestId = useRef(0);
  /** When the current quote arrived (unix seconds): its life is its deadline minus this. */
  const quotedAt = useRef(0);

  const canQuote = !!wallet.address && !wallet.wrongChain && qtyValid && !sizeProblem;
  const key = `${wallet.address}|${side}|${strike}|${expiry}|${size}`;

  const fetchQuote = useCallback(async () => {
    if (!wallet.address || !canQuote) return null;
    const id = ++requestId.current;
    setQuoting(true);
    try {
      const q = await getQuote({ writer: wallet.address, isPut, strike, qty, expiry });
      if (id !== requestId.current) return null;
      quotedAt.current = Math.floor(Date.now() / 1000);
      setQuote(q);
      setQuoteError(null);
      setLimitedWallet(null);
      return q;
    } catch (e) {
      if (id !== requestId.current) return null;
      setQuote(null);
      setQuoteError((e as Error).message);
      setSignInNeeded(e instanceof ApiError && (e.code === "signin" || e.code === "wrong_wallet"));
      setLimitedWallet(e instanceof ApiError && e.code === "wallet_limit" ? wallet.address : null);
      return null;
    } finally {
      if (id === requestId.current) setQuoting(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, canQuote]);

  // A new question gets a new quote, a moment after the last keystroke.
  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    setDrift(null);
    if (stage !== "done") setStage("edit");
    if (!canQuote) return;
    const t = setTimeout(fetchQuote, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, canQuote]);

  // Keep the quote fresh while the writer is still choosing. During review it
  // is frozen, so the panel they are reading does not change under them.
  const deadline = quote ? Number(quote.quote.quoteDeadline) : 0;
  const left = deadline - now;
  useEffect(() => {
    if (!quote || stage !== "edit" || tx.busy || quoting) return;
    if (left <= 4) fetchQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now]);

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
    const until = q ? Number(q.quote.quoteDeadline) : 0;
    if (!q || needsFreshQuote(until - Math.floor(Date.now() / 1000), until - quotedAt.current)) {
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
    });
    if (!receipt) return;
    let id: bigint | null = null;
    for (const log of receipt.logs) {
      try {
        const ev = decodeEventLog({ abi: coreAbi, data: log.data, topics: log.topics });
        if (ev.eventName === "OptionWritten") id = ev.args.id;
      } catch {
        // not ours
      }
    }
    setOpened({ id, hash: receipt.transactionHash, premium: BigInt(w.premium) });
    setStage("done");
    wallet.refetch();
    // Writ Points for it, counted from this opening's OptionWritten log. A wallet
    // not signed in to Early access, or points not open, answers with an error:
    // the screen then just says nothing about points.
    setEarned(null);
    syncTrades(receipt.transactionHash)
      .then((r) =>
        setEarned({
          own: id === null ? null : (r.added.positions.find((p) => p.position === String(id))?.points ?? 0),
          total: r.added.points,
          // Counted past the day's limit of extra positions: no WP for it.
          capped: (r.added.capped ?? 0) > 0,
        }),
      )
      .catch(() => setEarned(null));
  };

  // ---------------------------------------------------------------- CTA
  const namedConnectors = connectors.filter((c) => c.id !== "injected");
  const cta = ((): { label: string; onClick?: () => void; href?: string; to?: string; disabled?: boolean } => {
    if (limits?.paused) return { label: "New positions are paused", disabled: true };
    if (!wallet.isConnected) {
      return {
        label: connecting ? "Connecting…" : "Connect a wallet",
        onClick: () => {
          const c = namedConnectors[0] ?? connectors[0];
          if (c) connect({ connector: c, chainId: giwaSepolia.id });
        },
      };
    }
    if (wallet.wrongChain) return { label: "Switch to GIWA Sepolia", onClick: () => switchChain({ chainId: giwaSepolia.id }) };
    // The beta allows no more open positions for this wallet: nothing here can be
    // signed, so there is nothing to claim or approve either.
    if (atLimit) return { label: "View open position", to: "/positions" };
    if (sizeProblem) return { label: "Adjust the size", disabled: true };
    if (noGas) return { label: "Get test ETH for gas ↗", href: GAS_FAUCET_URL };
    if (holding) return { label: holding, disabled: true };
    if (short) return { label: `Claim test ${token}`, onClick: claim };
    // Approve only once the desk has quoted this trade: a quote it refused (the
    // wallet's limit, a closed beta, a size cap) is a trade an allowance cannot help.
    if (needsApproval && !quote) return { label: quoting || !quoteError ? "Asking makers…" : "No quote", disabled: true };
    if (needsApproval) return { label: `Approve ${isPut ? fmtUsdcAmount(collateral) : fmtBtc(qty)} ${token}`, onClick: approve };
    if (quoting && !quote) return { label: "Asking makers…", disabled: true };
    if (!quote) return { label: quoteError ? "No quote" : "Waiting for a quote", disabled: true };
    if (stage === "edit") return { label: "Review", onClick: () => setStage("review") };
    return {
      label: `Sign and receive ${fmtPremium(BigInt(quote.quote.premium))} USDC`,
      onClick: sign,
    };
  })();

  // ---------------------------------------------------------------- render
  const premium = quote ? BigInt(quote.quote.premium) : cell && qtyValid ? BigInt(Math.floor(cell.premiumPerBtc * qty * 1e6)) : null;
  const firm = !!quote;
  const apr = quote ? quote.meta.aprPct : cell?.aprPct;
  const prob = quote ? quote.meta.probAssigned : cell?.probAssigned;
  const premiumPerBtc = premium !== null && qtyValid ? Number(premium) / 1e6 / qty : null;
  const effective = premiumPerBtc === null ? null : isPut ? strike - premiumPerBtc : strike + premiumPerBtc;

  if (stage === "done" && opened) {
    return (
      <div className="sheet p-6">
        <div className="label">Position opened{opened.id !== null ? ` · #${opened.id}` : ""}</div>
        <p className="display mt-3 text-[28px] leading-tight">
          {fmtPremium(opened.premium)} USDC is in your wallet.
        </p>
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
            Counted, with no WP: today&apos;s {EXTRA_POSITIONS_PER_DAY} extra positions have earned theirs. The limit
            goes by the day a position is checked (UTC), not the day it was opened; positions checked from 00:00 UTC earn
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
        <div className="mt-6 flex flex-wrap gap-2">
          <Link href="/positions" className="btn-ink btn-sm">
            View in portfolio
          </Link>
          <a href={txUrl(opened.hash)} target="_blank" rel="noreferrer" className="btn-quiet btn-sm">
            Transaction ↗
          </a>
          <button
            className="btn-quiet btn-sm"
            onClick={() => {
              setOpened(null);
              setEarned(null);
              setStage("edit");
              tx.reset();
              fetchQuote();
            }}
          >
            Write another
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="sheet">
      {/* ------------------------------------------------ the question */}
      <div className="border-b border-paper-line px-5 pb-4 pt-5">
        <div className="label">{isPut ? "Cash-secured put" : "Covered call"}</div>
        <h2 className="display mt-2 text-[22px] leading-snug">
          {isPut ? "Buy" : "Sell"} BTC at {fmtUsd0(strike)} on {fmtDay(expiry)}
        </h2>
        <p className="mt-1 text-[13px] text-ink-500">
          Fixing at {fmtTimeUtc(expiry)} · {fmtTimeKst(expiry)}
        </p>
      </div>

      {/* ------------------------------------------------ size */}
      <div className="border-b border-paper-line px-5 py-4">
        <div className="flex items-baseline justify-between">
          <label htmlFor="size" className="label">
            Size
          </label>
          {wallet.isConnected && balance !== undefined && (
            <span className="text-[12.5px] text-ink-400">
              You have {isPut ? `${fmtUsdcAmount(balance)} USDC` : `${fmtBtc(Number(balance) / 1e8)} BTC`}
            </span>
          )}
        </div>
        <div className="relative mt-2">
          <input
            id="size"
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
        <div className="mt-2 flex flex-wrap gap-1.5">
          {SIZES.filter((s) => Number(s) <= maxSize + 1e-12).map((s) => (
            <button
              key={s}
              className="chip"
              data-active={size === s}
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
        </div>
        <p className={`mt-2 text-[13px] ${sizeProblem && size !== "" ? "text-bad" : "text-ink-500"}`}>
          {sizeProblem && size !== ""
            ? sizeProblem
            : qtyValid
              ? isPut
                ? `Locks ${fmtUsdcAmount(collateral)} USDC until the fixing.`
                : `Locks ${fmtBtc(qty)} BTC until the fixing.`
              : " "}
        </p>
      </div>

      {/* ------------------------------------------------ what you get now */}
      <div className="border-b border-paper-line px-5 py-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="label">Paid to you when you sign</span>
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
        <div className="mt-2 flex items-baseline gap-2">
          <span className={`display text-[40px] leading-none ${firm ? "" : "text-ink-400"}`}>
            {premium === null ? "—" : fmtPremium(premium)}
          </span>
          <span className="font-mono text-[14px] text-ink-500">USDC</span>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-[13.5px]">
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
        </dl>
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
      <div className="border-b border-paper-line px-5 py-5">
        <div className="label">
          At the fixing, {fmtTimeUtc(expiry)} on {fmtDay(expiry)}
        </div>
        <ul className="mt-3 space-y-3 text-[14px]">
          <Outcome
            when={isPut ? `BTC at or above ${fmtUsd0(strike)}` : `BTC at or below ${fmtUsd0(strike)}`}
            then={
              isPut
                ? `Your ${qtyValid ? fmtUsdcAmount(collateral) : "—"} USDC comes back.`
                : `Your ${qtyValid ? fmtBtc(qty) : "—"} BTC comes back.`
            }
          />
          <Outcome
            when={isPut ? `BTC below ${fmtUsd0(strike)}` : `BTC above ${fmtUsd0(strike)}`}
            then={
              isPut
                ? `You buy ${qtyValid ? fmtBtc(qty) : "—"} BTC at ${fmtUsd0(strike)}. Your USDC pays for it and the BTC arrives in your wallet.`
                : `You sell ${qtyValid ? fmtBtc(qty) : "—"} BTC at ${fmtUsd0(strike)} and receive ${qtyValid ? fmtUsdcAmount(notionalUsdc) : "—"} USDC.`
            }
          />
        </ul>
        <p className="mt-3 text-[13px] text-ink-500">Either way, the premium is yours to keep.</p>
      </div>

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
      <div className="px-5 py-5">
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
