// The test wallets' private keys, sealed with one passphrase.
//
// scrypt turns the passphrase into a key once; each private key is then
// encrypted on its own with AES-256-GCM, with its address as associated data.
// The file holds the addresses in the clear (they are public) and nothing else
// readable. A wrong passphrase fails the GCM tag: it never decrypts to garbage.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { privateKeyToAccount } from "viem/accounts";

const scryptAsync = promisify(scrypt);
export const FORMAT = "writ-testbots-keystore";
const KDF = { name: "scrypt", N: 2 ** 17, r: 8, p: 1 };
const MAXMEM = 512 * 1024 * 1024;

export const defaultKeystore = () =>
  process.env.TESTBOTS_KEYSTORE || path.join(os.homedir(), ".writ-testbots", "keystore.json");

export class WrongPassphrase extends Error {
  constructor() {
    super("That passphrase does not open this keystore.");
  }
}

/** A private key as 0x + 64 lowercase hex, or null. Accepts it with or without 0x. */
export function normalizeKey(raw) {
  const hex = String(raw ?? "").trim().replace(/^0x/i, "");
  return /^[0-9a-fA-F]{64}$/.test(hex) && !/^0+$/.test(hex) ? `0x${hex.toLowerCase()}` : null;
}

const derive = (passphrase, kdf) =>
  scryptAsync(Buffer.from(passphrase.normalize("NFKC"), "utf8"), Buffer.from(kdf.salt, "hex"), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: MAXMEM,
  });

/** Seal keys (0x hex) under a passphrase, in order. */
export async function seal(keys, passphrase) {
  const kdf = { ...KDF, salt: randomBytes(16).toString("hex") };
  const dk = await derive(passphrase, kdf);
  try {
    const wallets = keys.map((key) => {
      const address = privateKeyToAccount(key).address;
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", dk, iv);
      c.setAAD(Buffer.from(address.toLowerCase(), "utf8"));
      const raw = Buffer.from(key.slice(2), "hex");
      const data = Buffer.concat([c.update(raw), c.final()]);
      raw.fill(0);
      return { address, iv: iv.toString("hex"), data: data.toString("hex"), tag: c.getAuthTag().toString("hex") };
    });
    return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), cipher: "aes-256-gcm", kdf, wallets };
  } finally {
    dk.fill(0);
  }
}

/** The keys back, in the keystore's order, each checked against its address. */
export async function unseal(store, passphrase) {
  if (store?.format !== FORMAT || store.version !== 1 || !Array.isArray(store.wallets)) {
    throw new Error("This is not a writ-testbots keystore.");
  }
  const dk = await derive(passphrase, store.kdf);
  try {
    return store.wallets.map((w) => {
      const d = createDecipheriv("aes-256-gcm", dk, Buffer.from(w.iv, "hex"));
      d.setAAD(Buffer.from(w.address.toLowerCase(), "utf8"));
      d.setAuthTag(Buffer.from(w.tag, "hex"));
      let raw;
      try {
        raw = Buffer.concat([d.update(Buffer.from(w.data, "hex")), d.final()]);
      } catch {
        throw new WrongPassphrase();
      }
      const key = `0x${raw.toString("hex")}`;
      raw.fill(0);
      if (privateKeyToAccount(key).address !== w.address) throw new Error(`The entry for ${w.address} does not match its key.`);
      return { address: w.address, key };
    });
  } finally {
    dk.fill(0);
  }
}

/**
 * The keystore as JSON: from TESTBOTS_KEYSTORE_JSON when set (a container's
 * secret, base64 or plain JSON), else from the file. Null when there is none.
 */
export function readKeystore(file) {
  const inline = process.env.TESTBOTS_KEYSTORE_JSON?.trim();
  if (inline) return JSON.parse(inline.startsWith("{") ? inline : Buffer.from(inline, "base64").toString("utf8"));
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** Writes the keystore readable by this user only, in a directory only this user can open. */
export function writeKeystore(file, store) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
