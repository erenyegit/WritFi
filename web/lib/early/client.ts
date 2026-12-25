"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createSiweMessage } from "viem/siwe";
import { useAccount, useSignMessage } from "wagmi";

import { giwaSepolia } from "@/lib/chain";
import { errorMessage } from "@/lib/errors";

import { isCode, type OpenSteps, type QuestId } from "./quests";
import { EARLY_SIGNED_OUT } from "./signOutOnDisconnect";
import type { Account, Board } from "./types";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status}).`);
  return body as T;
}

// The invite code survives until sign-in, even if the visitor wanders off first.
const REF_KEY = "writ:ref";

function storedRef(): string | null {
  try {
    return window.localStorage.getItem(REF_KEY);
  } catch {
    return null;
  }
}

/** The invite this visit carries, for a link that takes the visitor to another browser. */
export function inviteCodeHere(): string | null {
  const kept = storedRef();
  if (kept && isCode(kept)) return kept;
  const fromUrl = new URLSearchParams(window.location.search).get("ref")?.toUpperCase() ?? "";
  return isCode(fromUrl) ? fromUrl : null;
}

/**
 * Reads ?ref= once, keeps it for sign-in, and says whether this visit came
 * from an invite. The first invite a visitor arrives with is the one kept.
 */
export function useInviteRef() {
  const [ref, setRef] = useState<string | null>(null);
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("ref")?.toUpperCase() ?? "";
    const kept = storedRef();
    if (kept && isCode(kept)) {
      setRef(kept);
    } else if (isCode(fromUrl)) {
      try {
        window.localStorage.setItem(REF_KEY, fromUrl);
      } catch {
        // private mode: the server-side cookie from /r/<code> still carries it
      }
      setRef(fromUrl);
    } else {
      setRef(storedRef());
    }
  }, []);
  return ref;
}

interface Me {
  account: Account | null;
  testnetOpen: boolean;
  /** A first position's WP wait for the end of the UTC day (lib/early/wpPending.ts). */
  firstOptionWaits?: boolean;
  followOpen: boolean;
  postOpen: boolean;
  xConnect: boolean;
  /** The final wave's announcement on X, once its link is set on the server. */
  finalWavePost: string | null;
  /** The Friday settlement post on X, once its link is set on the server. */
  fridayPost: string | null;
  /** The December settlements post on X, once its link is set on the server. */
  settledPost: string | null;
  /** The X contest, once its challenge post is set in /early/admin. */
  contest: OpenSteps["contest"];
}

const CLOSED: OpenSteps = {
  testnet: false,
  firstOptionWaits: false,
  follow: false,
  post: false,
  connect: false,
  finalWavePost: null,
  fridayPost: null,
  settledPost: null,
  contest: null,
};

export function useEarly() {
  const [me, setMe] = useState<Me | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const signedIn = useRef(false);
  signedIn.current = !!me?.account;
  /** What the page shows is a stand-in: /api/early/me has not answered yet. */
  const failed = useRef(false);
  /** Bumped when the account changes here: an answer asked for before that is out of date, and asked for again. */
  const changes = useRef(0);

  const loadBoard = useCallback(() => {
    api<Board>("/api/early/board")
      .then((b) => alive.current && setBoard(b))
      .catch(() => undefined); // keep the last good board
  }, []);

  useEffect(() => {
    alive.current = true;
    const loadMe = (): Promise<void> => {
      const asked = changes.current;
      return api<Me>("/api/early/me").then((m) => {
        if (!alive.current) return;
        if (asked !== changes.current) return loadMe();
        failed.current = false;
        setError(null);
        setMe(m);
      });
    };
    loadMe().catch((e: Error) => {
      if (!alive.current) return;
      failed.current = true;
      setError(e.message);
      setMe({
        account: null,
        testnetOpen: false,
        followOpen: false,
        postOpen: false,
        xConnect: false,
        finalWavePost: null,
        fridayPost: null,
        settledPost: null,
        contest: null,
      });
    });
    loadBoard();
    // A signed-in pass is read again with the board, so points, rank and
    // friends move when a friend's referral lands while the page is open. So is
    // one that never loaded (a deploy, say): it shows signed out until it does.
    const t = setInterval(() => {
      loadBoard();
      if (signedIn.current || failed.current) loadMe().catch(() => undefined); // keep the pass as it was
    }, 30_000);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [loadBoard]);

  // The wallet was disconnected, which ended the session (useSignOutOnDisconnect): the pass goes with it.
  useEffect(() => {
    const out = () => {
      changes.current += 1;
      setMe((m) => (m ? { ...m, account: null } : m));
    };
    window.addEventListener(EARLY_SIGNED_OUT, out);
    return () => window.removeEventListener(EARLY_SIGNED_OUT, out);
  }, []);

  const setAccount = useCallback((account: Account | null) => {
    changes.current += 1;
    setMe((m) => ({
      account,
      testnetOpen: m?.testnetOpen ?? false,
      firstOptionWaits: m?.firstOptionWaits ?? false,
      followOpen: m?.followOpen ?? false,
      postOpen: m?.postOpen ?? false,
      xConnect: m?.xConnect ?? false,
      finalWavePost: m?.finalWavePost ?? null,
      fridayPost: m?.fridayPost ?? null,
      settledPost: m?.settledPost ?? null,
      contest: m?.contest ?? null,
    }));
  }, []);

  return {
    loading: me === null,
    account: me?.account ?? null,
    open: me
      ? {
          testnet: me.testnetOpen,
          firstOptionWaits: me.firstOptionWaits ?? false,
          follow: me.followOpen,
          post: me.postOpen,
          connect: me.xConnect,
          finalWavePost: me.finalWavePost ?? null,
          fridayPost: me.fridayPost ?? null,
          settledPost: me.settledPost ?? null,
          contest: me.contest ?? null,
        }
      : CLOSED,
    board,
    error,
    setAccount,
    loadBoard,
  };
}

/** How long after a connect is pressed the signature still follows it. */
const CONNECT_WINDOW_MS = 2 * 60_000;

/** One signature, no transaction: Sign-In with Ethereum against a server nonce. */
export function useSignIn(onAccount: (a: Account | null) => void) {
  const { address, chainId } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = useCallback(async () => {
    if (!address) return;
    setBusy(true);
    setError(null);
    try {
      const { nonce, now } = await api<{ nonce: string; now?: number }>("/api/early/nonce");
      // Server time: a device clock a few minutes off would otherwise be refused.
      const issuedAt = new Date(typeof now === "number" ? now : Date.now());
      const message = createSiweMessage({
        domain: window.location.host,
        address,
        statement: "Sign in to Writ Fi early access. This is free and sends no transaction.",
        uri: window.location.origin,
        version: "1",
        chainId: chainId ?? giwaSepolia.id,
        nonce,
        issuedAt,
        expirationTime: new Date(issuedAt.getTime() + 10 * 60_000),
      });
      const signature = await signMessageAsync({ message });
      const { account } = await api<{ account: Account }>("/api/early/session", {
        method: "POST",
        body: JSON.stringify({ message, signature, ref: storedRef() }),
      });
      try {
        window.localStorage.removeItem(REF_KEY);
      } catch {
        // nothing to clean up
      }
      onAccount(account);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [address, chainId, signMessageAsync, onAccount]);

  // A sign-in button with no wallet connected asks for both, so the signature
  // follows the connection with no second button to find. A wallet that
  // reconnects by itself on page load was not asked for and prompts nothing.
  const connectPressedAt = useRef(0);
  const signInAfterConnect = useCallback(() => {
    connectPressedAt.current = Date.now();
  }, []);
  useEffect(() => {
    if (!address || Date.now() - connectPressedAt.current > CONNECT_WINDOW_MS) return;
    connectPressedAt.current = 0;
    void signIn();
  }, [address, signIn]);

  const signOut = useCallback(async () => {
    await api("/api/early/session", { method: "DELETE" }).catch(() => undefined);
    onAccount(null);
  }, [onAccount]);

  return { signIn, signInAfterConnect, signOut, busy, error };
}

export type SignIn = ReturnType<typeof useSignIn>;

/** Sends this wallet's one entry to the X contest: the link to its quote post. */
export function submitContestEntry(url: string) {
  return api<{ account: Account }>("/api/early/contest", {
    method: "POST",
    body: JSON.stringify({ url }),
  }).then((r) => r.account);
}

/** For /early/admin: the X contest's settings and every entry. */
export interface ContestAdmin {
  id: string;
  post: string | null;
  closesAt: string | null;
  open: boolean;
  entries: { address: string; x: string; xId: string; url: string; submittedAt: string }[];
}

export function contestAdmin(token: string) {
  return fetch("/api/early/admin/contest", { cache: "no-store", headers: { authorization: `Bearer ${token}` } })
    .then(async (r) => {
      const body = (await r.json().catch(() => ({}))) as { contest?: ContestAdmin; error?: string };
      if (!r.ok || !body.contest) throw new Error(body.error ?? `Request failed (${r.status}).`);
      return body.contest;
    });
}

export function setContestAdmin(token: string, input: { post: string; closesAt: string }) {
  return fetch("/api/early/admin/contest", {
    method: "POST",
    cache: "no-store",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then(async (r) => {
    const body = (await r.json().catch(() => ({}))) as { contest?: ContestAdmin; error?: string };
    if (!r.ok || !body.contest) throw new Error(body.error ?? `Request failed (${r.status}).`);
    return body.contest;
  });
}

export function completeQuest(id: QuestId, body?: { url?: string; answer?: string }) {
  return api<{ account: Account }>(`/api/early/quests/${id}`, {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  }).then((r) => r.account);
}

/**
 * Counts the signed-in wallet's positions for Writ Points: with `tx`, the
 * opening the ticket just confirmed. Answers with the account and what this
 * call added: in all, and per position (oldest first).
 */
export function syncTrades(tx?: string) {
  return api<{
    account: Account;
    /** capped: positions counted past the day's limit, with no WP. pending: the first position's WP, waiting since this call. */
    added: { points: number; positions: { position: string; points: number }[]; capped: number; pending?: number };
  }>("/api/early/trades", {
    method: "POST",
    body: JSON.stringify(tx ? { tx } : {}),
  });
}

/** What a gift does, or would do in a preview (store.ts, giftPoints). */
export interface GiftPlan {
  id: string;
  points: number;
  credit: string[];
  already: string[];
  missing: string[];
  held?: string[];
  stopped?: string[];
}

/** Previews a gift of Writ Points, or with `apply` gives it: once per wallet per gift id. Admin only. */
export function giftPoints(token: string, gift: { id: string; points: number; wallets: string[]; apply: boolean }) {
  return fetch("/api/early/admin/gift", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(gift),
    cache: "no-store",
  }).then(async (res) => {
    const body = (await res.json().catch(() => ({}))) as { plan?: GiftPlan; error?: string };
    if (!res.ok || !body.plan) throw new Error(body.error ?? `Request failed (${res.status}).`);
    return body.plan;
  });
}

/** One wallet's WP stops, after `action` when one is given (api/early/admin/stops). Admin only. */
export function walletStops(
  token: string,
  body: { address: string; action?: "release" | "reopen" | "exempt" | "unexempt"; by?: string; note?: string },
) {
  return fetch("/api/early/admin/stops", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  }).then(async (res) => {
    const out = (await res.json().catch(() => ({}))) as { wallet?: import("./wpStop").WalletStops; error?: string };
    if (!res.ok || !out.wallet) throw new Error(out.error ?? `Request failed (${res.status}).`);
    return out.wallet;
  });
}

export function exportRows(token: string) {
  return fetch("/api/early/export", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" }).then(
    async (res) => {
      const body = (await res.json().catch(() => ({}))) as { rows?: unknown; error?: string };
      if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status}).`);
      return body.rows as import("./types").ExportRow[];
    },
  );
}
