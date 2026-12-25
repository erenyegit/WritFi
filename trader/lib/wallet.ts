"use client";

import { useSyncExternalStore } from "react";
import { createPublicClient, createWalletClient, custom, http, parseSignature, serializeSignature, type Abi, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { CHAIN_ID, type Address, type Hex } from "../../matcher/shared/orders.ts";
import { cfg } from "./config";

export const chain = {
  id: CHAIN_ID,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [cfg.rpcUrl] } },
} as const;

export const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl) });

interface Prompt {
  kind: "Transaction" | "Signature";
  label: string;
  resolve: (ok: boolean) => void;
}

interface WalletState {
  address: Address | null;
  mode: "dev" | "injected" | null;
  /** Every time the main wallet was asked to sign or send. */
  requests: number;
  prompt: Prompt | null;
}

let state: WalletState = { address: null, mode: null, requests: 0, prompt: null };
let client: WalletClient | null = null;
const listeners = new Set<() => void>();
const set = (patch: Partial<WalletState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

/**
 * The wallet's account right now, read outside React. An action keeps the
 * account it started for; before it signs or sends, it checks that the wallet
 * is still on that account (a switch in MetaMask changes this at once, before
 * the page renders again).
 */
export const isCurrentAccount = (a: Address | null | undefined) => !!a && !!state.address && a.toLowerCase() === state.address.toLowerCase();

/** The wallet moved to another account while an action for the previous one was under way. */
export class AccountChangedError extends Error {
  constructor() {
    super("the wallet switched to another account; nothing more was signed or sent for the previous one");
  }
}

const expectAccount = (from: Address) => {
  if (!isCurrentAccount(from)) throw new AccountChangedError();
};

export function useWallet(): WalletState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}

const devKeyName = () => `writ.trader.devwallet.${cfg.clearing.toLowerCase()}`;

/**
 * Local test wallet: a burner key in this browser, local chain only. Every
 * request still goes through a confirmation prompt, like a wallet popup, so
 * the request counter shows exactly when the main wallet was needed.
 */
export function connectDev(fresh = false) {
  if (!cfg.local) throw new Error("the local test wallet is only available on a local chain");
  let key = fresh ? null : (localStorage.getItem(devKeyName()) as Hex | null);
  if (!key) {
    key = generatePrivateKey();
    localStorage.setItem(devKeyName(), key);
  }
  const account = privateKeyToAccount(key);
  client = createWalletClient({ account, chain, transport: http(cfg.rpcUrl) });
  set({ address: account.address, mode: "dev", requests: 0 });
}

/** Set when the user disconnects here, so a reload does not reconnect without asking. */
const disconnectedKey = () => `writ.trader.disconnected.${cfg.clearing.toLowerCase()}`;

export async function connectInjected() {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("no browser wallet found");
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
  localStorage.removeItem(disconnectedKey());
  await switchToGiwa(eth);
  watchInjected(eth);
  // The wallet moved to another account during the network prompt (the
  // watcher already follows it): keep that one, not the address read before.
  if (state.mode === "injected" && state.address && !isCurrentAccount(address)) {
    set({ requests: state.requests + 1 });
    return;
  }
  client = createWalletClient({ account: address, chain, transport: custom(eth) });
  set({ address, mode: "injected", requests: state.requests + 1 });
}

/**
 * After a reload, the wallet this page used before, without a prompt: the
 * local test wallet from this browser's storage, or a browser wallet that
 * still grants this site an account (eth_accounts asks nothing). The first
 * time, Connect wallet is still needed.
 */
export async function restoreWallet() {
  if (state.address) return;
  if (cfg.local) {
    if (localStorage.getItem(devKeyName())) connectDev();
    return;
  }
  const eth = (window as any).ethereum;
  if (!eth) return;
  if (localStorage.getItem(disconnectedKey())) return;
  // Also before any account is granted: connecting from MetaMask itself then connects the page.
  watchInjected(eth);
  const [address] = ((await eth.request({ method: "eth_accounts" })) ?? []) as Address[];
  if (!address || state.address) return;
  client = createWalletClient({ account: address, chain, transport: custom(eth) });
  set({ address, mode: "injected" });
}

let watched: unknown = null;

/**
 * Follow the browser wallet's account without a reload. MetaMask reports
 * accountsChanged with the accounts this site may use, the one in use first:
 * the page moves to that account. An empty list (the site was disconnected,
 * or the wallet was locked) disconnects; the account that comes back after an
 * unlock is used again. MetaMask does not report a switch to an account this
 * site is not connected to; the page stays on the connected one until the
 * user connects the new one in MetaMask.
 */
