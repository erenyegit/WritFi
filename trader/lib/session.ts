"use client";

import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import type { Address, Hex } from "../../matcher/shared/orders.ts";
import { cfg } from "./config";

/**
 * The session key is generated in this browser and kept in IndexedDB. It never
 * leaves the browser; it only signs orders and the API login message.
 */
const DB = "writ-trader";
const STORE = "session-keys";

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

const id = (account: Address) => `${cfg.clearing.toLowerCase()}:${account.toLowerCase()}`;

export interface StoredSession {
  key: Hex;
  expiry: number;
}

export async function loadSession(account: Address): Promise<(StoredSession & { signer: PrivateKeyAccount }) | null> {
  const s = (await tx<StoredSession | undefined>("readonly", (st) => st.get(id(account)))) ?? null;
  return s ? { ...s, signer: privateKeyToAccount(s.key) } : null;
}

/** Store a new session key; `key` when it was generated earlier (the gasless join stores it only after the wallet signed). */
export async function newSessionKey(account: Address, expiry: number, key: Hex = generatePrivateKey()) {
  await tx("readwrite", (st) => st.put({ key, expiry }, id(account)));
  return { key, expiry, signer: privateKeyToAccount(key) };
}

export async function forgetSession(account: Address) {
  await tx("readwrite", (st) => st.delete(id(account)));
}
