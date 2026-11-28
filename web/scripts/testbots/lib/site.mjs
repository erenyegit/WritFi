// The Writ site, as a writer's browser uses it: Sign-In with Ethereum on Early
// access for the session, then the market and the quote routes. Each wallet has
// its own cookies, kept on disk so a restart does not sign everyone in again.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { createSiweMessage } from "viem/siwe";

import { CHAIN_ID } from "./chain.mjs";
import { atomicWrite } from "./pending.mjs";

/** The site's own words (web/lib/early/client.ts), so a bot's sign-in reads like anyone's. */
const STATEMENT = "Sign in to Writ Fi early access. This is free and sends no transaction.";

/** A refusal from the site, with its HTTP status and the `code` its routes send. */
export class SiteError extends Error {
  constructor(message, status, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Requests on one route are spaced out across all wallets: the site allows 60 a
 * minute per address on its quote routes, and every bot shares this machine's.
 */
function pacer(minGapMs) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + minGapMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  };
}

export function createSite({ base, stateDir }) {
  const url = new URL(base);
  const origin = url.origin;
  const host = url.host;
  const file = path.join(stateDir, "sessions.json");
  let jars = {};
  try {
    jars = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  } catch {
    // Unreadable sessions only mean signing in again.
    jars = {};
  }
  const save = () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(jars, null, 2));
  };
  // The quote and the trade-count routes allow 60 and 30 a minute per address; every bot shares this machine's.
  const paced = { rfq: pacer(1_300), signin: pacer(1_500), trades: pacer(2_100), other: pacer(150) };

  async function call(pathname, { wallet, method = "GET", body, pace = "other" } = {}) {
    await paced[pace]();
    const jar = wallet ? (jars[wallet.toLowerCase()] ??= { cookies: {} }) : null;
    const headers = { accept: "application/json", "user-agent": "writ-testbots/1 (internal test wallets)" };
    if (jar && Object.keys(jar.cookies).length) {
      headers.cookie = Object.entries(jar.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    }
    if (body) {
      headers["content-type"] = "application/json";
      headers.origin = origin;
    }
    const res = await fetch(origin + pathname, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
    if (jar) {
      let changed = false;
      for (const c of res.headers.getSetCookie?.() ?? []) {
        const [pair, ...attrs] = c.split(";");
        const i = pair.indexOf("=");
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        const gone = value === "" || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a));
        if (gone) delete jar.cookies[name];
        else jar.cookies[name] = value;
        changed = true;
      }
      if (changed) save();
    }
    if (res.status >= 300 && res.status < 400) {
      throw new SiteError(`${origin}${pathname} redirects to ${res.headers.get("location")}: set --site to the address it lands on`, res.status);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // a proxy's HTML error page
    }
    if (!res.ok) {
      throw new SiteError(json?.error ?? `${res.status} ${res.statusText} from ${pathname}`, res.status, json?.code ?? null);
    }
    return json;
  }

  return {
    origin,
    hasSession: (wallet) => !!jars[wallet.toLowerCase()]?.cookies?.writ_early,
    dropSession(wallet) {
      delete jars[wallet.toLowerCase()];
      save();
    },

    /** Sign-In with Ethereum, as the Early access page does. The first one creates the wallet's account. */
    async signIn(account) {
      const { nonce } = await call("/api/early/nonce", { wallet: account.address, pace: "signin" });
      const issuedAt = new Date();
      const message = createSiweMessage({
        domain: host,
        address: account.address,
        statement: STATEMENT,
        uri: origin,
        version: "1",
        chainId: CHAIN_ID,
        nonce,
        issuedAt,
        expirationTime: new Date(issuedAt.getTime() + 10 * 60_000),
      });
      const signature = await account.signMessage({ message });
      await call("/api/early/session", { wallet: account.address, method: "POST", body: { message, signature }, pace: "signin" });
      if (!jars[account.address.toLowerCase()]?.cookies?.writ_early) throw new SiteError("signed in, but the site set no session", 500);
    },

    /** Where the wallet stands in the beta, with its limits when it may be quoted. */
    betaStatus: (wallet) => call("/api/beta/status", { wallet }),

    /** Spot, the listed fixings and strikes, and what the maker can back. */
    market: () => call("/api/market"),

    /**
     * Counts the wallet's positions for Writ Points, as the desk's ticket does
     * after an opening (with its transaction) and Early access when it opens.
     */
    syncTrades: (wallet, tx) =>
      call("/api/early/trades", { wallet, method: "POST", body: tx ? { tx } : {}, pace: "trades" }),

    /** A firm, signed quote for this exact request (the route the desk's ticket uses). */
    rfq: (wallet, { isPut, strikeUsd, qtyBtc, expiry }) =>
      call(
        `/api/rfq?${new URLSearchParams({ writer: wallet, isPut: String(isPut), strike: String(strikeUsd), qty: String(qtyBtc), expiry: String(expiry) })}`,
        { wallet, pace: "rfq" },
      ),
  };
}
