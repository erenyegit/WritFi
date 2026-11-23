import { giwaSepolia } from "../chain";
import { deskConfig } from "./config";

/**
 * Short test positions, to check positions end to end on testnet in one
 * sitting: the premium paid on writing, Pyth at expiry, the settlement. Only
 * the wallets in TEST_WRITERS get them, up to TEST_MAX_QTY_BTC each, expiring
 * about TEST_EXPIRY_MINUTES out, with a strike near spot on either side so a
 * test can end with the collateral back or with delivery. Everyone else is
 * quoted the Friday fixings, out of the money. Off unless TEST_WRITERS is set,
 * and never on another chain.
 */

/** A test expiry is never further out than this. */
const MAX_LEAD_SEC = 3600;

/** How far from spot a test strike may sit, in the money included. */
export const TEST_STRIKE_BAND = 0.02;

function writers() {
  if (deskConfig.chainId !== giwaSepolia.id) return new Set<string>();
  return new Set(
    (process.env.TEST_WRITERS ?? "")
      .split(",")
      .map((address) => address.trim().toLowerCase())
      .filter((address) => /^0x[0-9a-f]{40}$/.test(address)),
  );
}

export const isTestWriter = (address: string) => writers().has(address.toLowerCase());

const leadSec = () => Math.min(MAX_LEAD_SEC, Math.max(60, (Number(process.env.TEST_EXPIRY_MINUTES) || 25) * 60));

/** The largest test position, in sats: a whole number of 0.0001 BTC lots. */
export const testMaxQty = () =>
  BigInt(Math.max(1, Math.floor((Number(process.env.TEST_MAX_QTY_BTC) || 0.001) * 1e4))) * 10_000n;

/** The test expiry on offer now: the first whole minute at least the lead away. */
export const testExpiryAt = (now: number) => Math.ceil((now + leadSec()) / 60) * 60;

/**
 * A short expiry a test writer may be quoted: on a whole minute, within the
 * hour. The quote's own tenor check still applies on top.
 */
export const isTestExpiry = (t: number, now: number) =>
  Number.isInteger(t) && t % 60 === 0 && t > now && t <= now + MAX_LEAD_SEC;
