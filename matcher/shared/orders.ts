/**
 * Order, session and unit definitions shared by the matcher, the maker and the
 * trader terminal. Leaf module: imports nothing local, so Node's type stripping
 * and the Next.js bundler can both load it.
 */

export type Hex = `0x${string}`;
export type Address = `0x${string}`;

export const CHAIN_ID = 91342;

export const TIF = { GTC: 0, POST_ONLY: 1, IOC: 2, FOK: 3 } as const;
export type TifName = keyof typeof TIF;

/** 1 lot = 0.01 BTC; 6-decimal USDC per (price unit x lot). */
export const UNIT = 10_000n;
export const USDC = 1_000_000n;
export const LOT_BTC = 0.01;
export const CALL_MULTIPLIER = 2n;
export const CUTOFF_BEFORE = 60;
export const MATCH_STOP_BEFORE_CUTOFF = 5;

export interface Order {
  account: Address;
  signer: Address;
  seriesId: bigint;
  isBuy: boolean;
  lots: bigint;
  limitPrice: bigint;
  tif: number;
  reduceOnly: boolean;
  nonce: bigint;
  epoch: bigint;
  expiry: bigint;
}

/** JSON-safe order (bigints as decimal strings). */
export interface OrderJson {
  account: Address;
  signer: Address;
  seriesId: string;
  isBuy: boolean;
  lots: string;
  limitPrice: string;
  tif: number;
  reduceOnly: boolean;
  nonce: string;
  epoch: string;
  expiry: string;
}

export function orderToJson(o: Order): OrderJson {
  return {
    account: o.account,
    signer: o.signer,
    seriesId: o.seriesId.toString(),
    isBuy: o.isBuy,
    lots: o.lots.toString(),
    limitPrice: o.limitPrice.toString(),
    tif: o.tif,
    reduceOnly: o.reduceOnly,
    nonce: o.nonce.toString(),
    epoch: o.epoch.toString(),
    expiry: o.expiry.toString(),
  };
}

export function orderFromJson(j: OrderJson): Order {
  return {
    account: j.account,
    signer: j.signer,
    seriesId: BigInt(j.seriesId),
    isBuy: Boolean(j.isBuy),
    lots: BigInt(j.lots),
    limitPrice: BigInt(j.limitPrice),
    tif: Number(j.tif),
    reduceOnly: Boolean(j.reduceOnly),
    nonce: BigInt(j.nonce),
    epoch: BigInt(j.epoch),
    expiry: BigInt(j.expiry),
  };
}

export function eip712Domain(clearing: Address) {
  return { name: "Writ Orderbook", version: "1", chainId: CHAIN_ID, verifyingContract: clearing } as const;
}

export const ORDER_TYPES = {
  Order: [
    { name: "account", type: "address" },
    { name: "signer", type: "address" },
    { name: "seriesId", type: "uint256" },
    { name: "isBuy", type: "bool" },
    { name: "lots", type: "uint64" },
    { name: "limitPrice", type: "uint64" },
    { name: "tif", type: "uint8" },
    { name: "reduceOnly", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "epoch", type: "uint64" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

export const SESSION_GRANT_TYPES = {
  SessionGrant: [
    { name: "account", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "sessionExpiry", type: "uint64" },
    { name: "claimFaucet", type: "bool" },
    { name: "deadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export const ACCOUNT_REVOKE_TYPES = {
  AccountRevoke: [
    { name: "account", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "bumpEpoch", type: "bool" },
    { name: "deadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/** Message a key signs (EIP-191) to open an API session. */
export function loginMessage(account: Address, signer: Address, timestamp: number): string {
  return `Writ Orderbook login\naccount: ${account.toLowerCase()}\nsigner: ${signer.toLowerCase()}\ntimestamp: ${timestamp}`;
}

/** Premium of `lots` at `price` (USDC per BTC), in 6-decimal units. */
export function premiumOf(lots: bigint, price: bigint): bigint {
  return lots * price * UNIT;
}

export function collateralPerLot(strike: bigint, isCall: boolean): bigint {
  return strike * UNIT * (isCall ? CALL_MULTIPLIER : 1n);
}

/** "BTC-20261204-60000-C" for 08:00 UTC expiries, "BTC-20261129T1600-60000-C" otherwise. */
export function instrumentName(expiry: number, strike: number, isCall: boolean): string {
  const d = new Date(expiry * 1000);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  const weekly = d.getUTCHours() === 8 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  const hm = `${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `BTC-${weekly ? ymd : `${ymd}T${hm}`}-${strike}-${isCall ? "C" : "P"}`;
}

export function formatUsdc(v: bigint, digits = 2): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / USDC;
  const frac = (a % USDC).toString().padStart(6, "0").slice(0, digits);
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${w}${digits > 0 ? `.${frac}` : ""}`;
}
