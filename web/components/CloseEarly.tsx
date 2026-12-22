"use client";

/**
 * Early close (WritOptions v3): the writer buys the whole position back from
 * its maker before expiry. One transaction pays the maker, ends the delivery
 * obligation and returns the collateral.
 *
 * The price shown is the price sent: the transaction carries the signed quote
 * on screen, never a newer one. A quote close to its end is refreshed instead
 * of sent, and the writer confirms the new price with a second click.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { erc20Abi } from "viem";
import { usePublicClient } from "wagmi";

import { coreAbi, type OnchainPosition } from "@/lib/abi";
import { CORE_ADDRESS, txUrl, USDC_ADDRESS } from "@/lib/addresses";
import { giwaSepolia } from "@/lib/chain";
import { fmtBtc8, fmtDateTime, fmtPrice8, fmtRelative, fmtUsdcExact } from "@/lib/format";
import { closeResult, closeSendableMs as sendableMs } from "@/lib/desk/closePrice";
import { txLine, useTx, useWallet } from "@/lib/hooks";

// A price is only offered for sending while at least CLOSE_SIGN_SEC of it is
// left. The countdown on screen is the time to click, and when it runs out the
// price is replaced, so a click always sends the price on screen.
/** After a new price appears, the button waits this long before it takes a click. */
const NEW_PRICE_PAUSE_MS = 1500;
/** Automatic refreshes are never closer together than this. */
const MIN_AUTO_GAP_MS = 3000;

type Pay = "usdc" | "btc";

interface CloseQuoteJson {
  quote: {
    positionId: string;
    writer: `0x${string}`;
    maker: `0x${string}`;
    payInBtc: boolean;
    costUsdc: string;
    costBtc: string;
    btcPrice: string;
    quoteDeadline: string;
    nonce: string;
  };
  signature: `0x${string}`;
  view: {
    premiumUsdc: string;
    costUsdc: string;
    costBtc: string;
    btcPrice: string;
    /** What the writer really pays: the price, or the value of the satoshis taken. */
    paidUsdc: string;
    netUsdc: string;
    collateralReleased: string;
    collateralReturned: string;
    quoteDeadline: number;
    /** The server's clock when it signed, so the countdown ignores the browser's. */
    serverNow: number;
  };
}

/** A quote as it arrived: when it stops being sendable, by this browser's clock. */
interface Held {
  data: CloseQuoteJson;
  /** Browser ms after which there is not enough time left to confirm it. */
  sendUntilMs: number;
}

type Fetched =
  | { ok: true; data: CloseQuoteJson }
  | { ok: false; error: string; code: string; window?: { opensAt: number; endsAt: number } };

async function fetchCloseQuote(id: bigint, writer: string, pay: Pay): Promise<Fetched> {
  try {
    const res = await fetch(`/api/close-quote?id=${id}&writer=${writer}&pay=${pay}`, { cache: "no-store" });
    const body = await res.json();
    if (res.ok) return { ok: true, data: body as CloseQuoteJson };
    return { ok: false, error: body.error ?? "The maker cannot quote a close right now.", code: body.code ?? "unavailable", window: body.window };
  } catch {
    return { ok: false, error: "The maker cannot be reached right now. Try again in a moment.", code: "unavailable" };
  }
}

/** The close window and the pause, as the contract has them. */
export function useCloseWindow(id: bigint, enabled: boolean) {
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const [w, setW] = useState<{ enabled: boolean; opensAt: number; endsAt: number; paused: boolean } | null>(null);
  const load = useCallback(async () => {
    if (!client || !enabled) return;
    try {
      const [win, paused] = await client.multicall({
        allowFailure: false,
        contracts: [
          { abi: coreAbi, address: CORE_ADDRESS, functionName: "closeWindow", args: [id] },
          { abi: coreAbi, address: CORE_ADDRESS, functionName: "paused" },
        ],
      });
      const [on, opensAt, endsAt] = win as readonly [boolean, bigint, bigint];
      setW({ enabled: on, opensAt: Number(opensAt), endsAt: Number(endsAt), paused: paused as boolean });
    } catch {
      // Keep the last read; the next one retries.
    }
  }, [client, id, enabled]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);
  return w;
}

