/**
 * A second RPC for the keeper, for when the first one refuses.
 *
 * On 4 December 2026 the public Flashblocks endpoint answered every keeper run
 * from 08:02 to 10:48 UTC with `-32016 over rate limit`, so the Friday fixing
 * waited 90 minutes for a user to settle it by hand. viem does not retry that
 * code, but its fallback transport does move on to the next endpoint, which
 * here is GIWA's standard RPC: same chain, a separate endpoint.
 *
 * A fallback can also send a transaction the first endpoint already took and
 * only failed to confirm (sendSigned below).
 *
 * Only viem imports on purpose: the tests run this file directly.
 */

import {
  BaseError,
  fallback,
  http,
  keccak256,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";

/** GIWA Sepolia's standard (non-Flashblocks) endpoint. */
export const STANDARD_RPC = "https://sepolia-rpc.giwa.io";

/**
 * The endpoints to try, in order, without repeats. `extra` is RPC_FALLBACK_URL:
 * a comma-separated list, or "none" for no fallback. When it is unset or empty
 * and the first endpoint is one of GIWA's public hosts, the standard endpoint
 * follows it; a local fork or any other chain gets no fallback it did not ask
 * for.
 */
export function rpcUrls(primary: string, extra?: string): string[] {
  let more: string[];
  if (!extra?.trim()) {
    let giwa = false;
    try {
      giwa = new URL(primary).hostname.endsWith(".giwa.io");
    } catch {}
    more = giwa ? [STANDARD_RPC] : [];
  } else if (extra.trim().toLowerCase() === "none") {
    more = [];
  } else {
    more = extra.split(",").map((u) => u.trim()).filter(Boolean);
  }
  return [...new Set([primary, ...more])];
}

/** One endpoint as a plain http transport; more than one in order, each tried when the one before fails. */
export function rpcTransport(urls: string[], opts: { timeout: number; fetchOptions?: RequestInit }): Transport {
  const [first, ...rest] = urls.map((u) => http(u, opts));
  return rest.length === 0 ? first : fallback([first, ...rest]);
}

/**
 * One line for /api/health and the alert: viem's short message plus what the
 * endpoint said. Without the second half a rate limit read only as
 * "RPC Request failed.", and the cause had to be dug out of the server log.
 * /api/health is public, so what the endpoint said is cut to 120 characters
 * and any URL in it (an RPC key can sit in one) is left out.
 */
export function errorLine(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const head = (err instanceof BaseError ? err.shortMessage : "") || err.message.split("\n")[0];
  const details = (err instanceof BaseError ? (err.details?.split("\n")[0] ?? "") : "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .slice(0, 120);
  return details && !head.includes(details) ? `${head} (${details})` : head;
}

/**
 * Sends one transaction, signed once, and returns its hash.
 *
 * When the first endpoint takes the transaction and its answer is lost (the
 * connection drops, or it answers after the timeout), the fallback sends the
 * same signed bytes again. That cannot make a second transaction, but the
 * second endpoint then answers "nonce too low" or "already known", and a plain
 * writeContract reports a transaction that went through as failed. The hash is
 * known before sending, so a failed send is first looked up by that hash for
 * `lookForMs`; only a transaction no endpoint has seen is a failure.
 */
export async function sendSigned(
  wallet: WalletClient<Transport, Chain, Account>,
  reader: Pick<PublicClient, "getTransaction">,
  tx: { to: Hex; data: Hex },
  { lookForMs = 15_000 } = {},
): Promise<Hex> {
  const request = await wallet.prepareTransactionRequest({ ...tx, account: wallet.account, chain: wallet.chain });
  const serializedTransaction = await wallet.signTransaction(request);
  const hash = keccak256(serializedTransaction);
  try {
    await wallet.sendRawTransaction({ serializedTransaction });
    return hash;
  } catch (err) {
    if (await seen(reader, hash, lookForMs)) return hash;
    throw err;
  }
}

async function seen(reader: Pick<PublicClient, "getTransaction">, hash: Hex, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      await reader.getTransaction({ hash });
      return true;
    } catch {}
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, Math.min(1_000, Math.max(50, ms / 5))));
  }
}
