#!/usr/bin/env node
// Seals the test wallets' private keys for the bot (bot.mjs), on this machine.
//
//   node web/scripts/testbots/keys.mjs add   [--keystore <file>] [--from <file>]
//   node web/scripts/testbots/keys.mjs list  [--keystore <file>]
//   node web/scripts/testbots/keys.mjs check [--keystore <file>]
//
// add asks for one key at a time without showing it (paste it, press Enter; an
// empty line ends), or reads every 64-hex key in --from (delete that file
// afterwards). It asks for the passphrase (twice for a new keystore), writes
// the keystore readable by this user only, and prints the wallets' addresses:
// the INTERNAL_WRITERS line for the server, also saved next to the keystore as
// addresses.txt. Running add again adds to the same keystore. Keys are never
// printed, logged or sent anywhere; the keystore file holds them encrypted.
//
// The keystore defaults to ~/.writ-testbots/keystore.json (TESTBOTS_KEYSTORE).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";

import { defaultKeystore, normalizeKey, readKeystore, seal, unseal, writeKeystore } from "./lib/keystore.mjs";
import { askHidden, passphrase } from "./lib/prompt.mjs";

const [command, ...rest] = process.argv.slice(2);
const opt = (name) => {
  const at = rest.indexOf(name);
  return at >= 0 ? rest[at + 1] : undefined;
};
const file = path.resolve(opt("--keystore") ?? defaultKeystore());
const short = (a) => `${a.slice(0, 8)}…${a.slice(-6)}`;
const MIN_PASSPHRASE = 12;

function usage(code = 2) {
  console.error("usage: node web/scripts/testbots/keys.mjs add|list|check [--keystore <file>] [--from <file>]");
  process.exit(code);
}

/** Keys from a file someone already has: every 64-hex token in it, 0x or not. */
function keysInFile(f) {
  const text = readFileSync(f, "utf8");
  return [...text.matchAll(/(?<![0-9a-fA-Fx])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)].map((m) => normalizeKey(m[0])).filter(Boolean);
}

async function newPassphrase() {
  if (process.env.TESTBOTS_PASSPHRASE) return process.env.TESTBOTS_PASSPHRASE;
  for (;;) {
    const a = await askHidden(`New passphrase (at least ${MIN_PASSPHRASE} characters): `);
    if (a.length < MIN_PASSPHRASE) {
      console.error(`Too short. Use at least ${MIN_PASSPHRASE} characters.`);
      continue;
    }
    const b = await askHidden("The same passphrase again: ");
    if (a === b) return a;
    console.error("They do not match. Try again.");
  }
}

function printAddresses(store) {
  const addresses = store.wallets.map((w) => w.address);
  console.log(`\n${addresses.length} wallets in ${file}:`);
  addresses.forEach((a, i) => console.log(`  ${String(i + 1).padStart(2)}  ${a}`));
  const line = `INTERNAL_WRITERS=${addresses.join(",")}`;
  const out = path.join(path.dirname(file), "addresses.txt");
  writeFileSync(out, line + "\n", { mode: 0o600 });
  console.log(`\nFor the web app's environment (also in ${out}):\n${line}\n`);
}

async function add() {
  const existing = readKeystore(file);
  const pass = existing ? await passphrase("Passphrase of the existing keystore: ") : await newPassphrase();
  const keys = existing ? (await unseal(existing, pass)).map((w) => w.key) : [];
  const have = new Set(keys.map((k) => privateKeyToAccount(k).address.toLowerCase()));

  const take = (key, where) => {
    const address = privateKeyToAccount(key).address;
    if (have.has(address.toLowerCase())) {
      console.error(`  ${where}: ${short(address)} is in already, skipped`);
      return;
    }
    have.add(address.toLowerCase());
    keys.push(key);
    console.error(`  ${where}: added ${short(address)}`);
  };

  const from = opt("--from");
  if (from) {
    const found = keysInFile(from);
    if (!found.length) {
      console.error(`No private keys found in ${from}.`);
      process.exit(1);
    }
    found.forEach((k, i) => take(k, `key ${i + 1}`));
    console.error(`\nRead ${found.length} keys from ${from}. Delete that file now: the keystore holds them encrypted.`);
  } else {
    console.error("Paste one private key at a time and press Enter. Nothing is shown. An empty line ends.");
    for (let n = 1; ; n++) {
      const raw = await askHidden(`Private key ${n}: `);
      if (!raw.trim()) break;
      const key = normalizeKey(raw);
      if (!key) {
        console.error("  That is not a private key (64 hex characters, with or without 0x). Try again.");
        n--;
        continue;
      }
      take(key, `key ${n}`);
    }
  }
  if (!keys.length) {
    console.error("No keys, nothing written.");
    process.exit(1);
  }
  const store = await seal(keys, pass);
  writeKeystore(file, store);
  printAddresses(store);
}

async function main() {
  if (command === "add") return add();
  const store = readKeystore(file);
  if (!store) {
    console.error(`No keystore at ${file}. Create one with: node web/scripts/testbots/keys.mjs add`);
    process.exit(1);
  }
  if (command === "list") return printAddresses(store);
  if (command === "check") {
    const wallets = await unseal(store, await passphrase());
    console.log(`The passphrase opens all ${wallets.length} keys, each matching its address.`);
    return printAddresses(store);
  }
  usage();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