function watchInjected(eth: any) {
  if (watched === eth || typeof eth?.on !== "function") return;
  watched = eth;
  eth.on("accountsChanged", (accounts: unknown) => {
    if (state.mode === "dev") return;
    const next = Array.isArray(accounts) && typeof accounts[0] === "string" ? (accounts[0] as Address) : null;
    if (!next) {
      if (state.address) disconnect();
      return;
    }
    if (isCurrentAccount(next)) return;
    if (!state.address && localStorage.getItem(disconnectedKey())) return;
    client = createWalletClient({ account: next, chain, transport: custom(eth) });
    set({ address: next, mode: "injected", prompt: null });
  });
}

/** Have the browser wallet use GIWA Sepolia; nothing is asked when it already does. */
async function switchToGiwa(eth: any) {
  const chainId = `0x${CHAIN_ID.toString(16)}`;
  if ((await eth.request({ method: "eth_chainId" }).catch(() => null)) === chainId) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e: any) {
    // A new wallet does not know GIWA Sepolia yet (4902): offer to add it, so
    // the first signature is not refused for a chain mismatch.
    if (e?.code === 4902 || e?.data?.originalError?.code === 4902) {
      try {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId,
              chainName: chain.name,
              nativeCurrency: chain.nativeCurrency,
              rpcUrls: [cfg.rpcUrl],
              ...(cfg.local ? {} : { blockExplorerUrls: [cfg.explorer] }),
            },
          ],
        });
      } catch {
        /* the wallet will show the chain mismatch itself */
      }
    }
  }
}

export function disconnect() {
  client = null;
  set({ address: null, mode: null, prompt: null });
}

/**
 * Disconnect at the user's request: forget the wallet here, and ask a browser
 * wallet to drop this site's account permission where it supports that
 * (MetaMask's wallet_revokePermissions). Either way a reload stays
 * disconnected until Connect wallet is pressed again. The session key in this
 * browser is kept; it is tied to the account and is used again on reconnect.
 */
export async function disconnectWallet() {
  const injected = state.mode === "injected";
  if (injected) localStorage.setItem(disconnectedKey(), "1");
  disconnect();
  if (!injected) return;
  const eth = (window as any).ethereum;
  try {
    await eth?.request?.({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] });
  } catch {
    /* not supported by this wallet: the stored flag keeps the page disconnected */
  }
}

export function answerPrompt(ok: boolean) {
  const p = state.prompt;
  set({ prompt: null });
  p?.resolve(ok);
}

async function ask(kind: Prompt["kind"], label: string) {
  set({ requests: state.requests + 1 });
  // A wallet restored after a reload may be on another chain since.
  if (state.mode === "injected") return switchToGiwa((window as any).ethereum);
  if (state.mode !== "dev") return;
  const ok = await new Promise<boolean>((resolve) => set({ prompt: { kind, label, resolve } }));
  if (!ok) throw new Error("rejected in wallet");
}

/**
 * A transaction from the main wallet, for `from`: refused once the wallet is on
 * another account, also when the switch came while the wallet was asking.
 * `onSent` runs once the wallet has signed and sent it, before it is confirmed.
 */
export async function mainWrite(
  label: string,
  req: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] },
  from: Address,
  onSent?: () => Promise<unknown>,
) {
  if (!client || !state.address) throw new Error("connect a wallet first");
  expectAccount(from);
  const c = client;
  await ask("Transaction", label);
  expectAccount(from);
  const hash = await c.writeContract({ ...(req as any), account: c.account ?? from, chain });
  await onSent?.();
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label}: transaction reverted`);
  return receipt;
}

/**
 * An EIP-712 signature from the main wallet for `from`, always with v 27 or
 * 28: some wallets return v 0 or 1, which the relayer and the contract's
 * ECDSA.tryRecover refuse. A signature that comes back after the wallet moved
 * to another account is dropped, so nothing is sent with it.
 */
export async function mainSignTypedData(label: string, params: any, from: Address): Promise<Hex> {
  if (!client || !state.address) throw new Error("connect a wallet first");
  expectAccount(from);
  const c = client;
  await ask("Signature", label);
  expectAccount(from);
  const sig = await c.signTypedData({ ...params, account: c.account ?? from });
  expectAccount(from);
  return serializeSignature(parseSignature(sig));
}
