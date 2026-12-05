/**
 * The X sign-in kept for a wallet, so its X account is linked once and the
 * steps that read likes (likes are private on X) do not send the person back
 * to X each time.
 *
 * - What is kept: the OAuth 2.0 token X gave at Sign in with X, read-only
 *   (users.read tweet.read like.read offline.access), with its refresh token.
 *   Never shown to the page or put in the export.
 * - Sealed with AES-256-GCM under a key derived from SESSION_SECRET
 *   (session.ts), so a copy of the database alone does not reveal them.
 *   Changing SESSION_SECRET only means everyone signs in to X once more.
 * - A token X no longer accepts (revoked by the person in X's settings,
 *   expired, or refused at refresh) is dropped, and the next check signs in to
 *   X again, which keeps a new one.
 *
 * No runtime imports beyond node:crypto on purpose: the tests run this file
 * directly, on PGlite.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/** Part of lib/early/db.ts's schema. Creating it is a write to the production database, once (if not exists). */
export const X_TOKEN_SCHEMA = [
  `create table if not exists early_x_tokens (
    address     text primary key references early_users (address),
    x_id        text not null,
    access      text not null,
    refresh     text,
    expires_at  timestamptz not null,
    updated_at  timestamptz not null default now()
  )`,
];

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;
type Tx = <T>(fn: (q: Q) => Promise<T>) => Promise<T>;

/** A token pair as X hands it out. */
export interface XTokens {
  access: string;
  refresh: string | null;
  expiresAt: Date;
}

/**
 * An error's message for the logs, with anything shaped like a token taken out
 * (a run of 32+ token characters; post and account ids are cut to ":id" where
 * paths are logged). Nothing on the X sign-in path puts a token in a message;
 * this is the second line of defence. Anything thrown that is not an Error is
 * not printed at all.
 */
export function safeMessage(err: unknown): string {
  if (!(err instanceof Error)) return `(${typeof err} thrown)`;
  return err.message.replace(/[A-Za-z0-9._~+/-]{32,}={0,2}/g, "<redacted>").slice(0, 300);
}

/** X refused a refresh token (revoked, expired or already used): sign in again. */
export class XTokenGone extends Error {}

const ALG = "aes-256-gcm";

/**
 * The sealing key, from SESSION_SECRET (session.ts passes it; production
 * refuses to run without one of 32+ characters). Another secret gives another
 * key, under which the kept sign-ins no longer open: they are dropped, and each
 * wallet signs in to X once more.
 */
export const xTokenKeyFrom = (secret: string) => Buffer.from(hkdfSync("sha256", secret, "writ-early", "x-token-v1", 32));

/** iv.tag.ciphertext, base64url. */
export function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv(ALG, key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

/** The sealed text back, or null when it does not open under this key (tampered, or another secret). */
export function unseal(key: Buffer, sealed: string): string | null {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  if (!iv || !tag || !body || iv.length !== 12 || tag.length !== 16) return null;
  try {
    const d = createDecipheriv(ALG, key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Keeps the wallet's X sign-in, replacing any earlier one. */
export async function keepXTokens(q: Q, key: Buffer, address: string, xId: string, t: XTokens) {
  await q(
    `insert into early_x_tokens (address, x_id, access, refresh, expires_at)
     values ($1, $2, $3, $4, $5)
     on conflict (address) do update
       set x_id = excluded.x_id, access = excluded.access, refresh = excluded.refresh,
           expires_at = excluded.expires_at, updated_at = now()`,
    [address, xId, seal(key, t.access), t.refresh ? seal(key, t.refresh) : null, t.expiresAt.toISOString()],
  );
}

export async function dropXTokens(q: Q, address: string) {
  await q(`delete from early_x_tokens where address = $1`, [address]);
}

export const hasXTokens = async (q: Q, address: string, xId: string) =>
  (await q(`select 1 from early_x_tokens where address = $1 and x_id = $2`, [address, xId])).length > 0;

/** Refreshed this long before X's expiry, so a token never runs out in the middle of a check. */
const MARGIN_MS = 60_000;

type Row = { x_id: string; access: string; refresh: string | null; expires_at: Date | string };

/**
 * An access token X still takes for the wallet's linked account `xId`, or null
 * when there is none to use: never kept, kept for another account, sealed
 * under another secret, or refused at refresh. In those cases the row is
 * dropped. An expired token is refreshed in a transaction holding the row, so
 * two checks at once (two tabs) do not spend X's one-time refresh token twice.
 */
export async function xAccessFor(
  tx: Tx,
  key: Buffer,
  address: string,
  xId: string,
  refresh: (refreshToken: string) => Promise<XTokens>,
  now: () => number = Date.now,
): Promise<string | null> {
  return tx(async (q) => {
    const [row] = await q<Row>(
      `select x_id, access, refresh, expires_at from early_x_tokens where address = $1 for update`,
      [address],
    );
    if (!row) return null;
    const access = row.x_id === xId ? unseal(key, row.access) : null;
    if (access === null) {
      await dropXTokens(q, address);
      return null;
    }
    if (new Date(row.expires_at).getTime() - MARGIN_MS > now()) return access;

    const refreshToken = row.refresh ? unseal(key, row.refresh) : null;
    if (!refreshToken) {
      await dropXTokens(q, address);
      return null;
    }
    let fresh: XTokens;
    try {
      fresh = await refresh(refreshToken);
    } catch (err) {
      if (!(err instanceof XTokenGone)) throw err;
      await dropXTokens(q, address);
      return null;
    }
    // X rotates the refresh token; one it leaves out keeps the old one usable.
    await keepXTokens(q, key, address, xId, { ...fresh, refresh: fresh.refresh ?? refreshToken });
    return fresh.access;
  });
}
