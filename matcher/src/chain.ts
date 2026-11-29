import {
  createPublicClient,
  decodeErrorResult,
  encodeFunctionData,
  http,
  keccak256,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { clearingAbi } from "../shared/abi.ts";
import { CHAIN_ID, type Address, type Hex, type Order } from "../shared/orders.ts";
import type { Config } from "./config.ts";

export const giwa = {
  id: CHAIN_ID,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
} as const;

export interface SeriesInfo {
  id: number;
  expiry: number;
  strike: number;
  isCall: boolean;
  state: number;
  collateralPerLot: bigint;
  payoffPerLot: bigint;
  price1e8: bigint;
  hasFallback: boolean;
  fallbackPrice1e8: bigint;
  deficit: bigint;
  vaultDraw: bigint;
  minted: bigint;
}

export interface AccountChain {
  balance: bigint;
  locked: bigint;
  epoch: bigint;
  positions: Map<number, bigint>;
  settled: Map<number, boolean>;
  refreshedAt: number;
}

export interface FillLeg {
  maker: Order;
  sig: Hex;
  lots: bigint;
}

/** Thin viem wrapper. All writes go through `signFill` + `broadcast`. */
export class Chain {
  readonly client: PublicClient;
  readonly filler: PrivateKeyAccount;
  readonly clearing: Address;
  private nonce: number | null = null;

  constructor(cfg: Config) {
    this.client = createPublicClient({ chain: giwa as any, transport: http(cfg.rpcUrl, { batch: true }) }) as PublicClient;
    this.filler = privateKeyToAccount(cfg.fillerKey);
    this.clearing = cfg.clearing;
  }

  async seriesCount(): Promise<number> {
    return Number(await this.client.readContract({ address: this.clearing, abi: clearingAbi, functionName: "seriesCount" }));
  }

  async getSeries(id: number): Promise<SeriesInfo> {
    const s = (await this.client.readContract({
      address: this.clearing,
      abi: clearingAbi,
      functionName: "getSeries",
      args: [BigInt(id)],
    })) as any;
    return {
      id,
      expiry: Number(s.expiry),
      strike: Number(s.strike),
      isCall: s.isCall,
      state: Number(s.state),
      collateralPerLot: BigInt(s.collateralPerLot),
      payoffPerLot: BigInt(s.payoffPerLot),
      price1e8: BigInt(s.price1e8),
      hasFallback: Boolean(s.hasFallback),
      fallbackPrice1e8: BigInt(s.fallbackPrice1e8),
      deficit: BigInt(s.deficit),
      vaultDraw: BigInt(s.vaultDraw),
      minted: BigInt(s.minted),
    };
  }

  async readAccount(account: Address, seriesIds: number[]): Promise<AccountChain> {
    const c = { address: this.clearing, abi: clearingAbi } as const;
    const [balance, locked, epoch, ...rest] = await Promise.all([
      this.client.readContract({ ...c, functionName: "balance", args: [account] }),
      this.client.readContract({ ...c, functionName: "locked", args: [account] }),
      this.client.readContract({ ...c, functionName: "epoch", args: [account] }),
      ...seriesIds.flatMap((id) => [
        this.client.readContract({ ...c, functionName: "position", args: [BigInt(id), account] }),
        this.client.readContract({ ...c, functionName: "accountSettled", args: [BigInt(id), account] }),
      ]),
    ]);
    const positions = new Map<number, bigint>();
    const settled = new Map<number, boolean>();
    seriesIds.forEach((id, i) => {
      positions.set(id, BigInt(rest[2 * i] as bigint));
      settled.set(id, Boolean(rest[2 * i + 1]));
    });
    return {
      balance: BigInt(balance as bigint),
      locked: BigInt(locked as bigint),
      epoch: BigInt(epoch as bigint),
      positions,
      settled,
      refreshedAt: Date.now(),
    };
  }

  async session(account: Address, key: Address): Promise<{ expiry: number; revoked: boolean }> {
    const r = (await this.client.readContract({
      address: this.clearing,
      abi: clearingAbi,
      functionName: "sessions",
      args: [account, key],
    })) as readonly [bigint, boolean];
    return { expiry: Number(r[0]), revoked: r[1] };
  }

  /** The contract's own record of an order: bound hash, filled lots, closed flag. Throws on RPC failure. */
  async orderStateOf(account: Address, nonce: bigint): Promise<{ hash: Hex; filled: bigint; closed: boolean }> {
    try {
      const r = (await this.client.readContract({ address: this.clearing, abi: clearingAbi, functionName: "orderState", args: [account, nonce] })) as readonly [Hex, bigint, boolean];
      return { hash: r[0], filled: BigInt(r[1]), closed: r[2] };
    } catch (err) {
      throw new TransportError("orderState", err);
    }
  }

  async orderClosed(account: Address, nonce: bigint): Promise<boolean> {
    const r = (await this.client.readContract({
      address: this.clearing,
      abi: clearingAbi,
      functionName: "orderState",
      args: [account, nonce],
    })) as readonly [Hex, bigint, boolean];
    return r[2];
  }

  fillCalldata(taker: Order, takerSig: Hex, legs: FillLeg[]): Hex {
    return encodeFunctionData({
      abi: clearingAbi,
      functionName: "fill",
      args: [taker as any, takerSig, legs.map((l) => ({ maker: l.maker, sig: l.sig, lots: l.lots })) as any],
    });
  }

  /**
   * Dry-run a fill; returns the decoded revert name and args, or null when it
   * would succeed. A transport failure is not a revert: it throws TransportError
   * so the caller retries instead of giving the fill up.
   */
  async simulate(data: Hex): Promise<{ name: string; args: readonly unknown[] } | null> {
    try {
      await this.client.call({ account: this.filler.address, to: this.clearing, data });
      return null;
    } catch (err: any) {
      // Only a contract revert is an answer. Anything else (network, a node error,
      // a rate limit) is retried, never read as a reason to give the fill up.
      if (isRevertError(err)) return decodeRevert(err);
      throw new TransportError("simulate", err);
    }
  }

  async nextNonce(): Promise<number> {
    if (this.nonce == null) {
      this.nonce = await this.client.getTransactionCount({ address: this.filler.address, blockTag: "pending" });
    }
    return this.nonce;
  }

  resetNonce() {
    this.nonce = null;
  }

  /**
   * Sign a fill transaction without sending it. With `replace`, sign the same
   * calldata again for an existing nonce at bumped fees (a replacement).
   */
  async signFill(data: Hex, replace?: { nonce: number; feeBump: bigint }): Promise<{ raw: Hex; hash: Hex; nonce: number }> {
    const nonce = replace ? replace.nonce : await this.nextNonce();
    const est = await this.client.estimateFeesPerGas().catch(() => null);
    const bump = replace?.feeBump ?? 1n;
    const fees = est ? { maxFeePerGas: est.maxFeePerGas * bump, maxPriorityFeePerGas: (est.maxPriorityFeePerGas ?? 1_000_000n) * bump } : null;
    const gas = await this.client
      .estimateGas({ account: this.filler.address, to: this.clearing, data })
      .then((g) => (g * 13n) / 10n)
      .catch(() => 3_000_000n);
    const raw = await this.filler.signTransaction({
      chainId: CHAIN_ID,
      type: "eip1559",
      to: this.clearing,
      data,
      nonce,
      gas,
      maxFeePerGas: fees?.maxFeePerGas ?? 2_000_000_000n * bump,
      maxPriorityFeePerGas: fees?.maxPriorityFeePerGas ?? 1_000_000n * bump,
    });
    if (!replace) this.nonce = nonce + 1;
    return { raw, hash: keccak256(raw), nonce };
  }

  /**
   * Send signed bytes. "sent" and "known" mean the node has them; "unknown"
   * means the request may or may not have reached the node (lost response,
   * timeout); "rejected" means the node refused the transaction as invalid, so
   * it is not in the mempool. Only "rejected" lets a caller give the fill up.
   */
  async broadcast(raw: Hex): Promise<{ outcome: "sent" | "known" | "unknown" | "rejected"; message?: string }> {
    try {
      await this.client.request({ method: "eth_sendRawTransaction", params: [raw] } as any, { retryCount: 0 });
      return { outcome: "sent" };
    } catch (err: any) {
      const msg = String(err?.details ?? err?.shortMessage ?? err?.message ?? err);
      if (/already (known|imported|exists)|known transaction/i.test(msg)) return { outcome: "known", message: msg };
      if (isTransportError(err)) return { outcome: "unknown", message: msg };
      // "nonce too low" can mean this very transaction already landed: keep tracking it.
      if (/nonce too low/i.test(msg)) return { outcome: "unknown", message: msg };
      if (/insufficient funds|intrinsic gas|invalid sender|exceeds block gas limit|fee cap|max fee per gas|underpriced|invalid transaction|chain id/i.test(msg))
        return { outcome: "rejected", message: msg };
      return { outcome: "unknown", message: msg };
    }
  }

  /**
   * A receipt, or `null` only when the node says it does not know a mined
   * transaction with this hash. Every other failure throws TransportError, so a
   * node error can never look like "not mined" to the drop check.
   */
  async receipt(hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint; logs: any[] } | null> {
    try {
      const r = await this.client.getTransactionReceipt({ hash });
      return { status: r.status, blockNumber: r.blockNumber, logs: r.logs as any[] };
    } catch (err: any) {
      if (err?.name === "TransactionReceiptNotFoundError") return null;
      throw new TransportError("receipt", err);
    }
  }

  /** Does the node still know this transaction (pending or mined)? Throws on RPC failure. */
  async txKnown(hash: Hex): Promise<boolean> {
    try {
      await this.client.getTransaction({ hash });
      return true;
    } catch (err: any) {
      if (err?.name === "TransactionNotFoundError") return false;
      throw new TransportError("getTransaction", err);
    }
  }

  async confirmedNonce(): Promise<number> {
    return this.client.getTransactionCount({ address: this.filler.address, blockTag: "latest" });
  }
}

export class TransportError extends Error {
  constructor(what: string, cause: unknown) {
    super(`${what}: RPC unreachable or response lost`);
    this.name = "TransportError";
    (this as any).cause = cause;
  }
}

/** Did the chain answer "this call reverts" (as opposed to the RPC failing)? */
export function isRevertError(err: any): boolean {
  for (let e = err, i = 0; e && i < 8; e = e.cause, i++) {
    const name = String(e?.name ?? "");
    if (name === "ExecutionRevertedError" || name === "ContractFunctionRevertedError") return true;
    const data = e?.data?.data ?? e?.data;
    if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) return true;
    if (e?.code === 3) return true;
    if (/execution reverted|reverted with|revert/i.test(String(e?.details ?? e?.shortMessage ?? e?.message ?? ""))) return true;
  }
  return false;
}

