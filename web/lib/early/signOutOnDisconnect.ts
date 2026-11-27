"use client";

import { useEffect, useRef } from "react";
import { useAccount } from "wagmi";

/** Sent on window once a wallet's disconnect has ended the Early access session, so an open page drops the pass. */
export const EARLY_SIGNED_OUT = "writ:early-signed-out";

/**
 * Disconnecting the wallet signs this browser out of Early access too, however
 * it happens: the site's Disconnect, or the wallet itself (the site removed in
 * the wallet, or the wallet locked). Only a wallet that was connected on this
 * page and then is not counts: one that does not reconnect when a page opens
 * signs nobody out, so a pass still shows after a reload with the wallet
 * locked.
 */
export function useSignOutOnDisconnect() {
  const { status } = useAccount();
  const wasConnected = useRef(false);
  useEffect(() => {
    if (status === "connected") {
      wasConnected.current = true;
      return;
    }
    if (status !== "disconnected" || !wasConnected.current) return;
    wasConnected.current = false;
    void fetch("/api/early/session", { method: "DELETE", cache: "no-store" })
      .catch(() => undefined)
      .then(() => window.dispatchEvent(new Event(EARLY_SIGNED_OUT)));
  }, [status]);
}
