"use client";

import { useState } from "react";
import { encodeAbiParameters } from "viem";
import { useAccount } from "wagmi";

import { coreAbi } from "@/lib/abi";
import { CORE_ADDRESS } from "@/lib/addresses";
import { getSettlementUpdate } from "@/lib/api";
import { localStamp, utcStamp, weekDay } from "@/lib/earnDates";
import { errorMessage } from "@/lib/errors";
import { SETTLE_AFTER_SEC } from "@/lib/expiry";
import { fmtBtc8, fmtPremium, fmtPrice8, fmtRelative, fmtTimeUtc, fmtUsdcExact } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { effectiveTarget, locked, paid, stageOf, targetPlace, wouldTrade } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";
import { requestWalletConnect } from "@/lib/walletLinks";

import { Detail, EarnDialog, Note } from "../earn/EarnDialog";
import { Badge, money, SideTag, Stack } from "./parts";

/** One open position: what it is, where its target lies, what is locked, and both ways it can end. */
export function PositionCard({
  row,
  now,
  spot,
  own,
  onSettled,
}: {
  row: Row;
  now: number;
  spot?: number;
  /** The connected wallet's own position, not one looked up. */
  own: boolean;
  onSettled: (id: bigint, hash: string) => void;
}) {
  const { id, pos } = row;
  const [open, setOpen] = useState(false);
  const { busy, error, settle } = useSettle(row, onSettled);
  const expiry = Number(pos.expiry);
  const stage = stageOf(pos, now, SETTLE_AFTER_SEC);
  const qty = `${fmtBtc8(pos.qty)} BTC`;
  const verb = pos.isPut ? "Buy" : "Sell";
  const you = own ? "you" : "the writer";
  const gets = own ? "you get" : "the writer gets";
  const trade = `${you} ${verb.toLowerCase()}${own ? "" : "s"} ${qty} for ${money({
    token: "USDC",
    amount: pos.isPut ? pos.collateral : paid(pos, true).amount,
  })}`;

  return (
    <article className="earn-sheet pf-card" data-testid="position-card" aria-label={`Position ${id}`}>
      <div className="pf-upper">
        <div>
          <div className="pf-meta">
            <SideTag isPut={pos.isPut} />
            <span>
              #{String(id)} · {weekDay(expiry)} · {fmtTimeUtc(expiry)}
            </span>
          </div>
          <h3>
            {verb} {qty}
          </h3>
        </div>
        <Target strike={pos.strike} spot={stage === "running" ? spot : undefined} />
        <Stack label="Collateral">{money(locked(pos))}</Stack>
        <Stack label="Premium received" good>
          +{fmtPremium(pos.premium)} USDC
        </Stack>
      </div>
      <div className="pf-foot">
        <div>
          {stage === "running" ? (
            <>
              <p>
                If BTC finishes {pos.isPut ? "below" : "above"} {fmtPrice8(pos.strike)}, {trade}. Otherwise, {gets}{" "}
                {money(locked(pos))} back.
              </p>
              <small>
                Ends {fmtRelative(expiry, now)}.
                {spot !== undefined &&
                  (wouldTrade(pos, spot)
                    ? ` At today's price ${you} would ${verb.toLowerCase()}.`
                    : ` At today's price the ${pos.isPut ? "USDC" : "BTC"} would come back.`)}
              </small>
            </>
          ) : (
            <>
              <p>
                {stage === "fixed"
                  ? `Expired at ${fmtTimeUtc(expiry)}. The final price is being published.`
                  : `Expired at ${fmtTimeUtc(expiry)}. Waiting for settlement at the final Pyth price.`}
              </p>
              <small>
                {stage === "fixed"
                  ? `It can be settled from ${fmtTimeUtc(expiry + SETTLE_AFTER_SEC)}, and settles by itself.`
                  : "It settles by itself. You can also settle it now; that only costs a little gas."}
              </small>
            </>
          )}
          {error && (
            <p className="earn-neg" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="pf-tools">
          {stage !== "running" && <Badge waiting>{stage === "fixed" ? "Awaiting price" : "Settling"}</Badge>}
          <button type="button" className="pf-link" aria-label={`Details of position ${id}`} onClick={() => setOpen(true)}>
            Details
          </button>
          {stage === "due" && (
            <button type="button" className="pf-button" disabled={busy} onClick={settle}>
              {busy ? "Settling…" : "Settle now"}
            </button>
          )}
        </div>
      </div>
      {open && (
        <EarnDialog title={`Position #${id}`} onClose={() => setOpen(false)}>
          <p>
            {verb} {qty} at {fmtPrice8(pos.strike)} · {pos.isPut ? "Cash-secured put" : "Covered call"}
          </p>
          <Detail label="Expiry, UTC">{utcStamp(expiry)}</Detail>
          <Detail label="Expiry, local">{localStamp(expiry)}</Detail>
          <Detail label="Collateral locked">{money(locked(pos))}</Detail>
          <Detail label="Premium received at opening">+{fmtUsdcExact(pos.premium)} USDC</Detail>
          <Detail label={`Effective ${pos.isPut ? "buy" : "sale"} price if traded`}>
            {fmtPrice8(effectiveTarget(pos) ?? pos.strike, 2)}
          </Detail>
          <p>
            The result uses the first verifiable Pyth BTC/USD price at or after expiry. Exactly at the target, the
            collateral comes back.
          </p>
          <Note>The premium was paid when the position opened. A position cannot be closed before its expiry.</Note>
          <button type="button" className="earn-primary" onClick={() => setOpen(false)}>
            Got it
          </button>
        </EarnDialog>
      )}
    </article>
  );
}

/** The target against today's price, which is the mark in the middle. */
function Target({ strike, spot }: { strike: bigint; spot?: number }) {
  const place = spot ? targetPlace(strike, spot) : null;
  const pct = place && Math.abs(place.pct);
  return (
    <div>
      <div className="pf-metertext">
        <b>{fmtPrice8(strike)}</b>
        <span>
          {place && pct !== null
            ? pct < 0.05
              ? "at today's price"
              : `${pct.toFixed(1)}% ${place.pct < 0 ? "below" : "above"} spot`
            : "Target price"}
        </span>
      </div>
      {place && (
        <div className="pf-track" aria-hidden="true">
          <span style={{ left: `${Math.min(50, place.at)}%`, width: `${Math.abs(place.at - 50)}%` }} />
          <i style={{ left: `${place.at}%` }} />
        </div>
      )}
    </div>
  );
}

/** Settles one position from the visitor's own wallet, at Pyth's price. */
function useSettle({ id, pos }: Row, onSettled: (id: bigint, hash: string) => void) {
  const { address } = useAccount();
  const tx = useTx();
  const [dataError, setDataError] = useState<string | null>(null);
  /** Fetching the Pyth update: the transaction has not started, but a second press would start another. */
  const [preparing, setPreparing] = useState(false);
  const settle = async () => {
    if (!address) return requestWalletConnect();
    setDataError(null);
    setPreparing(true);
    try {
      const updates = await getSettlementUpdate(Number(pos.expiry), id);
      const receipt = await tx.send("Settle", {
        abi: coreAbi,
        address: CORE_ADDRESS,
        functionName: "settle",
        args: [id, encodeAbiParameters([{ type: "bytes[]" }], [updates])],
      });
      if (receipt) onSettled(id, receipt.transactionHash);
    } catch (e) {
      setDataError(errorMessage(e));
    } finally {
      setPreparing(false);
    }
  };
  return {
    busy: preparing || tx.busy,
    error: dataError ?? (tx.state.status === "error" ? tx.state.error : null),
    settle,
  };
}