/** Did the RPC fail to answer (network, timeout, HTTP error) rather than the chain say no? */
export function isTransportError(err: any): boolean {
  // Classify by error class and native error codes. Text is only read from
  // non-viem errors (viem messages also carry the RPC URL and request body).
  for (let e = err, i = 0; e && i < 8; e = e.cause, i++) {
    const name = String(e?.name ?? "");
    if (name === "TransportError" || name === "HttpRequestError" || name === "TimeoutError" || name === "WebSocketRequestError" || name === "SocketClosedError")
      return true;
    const code = String(e?.code ?? "");
    if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)$/.test(code)) return true;
    const isViem = typeof e?.shortMessage === "string" || typeof e?.version === "string";
    if (!isViem && /^(fetch failed|socket hang up|other side closed|terminated)$/i.test(String(e?.message ?? "").trim())) return true;
  }
  return false;
}

export function decodeRevert(err: any): { name: string; args: readonly unknown[] } {
  let e = err;
  for (let i = 0; i < 6 && e; i++) {
    const data = e?.data?.data ?? e?.data;
    if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
      try {
        const d = decodeErrorResult({ abi: clearingAbi, data: data as Hex });
        return { name: d.errorName, args: (d.args ?? []) as readonly unknown[] };
      } catch {
        /* keep looking */
      }
    }
    e = e.cause;
  }
  const m = String(err?.shortMessage ?? err?.message ?? err).match(/reverted with the following signature:\s*(0x[0-9a-f]{8})/i);
  return { name: m ? `unknown(${m[1]})` : "unknown", args: [] };
}

/**
 * An error as one short, publishable line: viem's short message (its full
 * message carries the RPC URL, and a provider key may sit in that URL's
 * path), every URL cut to its origin, no credentials, at most 200 characters.
 * Used for everything /health and the logs show.
 */
export function safeError(err: unknown): string {
  const e = err as any;
  const text = String(e?.shortMessage ?? e?.message ?? e ?? "error").split("\n")[0];
  return text
    .replace(/\b(https?|wss?):\/\/[^\s"'<>]+/g, (u) => {
      try {
        return new URL(u).origin;
      } catch {
        return "(url)";
      }
    })
    .slice(0, 200);
}