/** The row's early-close line: when it opens, the button while it is open, or why not. */
export function CloseEarly({
  id,
  pos,
  now,
  canAct,
  onClosed,
}: {
  id: bigint;
  pos: OnchainPosition;
  now: number;
  canAct: boolean;
  onClosed: () => void;
}) {
  const w = useCloseWindow(id, true);
  const [open, setOpen] = useState(false);
  /** A transaction in flight keeps the panel up even if the window ends meanwhile. */
  const [pending, setPending] = useState(false);
  if (!w) return null;

  let line: React.ReactNode = null;
  if (w.paused) line = <>Early close is paused. The position still settles at expiry.</>;
  else if (!w.enabled) line = <>The maker is not offering early closes right now.</>;
  else if (now < w.opensAt)
    line = (
      <>
        Early close opens {fmtDateTime(w.opensAt)} ({fmtRelative(w.opensAt, now)}) and stays open until{" "}
        {fmtDateTime(w.endsAt)}.
      </>
    );
  else if (now >= w.endsAt) line = <>Early close ended {fmtDateTime(w.endsAt)}. The position settles at expiry.</>;
  else line = <>Early close is open until {fmtDateTime(w.endsAt)} ({fmtRelative(w.endsAt, now)}).</>;

  const available = !w.paused && w.enabled && now >= w.opensAt && now < w.endsAt;
  return (
    <div className="mt-2 space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-ink-500">
        <span>{line}</span>
        {available && canAct && !open && (
          <button className="btn-quiet btn-sm" onClick={() => setOpen(true)}>
            Close early
          </button>
        )}
      </div>
      {open && canAct && (available || pending) && (
        <ClosePanel
          id={id}
          pos={pos}
          endsAt={w.endsAt}
          onBusyChange={setPending}
          onCancel={() => setOpen(false)}
          onClosed={() => {
            setPending(false);
            setOpen(false);
            onClosed();
          }}
        />
      )}
    </div>
  );
}

