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

export async function connectInjected() {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("no browser wallet found");
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
  await switchToGiwa(eth);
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
  const [address] = ((await eth.request({ method: "eth_accounts" })) ?? []) as Address[];
  if (!address || state.address) return;
  client = createWalletClient({ account: address, chain, transport: custom(eth) });
  set({ address, mode: "injected" });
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

export async function mainWrite(label: string, req: { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[] }) {
  if (!client || !state.address) throw new Error("connect a wallet first");
  await ask("Transaction", label);
  const hash = await client.writeContract({ ...(req as any), account: client.account ?? state.address, chain });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label}: transaction reverted`);
  return receipt;
}

/**
 * An EIP-712 signature from the main wallet, always with v 27 or 28: some
 * wallets return v 0 or 1, which the relayer and the contract's
 * ECDSA.tryRecover refuse.
 */
export async function mainSignTypedData(label: string, params: any): Promise<Hex> {
  if (!client || !state.address) throw new Error("connect a wallet first");
  await ask("Signature", label);
  const sig = await client.signTypedData({ ...params, account: client.account ?? state.address });
  return serializeSignature(parseSignature(sig));
}
