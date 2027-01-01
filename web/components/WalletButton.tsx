"use client";

import { useEffect, useRef, useState } from "react";
import { useAccount, useConnect, useDisconnect, useSwitchChain } from "wagmi";

import { addressUrl } from "@/lib/addresses";
import { giwaSepolia } from "@/lib/chain";
import { connectError } from "@/lib/connectError";
import { fmtBtc8, fmtUsdcAmount, shortAddr } from "@/lib/format";
import { useWallet } from "@/lib/hooks";
import { WALLET_CONNECT_REQUEST } from "@/lib/walletLinks";

import { OpenInWallet } from "./OpenInWallet";
import { Popover, type PanelProps } from "./Popover";

/**
 * `connectClassName` and `align` style the connect state, for pages that place
 * it outside the header. `requireGiwa: false` connects on whatever chain the
 * wallet is on and never asks to switch: signing in needs no network.
 * `onConnect` runs when a connection is asked for, and `connectLabel` and
 * `panelClassName` fit the button to where it sits.
 */
export function WalletButton({
  connectClassName = "btn-ink btn-sm",
  connectLabel = "Connect wallet",
  accountClassName = "btn-quiet btn-sm font-mono text-[13.5px]",
  switchClassName = "btn-primary btn-sm",
  icon,
  trailing,
  panel: Panel = Popover,
  // The header's button sits ~70px from the screen's right edge; keep the
  // panel on small phones, and let the tall no-wallet panel scroll.
  panelClassName = "w-72 max-w-[calc(100vw-88px)] max-h-[calc(100dvh-5rem)] overflow-y-auto",
  align = "right",
  requireGiwa = true,
  onConnect,
  listenForRequests = false,
}: {
  connectClassName?: string;
  connectLabel?: string;
  /** The same for the connected and the wrong-network button. */
  accountClassName?: string;
  switchClassName?: string;
  /** Drawn before the label in every state; the connected dot gives way to it. */
  icon?: React.ReactNode;
  /** Drawn after a connected wallet's address. */
  trailing?: React.ReactNode;
  /** What the button opens: the panel under it, or a dialog that takes the same parts. */
  panel?: React.ComponentType<PanelProps>;
  panelClassName?: string;
  align?: "left" | "right" | "center";
  requireGiwa?: boolean;
  onConnect?: () => void;
  /** The single header instance handles connection requests from tickets. */
  listenForRequests?: boolean;
} = {}) {
  const chainId = requireGiwa ? giwaSepolia.id : undefined;
  const { connector } = useAccount();
  const { connect, connectors, isPending, error, reset } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching, error: switchError } = useSwitchChain();
  const wallet = useWallet();
  const connectTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!listenForRequests) return;
    const open = () => {
      connectTrigger.current?.focus({ preventScroll: true });
      connectTrigger.current?.click();
    };
    window.addEventListener(WALLET_CONNECT_REQUEST, open);
    return () => window.removeEventListener(WALLET_CONNECT_REQUEST, open);
  }, [listenForRequests]);

  // wagmi always registers a generic injected connector; when EIP-6963 has
  // found named wallets, list those instead of the anonymous one.
  const named = connectors.filter((c) => c.type !== "injected" || c.id !== "injected");
  const choices = named.length > 0 ? named : connectors;
  const [injectedProvider, setInjectedProvider] = useState(true);
  useEffect(() => {
    setInjectedProvider(typeof window !== "undefined" && "ethereum" in window);
  }, []);
  // A wallet may announce itself over EIP-6963 without setting window.ethereum.
  const hasProvider = injectedProvider || named.length > 0;
  const start = (choice: (typeof choices)[number]) => {
    onConnect?.();
    connect({ connector: choice, chainId });
  };

  // Each state has its own popover (the keys), so one left open does not carry over into the next.
  if (!wallet.isConnected) {
    return (
      <Panel
        key="connect"
        title="Connect wallet"
        align={align}
        panelClassName={panelClassName}
        // With one wallet the button connects without opening the panel, so a refusal opens it.
        openOn={error}
        trigger={(open, toggle) => (
          <button
            ref={connectTrigger}
            className={connectClassName}
            aria-expanded={open}
            onClick={() => {
              reset();
              if (choices.length === 1 && hasProvider) start(choices[0]);
              else toggle();
            }}
            disabled={isPending}
          >
            {icon}
            <span>{isPending ? "Connecting…" : connectLabel}</span>
          </button>
        )}
      >
        {(close) =>
          !hasProvider ? (
            <OpenInWallet />
          ) : (
            <div className="space-y-1">
              <div className="label mb-2">Choose a wallet</div>
              {choices.map((c) => (
                <button
                  key={c.uid}
                  className="flex w-full items-center justify-between rounded px-2 py-2 text-left text-[14px] text-ink hover:bg-paper-sunk"
                  onClick={() => {
                    close();
                    start(c);
                  }}
                >
                  {c.name}
                  <span className="text-ink-400">→</span>
                </button>
              ))}
              {error && <p className="pt-2 text-[13px] text-bad" role="alert">
                  {connectError(error)}
                </p>}
            </div>
          )
        }
      </Panel>
    );
  }

  if (wallet.wrongChain && requireGiwa) {
    return (
      <Panel
        key="switch"
        title="Wrong network"
        align={align}
        panelClassName={panelClassName}
        openOn={switchError}
        trigger={(open) => (
          <button
            className={switchClassName}
            aria-expanded={open}
            disabled={switching}
            onClick={() => switchChain({ chainId: giwaSepolia.id })}
          >
            {icon}
            <span>{switching ? "Switching…" : "Switch to GIWA"}</span>
          </button>
        )}
      >
        {(close) => (
          <div className="space-y-3 text-[14px]">
            {switchError && (
              <p className="text-[13px] text-bad" role="alert">
                {connectError(switchError)}
              </p>
            )}
            <p className="text-ink-500">
              Your wallet is on another network. Switch to GIWA Sepolia here or in the wallet.
            </p>
            <div className="num break-all text-[13px] text-ink">{wallet.address}</div>
            <button
              className="btn-quiet btn-sm w-full"
              onClick={() => {
                close();
                disconnect();
              }}
            >
              Disconnect
            </button>
          </div>
        )}
      </Panel>
    );
  }

  return (
    <Panel
      key="wallet"
      title="Your wallet"
      panelClassName="w-72"
      trigger={(open, toggle) => (
        <button className={accountClassName} aria-expanded={open} onClick={toggle}>
          {icon ?? <span className="dot bg-good" />}
          <span>{shortAddr(wallet.address!)}</span>
          {trailing}
        </button>
      )}
    >
      {(close) => (
        <div className="space-y-3 text-[14px]">
          <div className="flex items-baseline justify-between">
            <span className="label">Wallet</span>
            <span className="text-[12.5px] text-ink-400">{connector?.name}</span>
          </div>
          <div className="num break-all text-[13px] text-ink">{wallet.address}</div>
          <div className="inset divide-y divide-paper-line text-[13.5px]">
            <Row label="USDC" value={wallet.usdc === undefined ? "…" : fmtUsdcAmount(wallet.usdc)} />
            <Row label="BTC" value={wallet.btc === undefined ? "…" : fmtBtc8(wallet.btc)} />
            <Row
              label="ETH (gas)"
              value={wallet.eth === undefined ? "…" : (Number(wallet.eth) / 1e18).toFixed(5)}
            />
          </div>
          <div className="flex gap-2">
            <a className="btn-quiet btn-sm flex-1" href={addressUrl(wallet.address!)} target="_blank" rel="noreferrer">
              Explorer
            </a>
            <button
              className="btn-quiet btn-sm flex-1"
              onClick={() => {
                close();
                disconnect();
              }}
            >
              Disconnect
            </button>
          </div>
        </div>
      )}
    </Panel>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between px-3 py-2">
      <span className="text-ink-500">{label}</span>
      <span className="num text-ink">{value}</span>
    </div>
  );
}
