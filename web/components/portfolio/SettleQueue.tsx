"use client";

import { useEffect, useMemo, useState } from "react";
import { encodeAbiParameters } from "viem";
import { useAccount, usePublicClient } from "wagmi";

import { coreAbi } from "@/lib/abi";
import { CORE_ADDRESS } from "@/lib/addresses";
import { getSettlementDue, getSettlementUpdate } from "@/lib/api";
import { giwaSepolia } from "@/lib/chain";
import { weekDay } from "@/lib/earnDates";
import { errorMessage } from "@/lib/errors";
import { fmtRelative, fmtTimeUtc } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { queueView, SETTLE_BATCH, settleNext, type Due, type QueueRow } from "@/lib/settleQueue";
import { readPositions } from "@/lib/usePositions";
import { requestWalletConnect } from "@/lib/walletLinks";

/** The expiries still waiting, from the server's scan, every 30 seconds. A failed read keeps the last answer. */
function useDue() {
  const [due, setDue] = useState<Due | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let reading = false;
    const load = async () => {
      if (reading) return;
      reading = true;
      try {
        const d = await getSettlementDue();
        if (!live) return;
        setDue(d);
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      } finally {
        reading = false;
      }
    };
    load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return { due, failed };
}

/**
 * Every expired position, anyone's, still waiting to settle. The keeper runs
 * daily shortly after 08:00 UTC, and every two minutes during a beta session
 * (docs/BETA-RUNBOOK.md); this is the manual lever for everything in between.
 * Settlement is permissionless and pays out only at Pyth's price, so pressing
 * it for someone else cannot hurt them. A whole expiry can be thousands of
 * positions and does not fit in a block, so each press settles one batch.
 */
export function SettleQueue({ now }: { now: number }) {
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const { address } = useAccount();
  const { due, failed } = useDue();
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const tx = useTx();
  const [busyExpiry, setBusyExpiry] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const view = useMemo(() => queueView(due, failed, gone), [due, failed, gone]);

  const settleBatch = async (row: QueueRow) => {
    if (!address) return requestWalletConnect();
    if (!client) return;
    setBusyExpiry(row.expiry);
    setDataError(null);
    setNote(null);
    tx.reset();
    try {
      // Any one position of the expiry vouches for it, which a test expiry needs.
      const updates = await getSettlementUpdate(row.expiry, row.ids[0]);
      const oracleData = encodeAbiParameters([{ type: "bytes[]" }], [updates]);
      const result = await settleNext({
        ids: row.ids,
        expiry: row.expiry,
        read: (ids) => readPositions(client, ids),
        send: async (batch) => {
          const r = await tx.attempt("Settle expiry", {
            abi: coreAbi,
            address: CORE_ADDRESS,
            functionName: "settleMany",
            args: [batch, oracleData],
          });
          return { ok: r.receipt !== null, sent: r.sent, reason: r.reason };
        },
        onGone: (ids) => {
          if (ids.length) setGone((g) => new Set([...g, ...ids.map(String)]));
        },
      });
      if (result === "none") {
        // The check before the wallet opened may have left its own message about the same thing.
        tx.reset();
        setNote("These have settled already. The list refreshes by itself.");
      } else if (result === "beaten") {
        tx.reset();
        setNote("The keeper, or someone else, settled some of these first, so your transaction changed nothing. The list is up to date again.");
      }
    } catch (e) {
      setDataError(errorMessage(e));
    } finally {
      setBusyExpiry(null);
    }
  };

  const error = dataError ?? (tx.state.status === "error" ? tx.state.error : null);
  return (
    <section className="earn-sheet pf-queue" aria-label="Positions waiting to settle">
      <div>
        <h2>Everyone&apos;s settlements</h2>
        <p>
          Every expiry settles on Pyth&apos;s price, a Friday one shortly after 08:00 UTC. It happens by itself. From a
          minute after the expiry anyone can also settle, for a little gas, and the result is the same.
        </p>
      </div>
      <div className="pf-queue-list">
        {view.kind !== "list" ? (
          <p>
            {view.kind === "reading"
              ? "Checking for expired positions…"
              : view.kind === "unknown"
                ? "We could not read which positions are waiting just now. Trying again every 30 seconds."
                : "Nothing is waiting to settle right now."}
          </p>
        ) : (
          <>
            <ul>
              {view.rows.map((r) => {
                const next = Math.min(SETTLE_BATCH, r.ids.length);
                return (
                  <li key={r.expiry}>
                    <span>
                      <b>
                        {weekDay(r.expiry)} · {fmtTimeUtc(r.expiry)}
                      </b>
                      <small>
                        {r.waiting.toLocaleString("en-US")} position{r.waiting === 1 ? "" : "s"} waiting · expired{" "}
                        {fmtRelative(r.expiry, now)}
                      </small>
                    </span>
                    <button
                      type="button"
                      className="pf-button"
                      disabled={busyExpiry !== null || tx.busy || next === 0}
                      onClick={() => settleBatch(r)}
                    >
                      {busyExpiry === r.expiry
                        ? tx.state.status === "wallet"
                          ? "Confirm in wallet…"
                          : tx.state.status === "pending"
                            ? "Settling…"
                            : "Preparing…"
                        : next === 0
                          ? "Refreshing…"
                          : `Settle next ${next}`}
                    </button>
                  </li>
                );
              })}
            </ul>
            {view.stale && <p>The last refresh failed, so this is the previous read. Trying again every 30 seconds.</p>}
          </>
        )}
        {note && <p role="status">{note}</p>}
        {error && (
          <p className="earn-neg" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
