"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { RateBoard, type Side } from "./RateBoard";
import { TestPosition } from "./TestPosition";
import { Ticket } from "./Ticket";
import { getBetaStatus, type BetaStatus, type Market } from "@/lib/api";
import { fmtAge, fmtBtc, fmtUsd } from "@/lib/format";
import { useMarket, useNow } from "@/lib/hooks";
import { useInviteRef } from "@/lib/early/client";
import { marketFull, marketFullText } from "@/lib/marketFull";
import { WALLET_PAGE_CHANGED } from "@/lib/walletLinks";

type Selection = { expiry: number; strike: number };
function fallback(m: Market, side: Side) {
  if (!m.expiries.length || !m[side].strikes.length) return null;
  return { expiry: m.expiries[0], strike: m[side].strikes[Math.min(1, m[side].strikes.length - 1)] };
}

export function EarnExperience() {
  useInviteRef();
  const { market, error } = useMarket();
  const now = useNow();
  const { address } = useAccount();
  const [side, setSide] = useState<Side>("put");
  const [size, setSize] = useState("0.01");
  const [sel, setSel] = useState<Selection | null>(null);
  const [ready, setReady] = useState(false);
  const [beta, setBeta] = useState<BetaStatus | null>(null);
  const ticketRef = useRef<HTMLDivElement>(null);
  const initial = useRef<Partial<Selection>>({});
  const [selectionNote, setSelectionNote] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("side") === "call") setSide("call");
    const expiry = Number(q.get("expiry")), strike = Number(q.get("strike"));
    if (Number.isInteger(expiry) && expiry > 0) initial.current.expiry = expiry;
    if (Number.isSafeInteger(strike) && strike > 0) initial.current.strike = strike;
    const qty = q.get("qty");
    if (qty && /^\d*\.?\d*$/.test(qty) && qty.length <= 20) setSize(qty);
    setReady(true);
  }, []);

  useEffect(() => {
    let alive = true;
    getBetaStatus().then(b => alive && setBeta(b)).catch(() => alive && setBeta(null));
    return () => { alive = false; };
  }, [address]);
  const betaCap = beta?.state === "eligible" && beta.wallet === address?.toLowerCase()
    ? beta.limits?.maxQtyBtc : undefined;

  useEffect(() => {
    if (!market || !ready) return;
    const want = sel ?? initial.current;
    const next = fallback(market, side);
    if (!next) { if (sel) setSel(null); return; }
    const expiryOk = want.expiry !== undefined && market.expiries.includes(want.expiry);
    const strikeOk = want.strike !== undefined && market[side].strikes.includes(want.strike);
    if (expiryOk && strikeOk) { if (!sel) setSel(want as Selection); return; }
    if (sel || initial.current.strike) setSelectionNote("That price or date is no longer listed. We selected an available alternative; your BTC amount is unchanged.");
    setSel({ expiry: expiryOk ? want.expiry! : next.expiry, strike: strikeOk ? want.strike! : next.strike });
  }, [market, side, ready, sel]);

  useEffect(() => {
    if (!sel || !ready) return;
    const q = new URLSearchParams(window.location.search);
    q.set("side", side); q.set("expiry", String(sel.expiry)); q.set("strike", String(sel.strike)); q.set("qty", size);
    window.history.replaceState(null, "", `${window.location.pathname}?${q}${window.location.hash}`);
    window.dispatchEvent(new Event(WALLET_PAGE_CHANGED));
  }, [sel, side, size, ready]);

  const choose = useCallback((expiry: number, strike: number) => {
    setSel({ expiry, strike }); setSelectionNote(null);
    if (window.innerWidth < 768) requestAnimationFrame(() => ticketRef.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }));
  }, []);
  const switchSide = (s: Side) => {
    if (s === side) return;
    initial.current = sel ? { expiry: sel.expiry } : {};
    setSide(s); setSel(null); setSelectionNote(null);
  };

  return <div className="earn-experience">
    <header className="earn-intro">
      <div><div className="eyebrow">Writ Earn</div><h1 className="display">Your price. Your next move.</h1><p>Commit test cash to buy BTC lower, or test BTC to sell higher. Receive a premium upfront.</p></div>
      <div className="earn-spot"><span className="label">BTC / USD</span><strong className="num">{market ? fmtUsd(market.spot.usd) : "—"}</strong><span>{market ? `${market.spot.source === "pyth" ? "Pyth" : market.spot.source} · ${fmtAge(Math.floor(market.spot.at / 1000), now)}` : "Loading market…"}</span></div>
    </header>
    <div className="earn-directions" aria-label="Choose your direction">
      <button aria-pressed={side === "put"} onClick={() => switchSide("put")}><span className="earn-direction-title">Buy BTC lower</span><span>Lock test USDC · cash-secured put</span><b aria-hidden="true">{side === "put" ? "Selected" : "Select"}</b></button>
      <button aria-pressed={side === "call"} onClick={() => switchSide("call")}><span className="earn-direction-title">Sell BTC higher</span><span>Lock test BTC · covered call</span><b aria-hidden="true">{side === "call" ? "Selected" : "Select"}</b></button>
    </div>
    {selectionNote && <p className="earn-notice" role="status">{selectionNote}</p>}
    {market && marketFull(market.limits) && <p className="earn-notice" role="status" data-testid="earn-full-notice">{marketFullText(now)} <Link className="link" href="/positions">See your positions</Link></p>}
    {beta?.state === "closed" && <p className="earn-notice">New beta positions are closed for now. Open positions still settle in <Link className="link" href="/positions">Portfolio</Link>.</p>}
    {beta?.state === "eligible" && beta.limits && <p className="earn-notice">Beta allowance: up to {fmtBtc(beta.limits.maxQtyBtc)} BTC per position, {beta.limits.maxOpen} open at a time. Your entered amount is preserved.</p>}
    {beta && (beta.service.pyth === "down" || beta.service.settlement === "late") && <p className="earn-notice">{beta.service.pyth === "down" ? "Pyth is unavailable; settlement will wait for verifiable prices. " : ""}{beta.service.settlement === "late" ? "Settlement is delayed; check Portfolio for your position." : ""}</p>}
    <div className="earn-workspace">
      <section className="earn-market" aria-label="Choose a price and expiry">
        <div className="earn-board-heading"><div><span className="label">01 / Pick your price & date</span><h2>{side === "put" ? "Where would you buy?" : "Where would you sell?"}</h2></div><span className="earn-test-label">GIWA Sepolia · Test tokens only</span></div>
        <p className="earn-board-caption">Estimated premium for <strong className="num">{size || "—"} BTC</strong>. Select a price to see your two outcomes.</p>
        {market ? <RateBoard market={market} side={side} now={now} selected={sel} onSelect={choose} size={size} onExpiryChange={expiry => setSel({expiry, strike: sel?.strike ?? market[side].strikes[0]})} /> : <div className="sheet p-8 text-ink-500">{error ? `Market unavailable (${error}). Retrying automatically.` : "Loading prices and premiums…"}</div>}
        {error && market && <p className="earn-notice">The market refresh failed. These are the last available estimates; a fresh maker quote is required to trade.</p>}

      </section>
      <aside ref={ticketRef} className="earn-ticket-anchor" aria-label="Your Earn position">
        {market && sel ? <Ticket market={market} side={side} expiry={sel.expiry} strike={sel.strike} now={now} size={size} onSizeChange={setSize} maxSize={betaCap} /> : <div className="sheet p-6 text-ink-400">Your position preview will appear here.</div>}
      </aside>
    </div>
        <div className="earn-explainer" id="how"><span className="label">The promise you make</span><p>{side === "put" ? "If BTC finishes below your price, your locked cash buys BTC at that price. Otherwise, the cash returns to you." : "If BTC finishes above your price, your locked BTC is sold at that price. Otherwise, the BTC returns to you."}</p><span>Premium stays yours in both cases. Collateral stays locked until settlement.</span><details><summary>How estimates and settlement work</summary><p>Board premiums are indicative, based on {market?.ivSource === "deribit" ? "Deribit implied volatility" : "the maker’s volatility model"}. Your exact signed maker quote comes before approval and review. Friday positions fix at 08:00 UTC using the first verifiable Pyth price at or after expiry. The keeper settles automatically; you can also settle an expired position in Portfolio. Testnet contracts are unaudited.</p></details></div>
    {market && <TestPosition market={market} now={now} />}
  </div>;
}
