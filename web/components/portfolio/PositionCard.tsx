"use client";

import { useState, type ReactNode } from "react";
import { encodeAbiParameters } from "viem";
import { useAccount } from "wagmi";

import { coreAbi } from "@/lib/abi";
import { CORE_ADDRESS } from "@/lib/addresses";
import { getSettlementUpdate } from "@/lib/api";
import { daysLeftShort, shortDay } from "@/lib/earnDates";
import { errorMessage } from "@/lib/errors";
import { DAY, SETTLE_AFTER_SEC } from "@/lib/expiry";
import { fmtBtc8, fmtPrice8, fmtRelative, fmtTimeUtc, fmtUsdcExact } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { locked, stageOf, targetPlace, tradeUsdc, wouldTrade } from "@/lib/positionView";
import type { Row } from "@/lib/usePositions";
import { requestWalletConnect } from "@/lib/walletLinks";

import { Icon } from "../earn/icons";
import { Fact, Kind, money } from "./parts";
import { PositionDetails } from "./PositionDetails";

/** One open position: what it is, where its target lies, what is locked, and both ways it can end. The rest is in Details. */
export function PositionCard({
  row,
  now,
  spot,
  own,
  onSettled,
}: {
  row: Row;
  now: number;
  /** Today's price; undefined when there is none fresh enough to speak for now. */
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
  const verb = pos.isPut ? "Buy" : "Sell";
  const today = stage === "running" && spot !== undefined ? wouldTrade(pos, spot) : null;
  const left = expiry - now;

  return (
    <article className="pf-card" data-testid="position-card" aria-label={`Position ${id}`}>
      <div className="pf-upper">
        <div className="pf-intent">
          <Kind isPut={pos.isPut} id={id} />
          <h2>
            {verb} {fmtBtc8(pos.qty)} BTC
          </h2>
        </div>
        <div className="pf-target">
          <strong>{fmtPrice8(pos.strike)}</strong>
          <span>{stage === "running" && spot ? away(pos.strike, spot) : "Target price"}</span>
        </div>
        <Fact label={`Expiry · ${fmtTimeUtc(expiry)}`} className="pf-when">
          {shortDay(expiry)}{" "}
          <small>· {stage === "running" && left >= DAY ? `in ${daysLeftShort(expiry, now)}` : fmtRelative(expiry, now)}</small>
        </Fact>
        <Fact label="Collateral">{money(locked(pos))}</Fact>
        <Fact label="Premium received" className="pf-end">
          +{fmtUsdcExact(pos.premium)} USDC
        </Fact>
      </div>
      <div className="pf-foot">
        {stage === "running" ? (
          <>
            <End when={pos.isPut ? "Below target" : "Above target"} today={today === true}>
              {verb} for {money(pos.isPut ? locked(pos) : { token: "USDC", amount: tradeUsdc(pos) })}
            </End>
            <End when={pos.isPut ? "At or above target" : "At or below target"} today={today === false}>
              {pos.isPut ? "USDC" : "BTC"} back
            </End>
          </>
        ) : (
          <div className="pf-wait">
            <p>
              <b>{stage === "fixed" ? "Awaiting price" : "Settling"}</b> ·{" "}
              {stage === "fixed"
                ? `It settles by itself from ${fmtTimeUtc(expiry + SETTLE_AFTER_SEC)}.`
                : own
                  ? "It settles by itself. Settling it now costs a little gas."
                  : "It settles by itself."}
            </p>
            {error && (
              <p className="earn-neg" role="alert">
                {error}
              </p>
            )}
          </div>
        )}
        <div className="pf-tools">
          {stage === "due" && own && (
            <button type="button" className="pf-button" disabled={busy} onClick={settle}>
              {busy ? "Settling…" : "Settle now"}
            </button>
          )}
          <button type="button" className="pf-link" aria-label={`Details of position ${id}`} onClick={() => setOpen(true)}>
            Details <Icon name="right" small />
          </button>
        </div>
      </div>
      {open && <PositionDetails row={row} spot={spot} own={own} onClose={() => setOpen(false)} />}
    </article>
  );
}

/** One way it can end; `today` marks the one BTC's price now would bring. */
const End = ({ when, today, children }: { when: string; today: boolean; children: ReactNode }) => (
  <span className={today ? "pf-branch pf-today" : "pf-branch"}>
    {when} → <b>{children}</b>
    {today && <i>If expired now</i>}
  </span>
);

/** "4.7% below spot". */
function away(strike: bigint, spot: number) {
  const { pct } = targetPlace(strike, spot);
  return Math.abs(pct) < 0.05 ? "At spot" : `${Math.abs(pct).toFixed(1)}% ${pct < 0 ? "below" : "above"} spot`;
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
