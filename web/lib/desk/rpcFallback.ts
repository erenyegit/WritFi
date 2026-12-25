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
 * only failed to confirm (sendSigned below), and a node can answer with a
 * transaction count that does not have the keeper's last send yet (Nonces).
 *
 * Only viem imports on purpose: the tests run this file directly.
 */

import {
  BaseError,
  NonceTooLowError,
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
  tx: { to: Hex; data: Hex; nonce?: number },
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

/**
 * The keeper's nonces, kept in this process between its sends.
 *
 * Each send used to take its nonce from the node's pending transaction count.
 * On 8 December 2026 at 19:40 UTC a keeper run settled one expiry with nonce
 * 337 and sent the next expiry's settlement straight after. The node it asked
 * had not counted the first yet and gave 337 again, so the second was refused
 * as "nonce too low" and waited for the next run, two minutes later. A Friday
 * fixing sends several batches in a row, each a chance for the same race.
 *
 * So the next nonce is the higher of the node's pending count and one past the
 * last nonce this process used. A node that still answers lower `staleMs` after
 * that is believed: the transaction it does not count was dropped, and the next
 * send fills its place instead of waiting behind a gap that never closes.
 */
export class Nonces {
  private next: number | undefined;
  private usedAt = 0;
  private readonly staleMs: number;

  constructor(staleMs = 60_000) {
    this.staleMs = staleMs;
  }

  /** The nonce to sign the next transaction with, given the node's pending count. */
  pick(pending: number, nowMs = Date.now()): number {
    if (this.next === undefined || pending >= this.next) return pending;
    if (nowMs - this.usedAt > this.staleMs) {
      this.next = undefined;
      return pending;
    }
    return this.next;
  }

  /** A node took a transaction with this nonce, or said it is used: the next one goes after it. */
  used(nonce: number, nowMs = Date.now()) {
    if (this.next === undefined || nonce + 1 > this.next) this.next = nonce + 1;
    this.usedAt = nowMs;
  }

  /** The last transaction was dropped: the next nonce is the node's again. */
  forget() {
    this.next = undefined;
  }
}

/** The node refused a transaction because its nonce is already used. */
export function nonceTooLow(err: unknown): boolean {
  if (err instanceof BaseError && err.walk((e) => e instanceof NonceTooLowError)) return true;
  const text =
    err instanceof BaseError ? `${err.shortMessage} ${err.details ?? ""}` : err instanceof Error ? err.message : String(err);
  return /nonce too low|nonce has already been used|NONCE_EXPIRED/i.test(text);
}

/**
 * sendSigned with the nonce from `nonces`. A nonce the node says is used (by a
 * send this process did not make, or one it counted before the pending count
 * did) is skipped and the next one tried, `tries` times in all.
 */
export async function sendNext(
  wallet: WalletClient<Transport, Chain, Account>,
  reader: Pick<PublicClient, "getTransaction" | "getTransactionCount">,
  nonces: Nonces,
  tx: { to: Hex; data: Hex },
  { lookForMs = 15_000, tries = 3 } = {},
): Promise<Hex> {
  for (let attempt = 1; ; attempt++) {
    const pending = await reader.getTransactionCount({ address: wallet.account.address, blockTag: "pending" });
    const nonce = nonces.pick(pending);
    try {
      const hash = await sendSigned(wallet, reader, { ...tx, nonce }, { lookForMs });
      nonces.used(nonce);
      return hash;
    } catch (err) {
      if (!nonceTooLow(err) || attempt >= tries) throw err;
      nonces.used(nonce);
    }
  }
}
