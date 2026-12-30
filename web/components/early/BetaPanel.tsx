"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/earn/icons";
import { GAS_FAUCET_URL, GIWA_FAUCET_URL } from "@/lib/addresses";
import { getBetaStatus, type BetaStatus } from "@/lib/api";
import type { BetaOnly } from "@/lib/early/passView";

/**
 * Where the signed-in wallet stands in the beta. The server decides (see
 * desk/access.ts); the page only says it and points to the next step, and never
 * suggests a wallet outside the group can trade. Asked again whenever the
 * signed-in wallet changes, once the account has loaded.
 */
export function useBetaStatus(signedIn: string | null, ready: boolean) {
  const [status, setStatus] = useState<BetaStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const latest = useRef(0);

  const ask = useCallback(async () => {
    const id = ++latest.current;
    setAsking(true);
    try {
      const s = await getBetaStatus();
      if (id !== latest.current) return;
      setStatus(s);
      setFailed(false);
    } catch {
      if (id === latest.current) setFailed(true);
    } finally {
      if (id === latest.current) setAsking(false);
    }
  }, []);

  useEffect(() => {
    if (ready) ask();
  }, [ask, signedIn, ready]);

  return { status, failed, asking, retry: ask };
}

export type BetaView = ReturnType<typeof useBetaStatus>;

/** True when this wallet can open beta positions now. */
export const betaLive = (beta: BetaView) => beta.status?.state === "eligible";

/**
 * Who the first-trade step leaves out (BetaOnly): "signin" when we cannot tell
 * yet, "outside" for a wallet not in the group, null for the group, the team,
 * an ungated desk, or no answer yet.
 */
export function betaOnlyFor(beta: BetaView): BetaOnly {
  switch (beta.status?.state) {
    case "signin":
      return "signin";
    case "not_selected":
    case "not_started":
      return "outside";
    default:
      return null;
  }
}

/** What is worth knowing before anything else on the page: the wallet's place in the beta, and a service that is behind. */
export function BetaNotes({ beta }: { beta: BetaView }) {
  const { status, failed, asking, retry } = beta;
  if (failed) {
    return (
      <p>
        We could not check your beta access just now.{" "}
        <button type="button" className="pf-link" onClick={retry} disabled={asking}>
          {asking ? "Checking…" : "Try again"}
        </button>
      </p>
    );
  }
  if (!status) return null;
  const { state, service } = status;
  const trades = state !== "signin" && state !== "not_selected" && state !== "not_started";
  return (
    <>
      {state === "signin" && status.started && <p>Picked for the beta? Sign in with the wallet you joined with to see it.</p>}
      {state === "not_selected" && <p>This wallet is not in the current beta group.</p>}
      {state === "closed" && (
        <p>
          The beta is closed to new positions for now. Positions you already have still settle.{" "}
          <Link href="/positions">Open Portfolio</Link>
        </p>
      )}
      {state === "team" && (
        <p>
          Team access is on for this wallet: short test positions, with strikes on both sides of spot.{" "}
          <Link href="/earn#test-positions">Open the desk</Link>
        </p>
      )}
      {trades && service.pyth === "down" && <p>Pyth is not answering right now, so settlement waits until it does.</p>}
      {trades && service.settlement === "late" && (
        <p>Settlement is running late; positions past their fixing settle once it catches up.</p>
      )}
    </>
  );
}

/** What to have ready before a first position, and how one works. Folded away once the wallet has had its first. */
export function FirstPosition({ beta, had }: { beta: BetaView; had: boolean }) {
  const { status } = beta;
  if (status?.state !== "eligible" && status?.state !== "public") return null;
  const limits = status.state === "eligible" ? status.limits : null;
  return (
    <details className="earn-sheet pts-box pts-first" open={!had}>
      <summary>
        <h2>Before your first position</h2>
        <Icon name="chevron" />
      </summary>
      <div className="pts-guide">
        <ul>
          <li>
            First, gas: a little GIWA Sepolia ETH from the{" "}
            <a href={GAS_FAUCET_URL} target="_blank" rel="noreferrer">
              Nodit faucet
            </a>{" "}
            or{" "}
            <a href={GIWA_FAUCET_URL} target="_blank" rel="noreferrer">
              GIWA&apos;s faucet
            </a>
            .
          </li>
          <li>
            Then test USDC: on the desk, press Test funds at the top of the page. Claiming it is a transaction too, so it
            needs the gas. Test tokens have no value.
          </li>
        </ul>
        <div>
          <h3>{status.state === "eligible" ? "How the beta works" : "How it works"}</h3>
          <ul>
            <li>
              Start with a put below today&apos;s BTC price: you lock test USDC. You receive the premium when your
              position opens.
            </li>
            <li>
              If BTC finishes at or above your strike, you get your test USDC back. Below the strike, you buy test BTC at
              the strike price.
            </li>
            <li>
              A minute after the fixing you can settle it in Portfolio; if you don&apos;t, the keeper settles it for you.
            </li>
            {limits && (
              <li>
                Up to {limits.maxQtyBtc} BTC per position, {limits.maxOpen} open at a time.
              </li>
            )}
          </ul>
        </div>
      </div>
    </details>
  );
}
