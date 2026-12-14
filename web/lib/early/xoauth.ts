import { createHash, randomBytes } from "node:crypto";

import { XTokenGone, type XTokens } from "./xtokens";

export { safeMessage } from "./xtokens";

/**
 * Sign in with X (OAuth 2.0, authorization code with PKCE), done once per
 * wallet: it proves which X account the wallet holder controls, reads the
 * profile once (id, username, followers, account age, verified) as the
 * snapshot referrals are scored from, and is allowed to read that account's
 * likes. Likes are private on X, and X's list of who liked a post stops at 100
 * people, so the steps that need a like read it from the person's own side.
 *
 * The sign-in is kept (xtokens.ts, sealed) with offline.access, so later like
 * checks use it, refreshing it when it runs out, instead of sending the person
 * back to X for every step. A token X no longer takes is dropped and the next
 * check signs in again. X bills a profile read about $0.01 and a likes read per
 * post it returns, $0.005 each.
 *
 * Needs the developer app's OAuth 2.0 client (X_CLIENT_ID, X_CLIENT_SECRET),
 * with this site's /api/early/x/callback registered as a callback URL.
 */

const API = process.env.X_API_URL || "https://api.x.com";
const AUTHORIZE = process.env.X_AUTHORIZE_URL || "https://x.com/i/oauth2/authorize";
/**
 * Read-only: X requires tweet.read alongside users.read to read the signed-in
 * account, like.read reads its likes, offline.access gives the refresh token
 * that lets the sign-in be kept. One set for linking and for every check, so a
 * kept sign-in serves them all.
 */
const SCOPES = "users.read tweet.read like.read offline.access";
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

export function authorizeUrl(state: string, verifier: string, redirect: string) {
  const c = client();
  if (!c) throw new Error("X OAuth is not configured");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: c.id,
    redirect_uri: redirect,
    scope: SCOPES,
    state,
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
  });
  return `${AUTHORIZE}?${query}`;
}

const basicAuth = (c: { id: string; secret: string }) =>
  `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString("base64")}`;

/** One call to X's token endpoint: a code traded, or a refresh token spent. */
async function tokenCall(body: Record<string, string>): Promise<XTokens> {
  const c = client();
  if (!c) throw new Error("X OAuth is not configured");
  const res = await fetch(`${API}/2/oauth2/token`, {
    method: "POST",
    headers: { authorization: basicAuth(c), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...body, client_id: c.id }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  // A refused refresh token (revoked, expired or already used) means signing in again.
  if (body.grant_type === "refresh_token" && (res.status === 400 || res.status === 401)) {
    throw new XTokenGone(`X refused the refresh token (${res.status})`);
  }
  if (!res.ok) throw new Error(`X token ${body.grant_type} answered ${res.status}`);
  const t = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!t.access_token) throw new Error("X sent no access token");
  // X's tokens last two hours; without a lifetime, take the short side.
  const life = Number(t.expires_in) > 0 ? Number(t.expires_in) : 3600;
  return { access: t.access_token, refresh: t.refresh_token ?? null, expiresAt: new Date(Date.now() + life * 1000) };
}

/** Trades the code X sent back for the sign-in's tokens. */
export const exchangeCode = (code: string, verifier: string, redirect: string) =>
  tokenCall({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });

/** Spends a refresh token for new tokens (X rotates the refresh token too). */
export const refreshXTokens = (refreshToken: string) =>
  tokenCall({ grant_type: "refresh_token", refresh_token: refreshToken });

/** Hands a token back to X, for a sign-in that is not kept. Best effort. */
export async function revokeToken(token: string) {
  const c = client();
  if (!c) return;
  await fetch(`${API}/2/oauth2/revoke`, {
    method: "POST",
    headers: { authorization: basicAuth(c), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, token_type_hint: "access_token", client_id: c.id }),
    cache: "no-store",
    signal: AbortSignal.timeout(4_000),
  }).catch(() => undefined);
}

/** X no longer takes this access token (401): drop it and sign in again. */
export class XTokenRejected extends Error {}

async function readAs<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  // Ids are left out of the message, so logs do not collect them.
  if (res.status === 401) throw new XTokenRejected(`X no longer takes this sign-in (401)${await problemOf(res)}`);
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

/** Reads who signed in: the profile snapshot, at linking. */
export async function readProfile(token: string): Promise<XProfile> {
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
}

/** The id of the account a fresh sign-in belongs to. */
export async function readAccountId(token: string): Promise<string> {
  const { data } = await readAs<{ data?: { id?: string } }>(token, "/2/users/me");
  if (!data?.id) throw new Error("X did not return the account");
  return data.id;
}

/** "other": the person signed in to an X account that is not the expected one. */
export type LikeRead = "yes" | "no" | "other";

/** Whether the account `xId` has liked a post, read from its own newest likes with its own sign-in. */
export async function likedBy(token: string, xId: string, postId: string): Promise<boolean> {
  const page = await readAs<{ data?: { id?: string }[] }>(token, `/2/users/${xId}/liked_tweets?max_results=${LIKE_PAGE}`);
  return page.data?.some((post) => post.id === postId) ?? false;
}
