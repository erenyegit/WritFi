import {
  createPublicClient,
  decodeErrorResult,
  encodeFunctionData,
  http,
  keccak256,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { estimateL1Fee } from "viem/op-stack";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { CHAIN_ID, type Address, type Hex, type Order } from "../shared/orders.ts";
import type { Config } from "./config.ts";

/** The OP-stack L2 predeploy that prices the L1 data fee. */
const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";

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

export interface SignedTx {
  raw: Hex;
  hash: Hex;
  nonce: number;
  /** Gas limit and fee cap the transaction was signed with: its worst-case cost is gas x maxFeePerGas. */
  gas: bigint;
  maxFeePerGas: bigint;
}

/**
 * One sending key with its own nonce sequence, for calls to the clearing
 * contract: dry-run from its address, sign (or sign a same-nonce replacement
 * at bumped fees) without sending. The filler and each relayer key are one.
 */
export class Sender {
  readonly account: PrivateKeyAccount;
  private client: PublicClient;
  private to: Address;
  private nonce: number | null = null;

  constructor(client: PublicClient, key: Hex, to: Address) {
    this.client = client;
    this.account = privateKeyToAccount(key);
    this.to = to;
  }

  get address(): Address {
    return this.account.address;
  }

  /**
   * Dry-run a call from this key; returns the decoded revert name and args, or
   * null when it would succeed. A transport failure is not a revert: it throws
   * TransportError so the caller retries instead of giving the call up.
   */
  async simulate(data: Hex): Promise<{ name: string; args: readonly unknown[] } | null> {
    try {
      await this.client.call({ account: this.account.address, to: this.to, data });
      return null;
    } catch (err: any) {
      // Only a contract revert is an answer. Anything else (network, a node error,
      // a rate limit) is retried, never read as a reason to give the call up.
      if (isRevertError(err)) return decodeRevert(err);
      throw new TransportError("simulate", err);
    }
  }

  async nextNonce(): Promise<number> {
    if (this.nonce == null) {
      this.nonce = await this.client.getTransactionCount({ address: this.account.address, blockTag: "pending" });
    }
    return this.nonce;
  }

  resetNonce() {
    this.nonce = null;
  }

  /**
   * Sign a transaction to the clearing contract without sending it. With
   * `replace`, sign the same calldata again for an existing nonce at bumped
   * fees (a replacement). Without a `gasFallback`, a failed gas estimate throws
   * and nothing is signed.
   */
  async sign(data: Hex, opts: { replace?: { nonce: number; feeBump: bigint }; gasFallback?: bigint } = {}): Promise<SignedTx> {
    const replace = opts.replace;
    const nonce = replace ? replace.nonce : await this.nextNonce();
    const est = await this.client.estimateFeesPerGas().catch(() => null);
    const bump = replace?.feeBump ?? 1n;
    const fees = est ? { maxFeePerGas: est.maxFeePerGas * bump, maxPriorityFeePerGas: (est.maxPriorityFeePerGas ?? 1_000_000n) * bump } : null;
    const estimate = this.client.estimateGas({ account: this.account.address, to: this.to, data }).then((g) => (g * 13n) / 10n);
    const gas = opts.gasFallback !== undefined ? await estimate.catch(() => opts.gasFallback!) : await estimate;
    const maxFeePerGas = fees?.maxFeePerGas ?? 2_000_000_000n * bump;
    const raw = await this.account.signTransaction({
      chainId: CHAIN_ID,
      type: "eip1559",
      to: this.to,
      data,
      nonce,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: fees?.maxPriorityFeePerGas ?? 1_000_000n * bump,
    });
    if (!replace) this.nonce = nonce + 1;
    return { raw, hash: keccak256(raw), nonce, gas, maxFeePerGas };
  }

  async confirmedNonce(): Promise<number> {
    return this.client.getTransactionCount({ address: this.account.address, blockTag: "latest" });
  }

  async balance(): Promise<bigint> {
    return this.client.getBalance({ address: this.account.address });
  }
}

/** Thin viem wrapper. All writes go through a Sender's `sign` + `broadcast`. */
export class Chain {
  readonly client: PublicClient;
  readonly filler: PrivateKeyAccount;
  readonly clearing: Address;
  readonly token: Address;
  private fillerSender: Sender;

  constructor(cfg: Config) {
    this.client = createPublicClient({ chain: giwa as any, transport: http(cfg.rpcUrl, { batch: true }) }) as PublicClient;
    this.fillerSender = new Sender(this.client, cfg.fillerKey, cfg.clearing);
    this.filler = this.fillerSender.account;
    this.clearing = cfg.clearing;
    this.token = cfg.token;
  }

  /** Another sending key with its own nonce sequence (the relayer's). */
  sender(key: Hex): Sender {
    return new Sender(this.client, key, this.clearing);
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
    const [balance, locked, epoch, ...rest] = await withReadRetry(() => Promise.all([
      this.client.readContract({ ...c, functionName: "balance", args: [account] }),
      this.client.readContract({ ...c, functionName: "locked", args: [account] }),
      this.client.readContract({ ...c, functionName: "epoch", args: [account] }),
      ...seriesIds.flatMap((id) => [
        this.client.readContract({ ...c, functionName: "position", args: [BigInt(id), account] }),
        this.client.readContract({ ...c, functionName: "accountSettled", args: [BigInt(id), account] }),
      ]),
    ]));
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

  /** The account's order epoch alone (one read, unlike readAccount). Throws TransportError. */
  async epoch(account: Address): Promise<bigint> {
    try {
      return BigInt((await this.client.readContract({ address: this.clearing, abi: clearingAbi, functionName: "epoch", args: [account] })) as bigint);
    } catch (err) {
      throw new TransportError("epoch", err);
    }
  }

  /**
   * The OP-stack L1 data fee a call to the clearing contract would pay now
   * (GasPriceOracle.getL1Fee). 0 where there is no oracle (a local chain) or
   * the read fails: callers keep their own minimum.
   */
  async l1Fee(data: Hex): Promise<bigint> {
    try {
      return await estimateL1Fee(this.client as any, { to: this.clearing, data, chain: giwa, gasPriceOracleAddress: GAS_PRICE_ORACLE } as any);
    } catch {
      return 0n;
    }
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
   * Dry-run a fill from the filler; returns the decoded revert name and args,
   * or null when it would succeed. Throws TransportError on RPC failure.
   */
  async simulate(data: Hex): Promise<{ name: string; args: readonly unknown[] } | null> {
    return this.fillerSender.simulate(data);
  }

  async nextNonce(): Promise<number> {
    return this.fillerSender.nextNonce();
  }

  resetNonce() {
    this.fillerSender.resetNonce();
  }

  /**
   * Sign a fill transaction without sending it. With `replace`, sign the same
   * calldata again for an existing nonce at bumped fees (a replacement).
   */
  async signFill(data: Hex, replace?: { nonce: number; feeBump: bigint }): Promise<{ raw: Hex; hash: Hex; nonce: number }> {
    const t = await this.fillerSender.sign(data, { replace, gasFallback: 3_000_000n });
    return { raw: t.raw, hash: t.hash, nonce: t.nonce };
  }

  /** Has the account's signed action (sponsored grant or revoke) with this nonce been used on chain? Throws TransportError. */
  async actionNonceUsed(account: Address, nonce: bigint): Promise<boolean> {
    try {
      return (await this.client.readContract({ address: this.clearing, abi: clearingAbi, functionName: "actionNonceUsed", args: [account, nonce] })) as boolean;
    } catch (err) {
      throw new TransportError("actionNonceUsed", err);
    }
  }

  /** Seconds until the account may claim the faucet again (0: now). Throws TransportError. */
  async faucetCooldown(account: Address): Promise<number> {
    try {
      return Number(await this.client.readContract({ address: this.token, abi: tokenAbi, functionName: "faucetCooldown", args: [account] }));
    } catch (err) {
      throw new TransportError("faucetCooldown", err);
    }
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
  async receipt(
    hash: Hex,
  ): Promise<{ status: "success" | "reverted"; blockNumber: bigint; logs: any[]; from: Address; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee: bigint } | null> {
    try {
      const r = await this.client.getTransactionReceipt({ hash });
      // OP-stack chains (GIWA) also charge an L1 data fee; viem keeps the raw field.
      const l1 = (r as any).l1Fee;
      const l1Fee = typeof l1 === "bigint" ? l1 : typeof l1 === "string" && /^0x[0-9a-f]+$/i.test(l1) ? BigInt(l1) : 0n;
      return {
        status: r.status,
        blockNumber: r.blockNumber,
        logs: r.logs as any[],
        from: r.from as Address,
        gasUsed: BigInt(r.gasUsed ?? 0n),
        effectiveGasPrice: BigInt(r.effectiveGasPrice ?? 0n),
        l1Fee,
      };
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
    return this.fillerSender.confirmedNonce();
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
/** A read refused for load (rate limit, overload) or lost in transport: asking again later can work. */
export function isRetryableRead(err: any): boolean {
  if (isTransportError(err)) return true;
  for (let e = err, i = 0; e && i < 8; e = e.cause, i++) {
    const code = Number(e?.code);
    if (code === -32016 || code === -32005 || code === 429) return true;
    if (/rate limit|too many requests/i.test(String(e?.details ?? ""))) return true;
  }
  return false;
}

/** Run a read, retrying a rate-limited or transport failure a few times with backoff (about 3.5 s in all). */
export async function withReadRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries || !isRetryableRead(err)) throw err;
      await new Promise((r) => setTimeout(r, 250 * 2 ** i));
    }
  }
}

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
