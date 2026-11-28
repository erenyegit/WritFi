// One transaction in flight per wallet, kept on disk before it is broadcast:
// its hash, nonce and signed bytes (signed, so safe to keep: no key). A
// timeout, a crash or a restart leaves the record, and the wallet starts
// nothing new until the chain settles it: mined, reverted, its nonce used by
// another transaction, or lost past the point of landing.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";

/** Write whole or not at all: a temporary file, flushed, then renamed over the old one. */
export function atomicWrite(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function openPending(stateDir) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "pending.json");
  let items = {};
  if (existsSync(file)) {
    try {
      items = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} cannot be read. It lists transactions in flight: check them on the explorer, then move it aside.`);
    }
  }
  const save = () => atomicWrite(file, JSON.stringify(items, null, 2) + "\n");
  return {
    file,
    get: (wallet) => items[wallet.toLowerCase()] ?? null,
    set(wallet, record) {
      items[wallet.toLowerCase()] = record;
      save();
    },
    clear(wallet) {
      if (!items[wallet.toLowerCase()]) return;
      delete items[wallet.toLowerCase()];
      save();
    },
    all: () => Object.values(items),
  };
}

/** A transaction the node does not know is rebroadcast this often, while it can still land. */
export const REBROADCAST_AFTER_MS = 60_000;
/** Past this, a transaction nobody knows is given up and its nonce used again. */
export const GIVE_UP_AFTER_MS = 30 * 60_000;
/** A write cannot be mined once its quote's deadline has passed (QuoteExpired); after this margin it is given up. */
export const DEADLINE_MARGIN_S = 60;

/**
 * What the chain says about a pending transaction, from its receipt, the
 * wallet's mined nonce and the node's copy of the transaction:
 * - "mined" or "reverted": it has a receipt;
 * - "wait": not mined yet, and it still can be (in the mempool, its receipt not
 *   served yet, or only just sent);
 * - "rebroadcast": the node has lost it, its nonce is still free, it can still land;
 * - "dropped": lost, and past landing usefully; the wallet goes on with that nonce;
 * - "replaced": a transaction this record does not know used its nonce, which
 *   means another process is sending from the wallet.
 */
export function judgePending(p, { receipt, latestNonce, tx }, { nowMs, chainNow }) {
  if (receipt) return receipt.status === "success" ? "mined" : "reverted";
  if (latestNonce !== undefined && latestNonce > p.nonce) return tx?.blockNumber != null ? "wait" : "replaced";
  if (tx) return "wait";
  const age = nowMs - p.sentAt;
  if (age < REBROADCAST_AFTER_MS) return "wait";
  if (p.deadline != null && chainNow > p.deadline + DEADLINE_MARGIN_S) return "dropped";
  if (age > GIVE_UP_AFTER_MS) return "dropped";
  return nowMs - (p.rebroadcastAt ?? p.sentAt) >= REBROADCAST_AFTER_MS ? "rebroadcast" : "wait";
}
