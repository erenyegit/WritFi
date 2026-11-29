"use client";

import { useSyncExternalStore } from "react";
import { createPublicClient, createWalletClient, custom, http, type Abi, type WalletClient } from "viem";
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
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${CHAIN_ID.toString(16)}` }] });
  } catch {
    /* the wallet will show the chain mismatch itself */
  }
  client = createWalletClient({ account: address, chain, transport: custom(eth) });
  set({ address, mode: "injected", requests: state.requests + 1 });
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

export async function mainSignTypedData(label: string, params: any): Promise<Hex> {
  if (!client || !state.address) throw new Error("connect a wallet first");
  await ask("Signature", label);
  return client.signTypedData({ ...params, account: client.account ?? state.address });
}
