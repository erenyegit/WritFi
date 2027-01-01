"use client";

import { useEffect } from "react";

/**
 * Tells the server that Portfolio is showing a wallet its own positions, once a
 * UTC day while the page is on screen (api/early/week/visit). Only in a build made
 * with NEXT_PUBLIC_EARLY_WEEKLY=on: without it the page makes no such request. A browser that is not signed in is answered "not recorded".
 */
export const WEEK_VISITS = process.env.NEXT_PUBLIC_EARLY_WEEKLY === "on";

/** `day` changes at 00:00 UTC, so a page left open says it again when it is next looked at. */
export function useWeekVisit(address: string, seen: boolean, day: number) {
  useEffect(() => {
    if (!WEEK_VISITS || !seen) return;
    let told = false;
    const tell = () => {
      if (told || document.visibilityState !== "visible") return;
      told = true;
      fetch("/api/early/week/visit", {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      }).catch(() => {
        told = false; // tried again when the page is next looked at
      });
    };
    tell();
    document.addEventListener("visibilitychange", tell);
    return () => document.removeEventListener("visibilitychange", tell);
  }, [address, seen, day]);
}
