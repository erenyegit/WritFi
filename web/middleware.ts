import { NextResponse, type NextRequest } from "next/server";

import { lastExpiry, WEEK as WEEK_SEC } from "./lib/expiry";
import type { ExpiryRecord, SettlementBook } from "./lib/settlements";
import chainBook from "./preview-settlements.json";

/**
 * PREVIEW ONLY. This file is not part of the Earn change and must not reach
 * main: it puts the preview host behind a password and lends it the live
 * site's public, read-only answers, so the preview needs no keys of its own.
 *
 * - Every path asks for the password first. Without one set, nothing opens.
 *   It is a page rather than HTTP Basic Auth because wallet apps' browsers
 *   often have no Basic Auth prompt.
 * - /api/ping stays open: the container's health check calls it.
 * - Only the GET endpoints below are passed on to writ.fi, without the
 *   visitor's cookies. Everything else under /api answers 404: no sign-in, no
 *   points, no cron.
 * - Nobody can sign in here, so Writ Points shows a made-up account over the
 *   live site's signed-out answer. /early?sample=<name> picks which (SAMPLES).
 * - The Settlement Center shows the contract's own records, read once from the
 *   chain by this page's reader (preview-settlements.json; not refreshed here).
 *   /settlements?sample=<done|settling|waiting|incomplete|unread|none> shows
 *   made-up ones instead, which the page says, and ?sample=real goes back.
 */
const LIVE = "https://writ.fi";
const READS = new Set([
  "/api/market",
  "/api/rfq",
  "/api/wallet-room",
  "/api/test-mode",
  "/api/beta/status",
  "/api/settlement",
  "/api/settlement/due",
  "/api/early/board",
]);

/** Made-up accounts for Writ Points; null is signed out. No real wallet, name or number is in them. */
const member = {
  address: "0xABc4000000000000000000000000000000007e21",
  code: "SAMPLE",
  points: 2335,
  rank: 1204,
  total: 51344,
  x: "sample_account",
  invited: false,
  articleOpened: false,
  gifts: 250,
  trades: { counted: 11, extra: 420 },
  contest: null,
  breakdown: true,
  pending: null,
  done: ["waitlist", "follow_x", "post_x", "like_x", "testnet"],
  referrals: {
    counted: 2,
    joined: 5,
    points: 1065,
    recent: [
      { username: "sample_friend_1", base: 120, audience: 750, verified: 75, total: 945, tier: "25K+", at: "2026-12-20" },
      { username: "sample_friend_2", base: 120, audience: 0, verified: 0, total: 120, tier: null, at: "2026-12-18" },
    ],
  },
};
const alone = { counted: 0, joined: 0, points: 0, recent: [] };
const SAMPLES: Record<string, object | null> = {
  member,
  new: { ...member, points: 100, rank: 30412, x: null, gifts: 0, trades: { counted: 0, extra: 0 }, done: ["waitlist"], referrals: alone },
  out: null,
};
const SAMPLE_COOKIE = "earn_preview_sample";
const sampleOf = (name: string | null | undefined) => (name && Object.hasOwn(SAMPLES, name) ? name : null);

/** Made-up settlement records: [BTC price, positions, seconds to the last settlement], latest first. */
const WEEKS = [
  [50_123.45, 12_480, 1_375],
  [51_870.2, 5_316, 742],
  [48_905.77, 2_204, 388],
  [49_412.08, 918, 214],
  [47_266.3, 540, 171],
  [46_810.94, 312, 133],
  [45_377.61, 128, 96],
] as const;
/** Made-up steps to `settled` at `took` seconds: uneven, as batches are, and the same every time. */
function sampleSteps(expiry: number, first: number, took: number, settled: number): [number, number][] {
  const n = Math.min(30, Math.max(4, Math.round(settled / 60)));
  const wave = (i: number) => (i + 0.38 * Math.sin(i * 2.3)) / n;
  return Array.from({ length: n + 1 }, (_, i): [number, number] => [
    expiry + (i === n ? took : Math.round(first + (took - first) * (i / n))),
    i === n ? settled : Math.max(i + 1, Math.round(settled * wave(i + 0.2))),
  ]);
}
const BOOKS = new Set(["done", "settling", "waiting", "incomplete", "unread", "none"]);
const BOOK_COOKIE = "earn_preview_settlements";
const REAL = "real";
function sampleBook(name: string): SettlementBook {
  const now = Math.floor(Date.now() / 1000);
  const latest = lastExpiry(now);
  const records: ExpiryRecord[] = WEEKS.map(([price, total, took], i) => ({
    expiry: latest - i * WEEK_SEC,
    price: String(Math.round(price * 1e8)),
    total,
    settled: total,
    lastSettledAt: latest - i * WEEK_SEC + took,
    firstTx: "0xsample-first",
    lastTx: "0xsample-last",
    steps: sampleSteps(latest - i * WEEK_SEC, 61, took, total),
  }));
  let asOf = now;
  if (name === "waiting") {
    Object.assign(records[0], { price: null, settled: 0, lastSettledAt: null, firstTx: null, lastTx: null, steps: [] });
    asOf = latest + 25;
  } else if (name === "settling") {
    Object.assign(records[0], { settled: 7_360, lastSettledAt: latest + 806, steps: sampleSteps(latest, 61, 806, 7_360) });
    asOf = latest + 812;
  } else if (name === "incomplete") {
    Object.assign(records[0], { total: null });
  } else if (name === "unread") {
    records.shift();
  } else if (name === "none") {
    Object.assign(records[0], { price: null, total: 0, settled: 0, lastSettledAt: null, firstTx: null, lastTx: null, steps: [] });
  }
  return { asOf, records, sample: true };
}

