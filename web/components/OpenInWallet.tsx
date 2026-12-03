"use client";

import { useEffect, useRef, useState } from "react";

import { inviteCodeHere } from "@/lib/early/client";
import { walletPageUrl, WALLET_APPS, WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

/**
 * What a browser without a wallet shows instead of a wallet list. The link it
 * hands on carries the visitor's invite: the cookie and storage holding it stay
 * behind in this browser, so without it the friend who invited them gets nothing.
 */
export function OpenInWallet() {
  const [url, setUrl] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [invited, setInvited] = useState(false);
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const refresh = () => {
      const code = inviteCodeHere();
      setInvited(!!code);
      setUrl(walletPageUrl(window.location.href, code));
      setCopied(false);
    };
    refresh();
    window.addEventListener(WALLET_PAGE_CHANGED, refresh);
    window.addEventListener("popstate", refresh);
    window.addEventListener("hashchange", refresh);
    const ua = navigator.userAgent;
    // iPads report a desktop Mac user agent; touch points give them away.
    setPhone(/Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1));
    return () => {
      window.removeEventListener(WALLET_PAGE_CHANGED, refresh);
      window.removeEventListener("popstate", refresh);
      window.removeEventListener("hashchange", refresh);
    };
  }, []);

  const copy = async () => {
    if (!url) return;
    const current = walletPageUrl(window.location.href, inviteCodeHere());
    setUrl(current);
    try {
      await navigator.clipboard.writeText(current);
    } catch {
      // Some in-app browsers block the clipboard API; the older command still works there.
      if (field.current) field.current.value = current;
      field.current?.select();
      if (!document.execCommand("copy")) return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  if (!url) return null;
  return (
    <div className="space-y-3 text-[14px]">
      <div className="space-y-1">
        <p className="font-medium text-ink">{phone ? "Open Writ Fi in your wallet app" : "No wallet found in this browser."}</p>
        <p className="text-ink-500">
          {phone
            ? "Signing in needs a wallet, and this browser has none. Pick yours to open this page inside it"
            : "Install a browser wallet such as MetaMask or Rabby, then reload. Or open this link in your phone's wallet app"}
          {invited ? ", with your invite." : "."}
        </p>
      </div>
      {phone && (
        <div className="space-y-1">
          {WALLET_APPS.map((w) => (
            <a
              key={w.name}
              href={w.open(url)}
              onClick={e => { e.currentTarget.href = w.open(walletPageUrl(window.location.href, inviteCodeHere())); }}
              className="flex w-full items-center justify-between rounded px-2 py-2 text-[14px] text-ink hover:bg-paper-sunk"
            >
              {w.name}
              <span className="text-ink-400">→</span>
            </a>
          ))}
        </div>
      )}
      <div className="space-y-2">
        {phone && <p className="text-[13px] text-ink-500">Another wallet, such as Binance? Copy the link and open it in that wallet&apos;s browser.</p>}
        <input
          ref={field}
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="Link to this page"
          className="num w-full rounded border border-paper-line bg-paper-sunk px-2 py-1.5 text-[12.5px] text-ink-700"
        />
        <button className="btn-quiet btn-sm w-full" onClick={copy}>
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>
    </div>
  );
}
