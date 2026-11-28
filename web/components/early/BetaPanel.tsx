"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { GAS_FAUCET_URL, GIWA_FAUCET_URL } from "@/lib/addresses";
import { getBetaStatus, type BetaStatus } from "@/lib/api";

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
 * Who the first-trade step leaves out while the desk is open to the beta group
 * only: "signin" when we cannot tell yet, "outside" for a wallet not in the
 * group, null for the group, the team, an ungated desk, or no answer yet.
 */
export function betaOnlyFor(beta: BetaView): "signin" | "outside" | null {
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

/**
 * The top of Early access for a wallet whose beta access is live: what it can do
 * now and the way in, ahead of the points that earned it.
 */
export function BetaHero() {
  return (
    <>
      <h1 className="display mt-4 text-[40px] leading-[1.04] sm:text-[58px]">Your Writ beta access is live.</h1>
      <p className="mt-5 max-w-xl text-[16.5px] leading-relaxed text-ink-500">
        Write your first BTC option on GIWA Sepolia using test tokens.
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link href="/earn#test-positions" className="btn-primary inline-flex h-11 items-center px-5">
          Open beta desk
        </Link>
        <span className="text-[13.5px] text-ink-500">Use MetaMask on desktop for this beta.</span>
      </div>
    </>
  );
}

/**
 * The top of Early access once the site is public: the desk is open to every
 * wallet, and Writ Points still count what each one does.
 */
export function PublicHero() {
  return (
    <>
      <h1 className="display mt-4 text-[40px] leading-[1.04] sm:text-[58px]">Writ Fi is open to everyone.</h1>
      <p className="mt-5 max-w-xl text-[16.5px] leading-relaxed text-ink-500">
        Write BTC options on GIWA Sepolia with test tokens, and earn Writ Points as you go: quests, friends and your
        positions.
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link href="/earn#test-positions" className="btn-ink inline-flex h-11 items-center px-5">
          Open the desk
        </Link>
        <span className="text-[13.5px] text-ink-500">Use MetaMask on desktop.</span>
      </div>
    </>
  );
}

/** The beta's state under the account panel; for a live wallet, what to have ready and how it works. */
export function BetaPanel({ beta }: { beta: BetaView }) {
  const { status, failed, asking, retry } = beta;

  if (failed) {
    return (
      <Box>
        <p>We could not check your beta access just now.</p>
        <button className="btn-quiet btn-sm mt-3" onClick={retry} disabled={asking}>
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
      return <FirstPosition eyebrow="Beta" heading="How the beta works" limits={status.limits} service={service} />;
    case "public":
      return <FirstPosition eyebrow="Testnet" heading="How it works" limits={null} service={service} />;
    default:
      return null;
  }
}

/** What to have ready before a first position, and how one works. */
function FirstPosition({
  eyebrow,
  heading,
  limits,
  service,
}: {
  eyebrow: string;
  heading: string;
  limits: { maxQtyBtc: number; maxOpen: number } | null;
  service: string[];
}) {
  return (
    <Box>
      <div className="eyebrow">{eyebrow}</div>
      <p className="mt-2 text-[15px] font-medium text-ink">Before your first position</p>
      <ul className="mt-2 space-y-1.5 text-[13.5px] leading-relaxed text-ink-500">
        <li>
          First, gas: a little GIWA Sepolia ETH from the{" "}
          <a href={GAS_FAUCET_URL} target="_blank" rel="noreferrer" className="link">
            Nodit faucet
          </a>{" "}
          or{" "}
          <a href={GIWA_FAUCET_URL} target="_blank" rel="noreferrer" className="link">
            GIWA&apos;s faucet
          </a>
          .
        </li>
        <li>
          Then test USDC: on the desk, press Test funds at the top of the page. Claiming it is a transaction too, so it
          needs the gas. Test tokens have no value.
        </li>
      </ul>
      <p className="mt-4 text-[15px] font-medium text-ink">{heading}</p>
      <ul className="mt-2 space-y-1.5 text-[13.5px] leading-relaxed text-ink-500">
        <li>
          Start with a put below today&apos;s BTC price: you lock test USDC. You receive the premium when your position
          opens.
        </li>
        <li>
          If BTC finishes at or above your strike, you get your test USDC back. Below the strike, you buy test BTC at
          the strike price.
        </li>
        <li>A minute after the fixing you can settle it in Portfolio; if you don&apos;t, the keeper settles it for you.</li>
        {limits && (
          <li>
            Up to {limits.maxQtyBtc} BTC per position, {limits.maxOpen} open at a time.
          </li>
        )}
      </ul>
      <Service lines={service} />
    </Box>
  );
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