const COOKIE = "earn_preview";
const ENTER = "/preview-enter";
const WEEK = 7 * 86_400;
/** Wrong answers allowed per ten minutes, for everyone together. */
const MAX_WRONG = 30;
let wrong = { since: 0, count: 0 };

const QUIET = { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store" };

async function pass(password: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode("earn-v3-preview"));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares without stopping at the first difference. */
function same(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Only a path on this host, so the form cannot send anyone elsewhere. */
const inside = (to: string | null) => (to && /^\/(?![/\\])/.test(to) && !to.startsWith(ENTER) ? to : "/");

const attr = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

function form(to: string, status: number, note = "") {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Writ Earn preview</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f5f7fa;color:#101933}form{width:min(340px,88vw);background:#fff;border:1px solid #dce2eb;border-radius:15px;padding:24px;box-sizing:border-box}h1{font-size:20px;margin:0 0 6px}p{margin:0 0 16px;color:#5c6881;font-size:14px}input,button{font:inherit;width:100%;box-sizing:border-box;border-radius:10px;padding:12px 14px}input{border:1px solid #c8d1e1}button{margin-top:12px;border:0;background:#2147d4;color:#fff;font-weight:600}.e{color:#a3422e}</style><form method="post" action="${ENTER}"><h1>Writ Earn preview</h1><p>Test network, test tokens only.</p>${note ? `<p class="e" role="alert">${note}</p>` : ""}<input type="hidden" name="to" value="${attr(to)}"><input type="password" name="password" aria-label="Password" placeholder="Password" autocomplete="current-password" autofocus required><button>Open preview</button></form></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", ...QUIET } },
  );
}

/** Next refuses a relative Location from middleware, and the host seen here is the container's own. */
const goTo = (to: string, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${attr(to)}"><title>Opening…</title>`, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...QUIET, ...headers },
  });

export async function middleware(req: NextRequest) {
  // The container's health check: "the server is up", nothing else.
  if (req.nextUrl.pathname === "/api/ping") return NextResponse.next();
  const password = process.env.EARN_PREVIEW_PASSWORD;
  if (!password || password.length < 8) return new Response("The preview has no password yet.", { status: 503, headers: QUIET });
  const { pathname, search } = req.nextUrl;
  const key = await pass(password);

  if (pathname === ENTER) {
    if (req.method !== "POST") return goTo("/");
    const now = Date.now();
    if (now - wrong.since > 600_000) wrong = { since: now, count: 0 };
    if (wrong.count >= MAX_WRONG) return form("/", 429, "Too many attempts. Try again in ten minutes.");
    const data = await req.formData().catch(() => null);
    const to = inside(String(data?.get("to") ?? "/"));
    if (!same(await pass(String(data?.get("password") ?? "") || " "), key)) {
      wrong.count++;
      return form(to, 401, "That password did not work.");
    }
    const secure = req.headers.get("x-forwarded-proto") === "https" ? "; Secure" : "";
    return goTo(to, { "Set-Cookie": `${COOKIE}=${key}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK}${secure}` });
  }

  if (!same(req.cookies.get(COOKIE)?.value ?? "", key)) {
    if (pathname.startsWith("/api/") || pathname.startsWith("/_next/")) return new Response("Locked", { status: 401, headers: QUIET });
    return form(inside(pathname + search), 401);
  }

  if (pathname === "/api/early/me" && req.method === "GET") {
    const live = await fetch(`${LIVE}/api/early/me`, { headers: { Accept: "application/json" }, cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!live) return Response.json({ error: "The live site did not answer." }, { status: 502, headers: QUIET });
    const name = sampleOf(req.cookies.get(SAMPLE_COOKIE)?.value) ?? "member";
    return Response.json({ ...live, account: SAMPLES[name] }, { headers: QUIET });
  }

  if (pathname === "/api/settlements" && req.method === "GET") {
    const name = req.cookies.get(BOOK_COOKIE)?.value ?? "";
    return Response.json(BOOKS.has(name) ? sampleBook(name) : chainBook, { headers: QUIET });
  }

  if (pathname.startsWith("/api/")) {
    if (req.method !== "GET" || !READS.has(pathname)) {
      return Response.json({ error: "Not part of this preview." }, { status: 404, headers: QUIET });
    }
    try {
      const live = await fetch(LIVE + pathname + search, { headers: { Accept: "application/json" }, cache: "no-store" });
      return new Response(await live.text(), {
        status: live.status,
        headers: { "Content-Type": live.headers.get("content-type") ?? "application/json", ...QUIET },
      });
    } catch {
      return Response.json({ error: "The live site did not answer." }, { status: 502, headers: QUIET });
    }
  }

  const res = NextResponse.next();
  res.headers.set("X-Robots-Tag", QUIET["X-Robots-Tag"]);
  const sample = pathname === "/early" ? sampleOf(req.nextUrl.searchParams.get("sample")) : null;
  if (sample) res.headers.append("Set-Cookie", `${SAMPLE_COOKIE}=${sample}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK}`);
  const book = pathname === "/settlements" ? req.nextUrl.searchParams.get("sample") : null;
  if (book && (book === REAL || BOOKS.has(book))) res.headers.append("Set-Cookie", `${BOOK_COOKIE}=${book}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK}`);
  return res;
}
