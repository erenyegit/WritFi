"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { GAS_FAUCET_URL } from "@/lib/addresses";
import { getBetaStatus, type BetaStatus } from "@/lib/api";

/**
 * Where the signed-in wallet stands in the beta, under the account panel. The
 * server decides (see desk/access.ts); this only says it and points to the next
 * step. It never suggests a wallet outside the group can trade.
 */
export function BetaPanel({ signedIn }: { signedIn: string | null }) {
  const [status, setStatus] = useState<BetaStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);

  const ask = useCallback(async () => {
    setAsking(true);
    try {
      setStatus(await getBetaStatus());
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setAsking(false);
    }
  }, []);

  // The session decides, so ask again when the signed-in wallet changes.
  useEffect(() => {
    ask();
  }, [ask, signedIn]);

  if (failed) {
    return (
      <Box>
        <p>We could not check your beta access just now.</p>
        <button className="btn-quiet btn-sm mt-3" onClick={ask} disabled={asking}>
          {asking ? "Checking…" : "Try again"}
        </button>
      </Box>
    );
  }
  if (!status) return null;

  const service = [
    status.service.pyth === "down" && "Pyth is not answering right now, so settlement waits until it does.",
    status.service.settlement === "late" && "Settlement is running late; positions past their fixing settle once it catches up.",
  ].filter(Boolean) as string[];

  switch (status.state) {
    case "signin":
      return status.started ? (
        <p className="mt-5 text-[13.5px] text-ink-500">Picked for the beta? Sign in with the wallet you joined with to see it.</p>
      ) : null;
    case "not_selected":
      return (
        <Box>
          <p>This wallet is not in the current beta group.</p>
        </Box>
      );
    case "closed":
      return (
        <Box>
          <p>The beta is closed to new positions for now. Positions you already have still settle.</p>
          <Link href="/positions" className="btn-quiet btn-sm mt-3 inline-flex">
            Open Portfolio
          </Link>
          <Service lines={service} />
        </Box>
      );
    case "team":
      return (
        <Box>
          <p>Team access is on for this wallet: short test positions, with strikes on both sides of spot.</p>
          <Link href="/earn#test-positions" className="btn-quiet btn-sm mt-3 inline-flex">
            Open the desk
          </Link>
          <Service lines={service} />
        </Box>
      );
    case "eligible":
      return (
        <Box>
          <div className="eyebrow">Beta</div>
          <p className="mt-2 text-[15px] font-medium text-ink">You are in the beta group.</p>
          <ul className="mt-3 space-y-1.5 text-[13.5px] leading-relaxed text-ink-500">
            <li>
              It runs on GIWA Sepolia with test tokens that have no value. Your wallet needs a little GIWA Sepolia ETH
              for gas (
              <a href={GAS_FAUCET_URL} target="_blank" rel="noreferrer" className="link">
                faucet
              </a>
              ); test USDC comes from Test funds on the desk.
            </li>
            <li>
              Start small: a put below today&apos;s BTC price. You lock test USDC, and the premium is paid to you when
              you sign.
            </li>
            <li>
              At the fixing time shown on the ticket, if BTC is above your strike your USDC comes back; below it, you
              buy BTC at your strike.
            </li>
            <li>A position does not close by itself: after its fixing, settle it from Portfolio.</li>
            {status.limits && (
              <li>
                Up to {status.limits.maxQtyBtc} BTC per position, {status.limits.maxOpen} open at a time.
              </li>
            )}
            <li>Use MetaMask in a desktop browser for now.</li>
          </ul>
          <Link href="/earn#test-positions" className="btn-primary mt-4 inline-flex h-11 items-center px-5">
            Open the beta desk
          </Link>
          <Service lines={service} />
        </Box>
      );
    default:
      return null;
  }
}

function Box({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-5 max-w-xl rounded-xl border border-paper-line bg-paper-sheet px-4 py-4 text-[14px] leading-relaxed text-ink-700">
      {children}
    </div>
  );
}

function Service({ lines }: { lines: string[] }) {
  if (!lines.length) return null;
  return (
    <div className="mt-3 space-y-1 text-[13px] text-ink-500">
      {lines.map((l) => (
        <p key={l}>{l}</p>
      ))}
    </div>
  );
}
