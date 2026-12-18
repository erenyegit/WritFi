import { createHash, randomBytes } from "node:crypto";

import type { XCheck } from "./quests";

/**
 * Sign in with X (OAuth 2.0, authorization code with PKCE), used once to prove
 * which X account a wallet holder controls. The site asks only to read the
 * profile, reads it once (id, username, followers, account age, verified) as
 * the snapshot referrals are scored from, and hands the token straight back to
 * X. One profile read, about $0.01 at X's rates.
 *
 * The like step signs in once more, asking to read likes as well: likes are
 * private on X, and X's list of who liked a post stops at 100 people. X bills
 * that read per post it returns, $0.005 each, and its token goes straight back
 * too.
 *
 * Needs the developer app's OAuth 2.0 client (X_CLIENT_ID, X_CLIENT_SECRET),
 * with this site's /api/early/x/callback registered as a callback URL.
 */

const API = process.env.X_API_URL || "https://api.x.com";
const AUTHORIZE = process.env.X_AUTHORIZE_URL || "https://x.com/i/oauth2/authorize";
/** X requires tweet.read alongside users.read to read the signed-in account. */
const SCOPES = "users.read tweet.read";
const LIKE_SCOPES = `${SCOPES} like.read`;
/**
 * X's smallest page. Every post it returns is billed, even someone else's, and a
 * like just made is at the top, so a check reads no further. Reading 25 and then
 * 100 likes spent about $18 of the first $20 on this one check.
 */
const LIKE_PAGE = 5;

function client() {
  const id = process.env.X_CLIENT_ID;
  const secret = process.env.X_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

export const xConnectReady = () => client() !== null;

/** The X profile as read at sign-in: the snapshot Signal Bonuses are scored from. */
export interface XProfile {
  id: string;
  username: string;
  followers: number;
  /** When the X account was created, ISO; null if X did not say. */
  createdAt: string | null;
  verified: boolean;
}

/** Where X sends the person back; it must match a callback URL registered on the app. */
export const redirectUri = (origin: string) =>
  process.env.X_REDIRECT_URI || new URL("/api/early/x/callback", origin).toString();

export const newState = () => randomBytes(16).toString("base64url");
export const newVerifier = () => randomBytes(32).toString("base64url");
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export function authorizeUrl(
  state: string,
  verifier: string,
  redirect: string,
  check?: XCheck,
) {
  const c = client();
  if (!c) throw new Error("X OAuth is not configured");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: c.id,
    redirect_uri: redirect,
    scope: check ? LIKE_SCOPES : SCOPES,
    state,
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
  });
  return `${AUTHORIZE}?${query}`;
}

/** Trades the code for a token, uses it, then revokes it. */
async function withToken<T>(code: string, verifier: string, redirect: string, use: (token: string) => Promise<T>) {
  const c = client();
  if (!c) throw new Error("X OAuth is not configured");
  const basic = `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString("base64")}`;

  const tokenRes = await fetch(`${API}/2/oauth2/token`, {
    method: "POST",
    headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
      client_id: c.id,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenRes.ok) throw new Error(`X token exchange answered ${tokenRes.status}`);
  const token = ((await tokenRes.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error("X sent no access token");

  try {
    return await use(token);
  } finally {
    // The token is not kept anywhere; revoking it means it cannot be used again.
    await fetch(`${API}/2/oauth2/revoke`, {
      method: "POST",
      headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, token_type_hint: "access_token", client_id: c.id }),
      cache: "no-store",
      signal: AbortSignal.timeout(4_000),
    }).catch(() => undefined);
  }
}

async function readAs<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  // Ids are left out of the message, so logs do not collect them.
  if (!res.ok) {
    throw new Error(`X answered ${res.status} for ${path.split("?")[0].replace(/\d{5,}/g, ":id")}${await problemOf(res)}`);
  }
  return (await res.json()) as T;
}

/**
 * Why X refused, from its problem body: the title, type and reason only (for
 * example "Client Forbidden, client-forbidden, client-not-enrolled"), enough to
 * tell a refusal of the app (access level, credits, scopes) from one about the
 * person's account. The detail is left out: it can name the account or the
 * app's client id.
 */
async function problemOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { title?: unknown; type?: unknown; reason?: unknown } | null;
  const short = (v: unknown) =>
    typeof v === "string" && v
      ? v
          .replace(/^https?:\/\/\S*\/problems\//, "")
          .replace(/[^\w .:-]/g, "")
          .slice(0, 60)
      : null;
  const parts = [short(body?.title), short(body?.type), short(body?.reason)].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Reads who signed in, once. */
export function profileFromCode(code: string, verifier: string, redirect: string): Promise<XProfile> {
  return withToken(code, verifier, redirect, async (token) => {
    const { data } = await readAs<{
      data?: {
        id?: string;
        username?: string;
        created_at?: string;
        verified?: boolean;
        public_metrics?: { followers_count?: number };
      };
    }>(token, "/2/users/me?user.fields=created_at,public_metrics,verified");
    if (!data?.id || !data.username) throw new Error("X did not return the account");
    return {
      id: data.id,
      username: data.username,
      followers: Math.max(0, Math.floor(Number(data.public_metrics?.followers_count) || 0)),
      createdAt: data.created_at && !Number.isNaN(Date.parse(data.created_at)) ? data.created_at : null,
      verified: data.verified === true,
    };
  });
}

/** "other": the person signed in to an X account that is not the expected one. */
export type LikeRead = "yes" | "no" | "other";

/** Whether the account `xId` has liked a post, read from its own newest likes. */
export function likeFromCode(
  code: string,
  verifier: string,
  redirect: string,
  xId: string,
  postId: string,
): Promise<LikeRead> {
  return withToken(code, verifier, redirect, async (token): Promise<LikeRead> => {
    const { data } = await readAs<{ data?: { id?: string } }>(token, "/2/users/me");
    if (!data?.id) throw new Error("X did not return the account");
    if (data.id !== xId) return "other";

    const page = await readAs<{ data?: { id?: string }[] }>(
      token,
      `/2/users/${xId}/liked_tweets?max_results=${LIKE_PAGE}`,
    );
    return page.data?.some((post) => post.id === postId) ? "yes" : "no";
  });
}