function ClosePanel({
  id,
  pos,
  endsAt,
  onBusyChange,
  onCancel,
  onClosed,
}: {
  id: bigint;
  pos: OnchainPosition;
  endsAt: number;
  onBusyChange: (busy: boolean) => void;
  onCancel: () => void;
  onClosed: () => void;
}) {
  const wallet = useWallet();
  const tx = useTx();
  const approveTx = useTx();
  const [pay, setPay] = useState<Pay>(pos.isPut ? "usdc" : "btc");
  const [held, setHeld] = useState<Held | null>(null);
  const quote = held?.data ?? null;
  const [refusal, setRefusal] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const inflight = useRef(0);
  /** The last price shown, to say so when a refresh changes it. */
  const lastCost = useRef<string | null>(null);
  /** When the price on screen last changed: the button waits a moment after. */
  const [changedAt, setChangedAt] = useState(0);
  /** When the last automatic refresh started. */
  const lastAuto = useRef(0);

  const load = useCallback(async () => {
    if (!wallet.address) return;
    const ticket = ++inflight.current;
    setLoading(true);
    const r = await fetchCloseQuote(id, wallet.address, pay);
    if (ticket !== inflight.current) return; // a newer request (another payment choice) won
    setLoading(false);
    if (r.ok) {
      const v = r.data.view;
      const life = sendableMs(v.quoteDeadline, v.serverNow);
      if (life <= 0) {
        // Too close to the end of the window to confirm in time.
        setHeld(null);
        setRefusal("Too little time is left in the close window to confirm a price. The position settles at expiry.");
        return;
      }
      const cost = `${v.costUsdc}/${v.costBtc}`;
      if (lastCost.current !== null && lastCost.current !== cost) {
        setNote("The price moved. Check the new one before you confirm.");
        setChangedAt(Date.now());
      }
      lastCost.current = cost;
      setHeld({ data: r.data, sendUntilMs: Date.now() + life });
      setRefusal(null);
    } else {
      setHeld(null);
      setRefusal(r.error);
    }
  }, [id, pay, wallet.address]);

  useEffect(() => {
    setHeld(null);
    setNote(null);
    lastCost.current = null;
    load();
  }, [load]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  // Seconds left to click: past this the wallet would not have time to land it.
  const left = held ? Math.max(0, Math.floor((held.sendUntilMs - nowMs) / 1000)) : 0;
  const busy = tx.busy || approveTx.busy;
  const settling = nowMs - changedAt < NEW_PRICE_PAUSE_MS;

  useEffect(() => onBusyChange(busy), [busy, onBusyChange]);

  // A price whose time to click has run out is replaced, never sent. One
  // refresh per price, and never two within a few seconds.
  useEffect(() => {
    if (!held || left > 0 || busy || loading) return;
    if (Date.now() - lastAuto.current < MIN_AUTO_GAP_MS) return;
    lastAuto.current = Date.now();
    load();
  }, [held, left, busy, loading, load]);

  const costUsdc = quote ? BigInt(quote.view.costUsdc) : 0n;
  const costBtc = quote ? BigInt(quote.view.costBtc) : 0n;
  const net = quote ? BigInt(quote.view.netUsdc) : 0n;
  const needsUsdc = !pos.isPut && pay === "usdc";
  const shortUsdc = needsUsdc && quote && wallet.usdc !== undefined && wallet.usdc < costUsdc;
  const needsApproval =
    needsUsdc && quote && wallet.usdcAllowance !== undefined && wallet.usdcAllowance < costUsdc && !shortUsdc;
  /** An approval was given for an earlier, lower price. */
  const approvalShort = needsApproval && (wallet.usdcAllowance ?? 0n) > 0n;

  const approve = async () => {
    if (!quote) return;
    // Exactly this close's price; nothing left over for later.
    const ok = await approveTx.send("Approve USDC", {
      abi: erc20Abi,
      address: USDC_ADDRESS,
      functionName: "approve",
      args: [CORE_ADDRESS, costUsdc],
    });
    if (ok) wallet.refetch();
  };

  const confirm = async () => {
    if (!held || !quote) return;
    if (Date.now() >= held.sendUntilMs) {
      // Not enough of this price is left for the wallet: show a new one instead.
      await load();
      setNote("That price was about to expire, so it was not sent. Check the new price and confirm again.");
      return;
    }
    const q = quote.quote;
    const ok = await tx.send("Close early", {
      abi: coreAbi,
      address: CORE_ADDRESS,
      functionName: "closeEarly",
      args: [
        {
          positionId: BigInt(q.positionId),
          writer: q.writer,
          maker: q.maker,
          payInBtc: q.payInBtc,
          costUsdc: BigInt(q.costUsdc),
          costBtc: BigInt(q.costBtc),
          btcPrice: BigInt(q.btcPrice),
          quoteDeadline: BigInt(q.quoteDeadline),
          nonce: BigInt(q.nonce),
        },
        quote.signature,
      ],
    });
    if (ok) onClosed();
    else load();
  };

  const collateral = pos.isPut ? `${fmtUsdcExact(pos.collateral)} USDC` : `${fmtBtc8(pos.collateral)} BTC`;
  let returned: React.ReactNode = "—";
  if (quote) {
    returned = pos.isPut
      ? `${fmtUsdcExact(BigInt(quote.view.collateralReturned))} USDC`
      : `${fmtBtc8(BigInt(quote.view.collateralReturned))} BTC`;
  }

  return (
    <div className="rounded-xl border border-paper-line bg-paper-sunk px-4 py-4 text-[13.5px]" role="region" aria-label="Close early">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="font-medium text-ink">Close this position now</div>
        <div className="text-[12.5px] text-ink-400">Whole position only · open until {fmtDateTime(endsAt)}</div>
      </div>

      {!pos.isPut && (
        <fieldset className="mt-3 flex flex-wrap gap-x-5 gap-y-2" disabled={busy}>
          <legend className="sr-only">How to pay</legend>
          {(
            [
              ["btc", "Pay from my BTC collateral"],
              ["usdc", "Pay with USDC from my wallet"],
            ] as const
          ).map(([v, label]) => (
            <label key={v} className="flex cursor-pointer items-center gap-2">
              <input type="radio" name={`pay-${id}`} checked={pay === v} onChange={() => setPay(v)} />
              {label}
            </label>
          ))}
        </fieldset>
      )}

      {refusal ? (
        <div className="mt-3 space-y-2">
          <p className="text-bad" role="status">
            {refusal}
          </p>
          <button className="btn-quiet btn-sm" onClick={load} disabled={loading}>
            {loading ? "Asking the maker…" : "Try again"}
          </button>
        </div>
      ) : !quote ? (
        <p className="mt-3 text-ink-400" role="status">
          Asking the maker for a price…
        </p>
      ) : (
        <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1.5">
          <dt className="text-ink-500">Premium you received</dt>
          <dd className="num text-right text-ink">+{fmtUsdcExact(BigInt(quote.view.premiumUsdc))} USDC</dd>

          <dt className="text-ink-500">Cost to close now</dt>
          <dd className="num text-right text-ink">
            {quote.quote.payInBtc ? (
              <>
                {fmtBtc8(costBtc)} BTC
                <div className="text-[12px] text-ink-400">
                  ≈ {fmtUsdcExact(BigInt(quote.view.paidUsdc))} USDC at {fmtPrice8(BigInt(quote.view.btcPrice), 2)}
                </div>
              </>
            ) : (
              <>{fmtUsdcExact(costUsdc)} USDC</>
            )}
          </dd>

          <dt className="text-ink-500">Net (premium less cost)</dt>
          <dd className={`num text-right ${net < 0n ? "text-bad" : "text-good"}`}>
            {net < 0n ? "" : "+"}
            {fmtUsdcExact(net)} USDC
          </dd>

          <dt className="text-ink-500">Collateral released</dt>
          <dd className="num text-right text-ink">{collateral}</dd>

          <dt className="text-ink-500">Back to your wallet</dt>
          <dd className="num text-right text-ink">
            {returned}
            {needsUsdc && <div className="text-[12px] text-ink-400">and {fmtUsdcExact(costUsdc)} USDC paid from your wallet</div>}
          </dd>

          <dt className="text-ink-500">Confirm within</dt>
          <dd className="num text-right text-ink-700" aria-live="polite">
            {loading || left <= 0 ? "new price…" : `${left}s`}
          </dd>
        </dl>
      )}

      {note && quote && <p className="mt-3 text-[13px] text-ink-700">{note}</p>}
      {approvalShort && (
        <p className="mt-3 text-[13px] text-ink-700">
          Your approval was for an earlier, lower price. Approve the new price to close.
        </p>
      )}
      {shortUsdc && (
        <p className="mt-3 text-[13px] text-bad">
          Your wallet holds {fmtUsdcExact(wallet.usdc ?? 0n)} USDC; this close needs {fmtUsdcExact(costUsdc)}. Pay from your
          BTC collateral instead.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {needsApproval ? (
          <button className="btn-primary btn-sm" disabled={busy || loading || settling || left <= 0} onClick={approve}>
            {approveTx.busy ? txLine(approveTx.state) : `Approve ${fmtUsdcExact(costUsdc)} USDC`}
          </button>
        ) : (
          <button
            className="btn-primary btn-sm"
            disabled={!quote || busy || loading || settling || left <= 0 || !!shortUsdc}
            onClick={confirm}
          >
            {tx.busy
              ? txLine(tx.state)
              : quote
                ? quote.quote.payInBtc
                  ? `Close for ${fmtBtc8(costBtc)} BTC`
                  : `Close for ${fmtUsdcExact(costUsdc)} USDC`
                : "Close early"}
          </button>
        )}
        <button className="btn-quiet btn-sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      <p className="mt-3 text-[12.5px] text-ink-400">
        {needsUsdc ? "After a USDC approval for exactly this price, one" : "One"} transaction: the maker is paid, the
        obligation to deliver ends and the collateral comes back. A closed position does not settle at expiry.
      </p>
      {(tx.state.status === "error" || approveTx.state.status === "error") && (
        <p className="mt-2 text-[12.5px] text-bad">{tx.state.error ?? approveTx.state.error}</p>
      )}
      {tx.state.hash && tx.state.status === "done" && (
        <a className="link text-[12.5px]" href={txUrl(tx.state.hash)} target="_blank" rel="noreferrer">
          Closed ↗
        </a>
      )}
    </div>
  );
}

/** A closed position's record: when, and what was paid, at the rate it was quoted at. */
export function ClosedLine({ id, pos }: { id: bigint; pos: OnchainPosition }) {
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const [rec, setRec] = useState<readonly [bigint, boolean, bigint, bigint, bigint] | null>(null);
  useEffect(() => {
    client
      ?.readContract({ abi: coreAbi, address: CORE_ADDRESS, functionName: "closes", args: [id] })
      .then((r) => setRec(r as unknown as readonly [bigint, boolean, bigint, bigint, bigint]))
      .catch(() => setRec(null));
  }, [client, id]);
  if (!rec) return <>Closed early.</>;
  const [closedAt, inBtc, costUsdc, costBtc, btcPrice] = rec;
  const { paidUsdc: paid, netUsdc: net } = closeResult(pos.premium, { payInBtc: inBtc, costUsdc, costBtc, btcPrice });
  return (
    <>
      Closed early {fmtDateTime(closedAt)}.{" "}
      {inBtc ? (
        <>
          Paid {fmtBtc8(costBtc)} BTC from the collateral (≈ {fmtUsdcExact(paid)} USDC at {fmtPrice8(btcPrice, 2)}).
        </>
      ) : (
        <>Paid {fmtUsdcExact(costUsdc)} USDC.</>
      )}{" "}
      Net {net < 0n ? "" : "+"}
      {fmtUsdcExact(net)} USDC.
    </>
  );
}
