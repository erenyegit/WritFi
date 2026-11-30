/**
 * TEAM_MAKER_ADDRESS: an explicit address is checksummed; anything else is
 * refused at start; unset on a local chain it falls back to the deployment's
 * maker, and with no deployment nothing is labelled.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { privateKeyToAccount } from "viem/accounts";

import { loadConfig } from "../src/config.ts";
import { KEYS } from "./harness.ts";

const dir = mkdtempSync(join(tmpdir(), "writ-config-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const base = {
  rpcUrl: "http://127.0.0.1:8545",
  clearing: "0x0000000000000000000000000000000000000001",
  token: "0x0000000000000000000000000000000000000002",
  fillerKey: KEYS[1],
  indexSource: "manual",
  ivSource: "manual",
  proofSource: "none",
} as const;

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("R30a TEAM_MAKER_ADDRESS is checksummed; a value that is not an address, or a wrong checksum, is refused", () => {
  const maker = privateKeyToAccount(KEYS[3]).address;
  const none = join(dir, "missing.json");
  const cfg = withEnv({ TEAM_MAKER_ADDRESS: maker.toLowerCase(), DEPLOYMENT_FILE: none }, () => loadConfig({ ...base }));
  assert.equal(cfg.teamMaker, maker);
  assert.throws(
    () => withEnv({ TEAM_MAKER_ADDRESS: "team-maker", DEPLOYMENT_FILE: none }, () => loadConfig({ ...base })),
    /TEAM_MAKER_ADDRESS is not an address/,
  );
  // The checksummed address with one letter's case flipped: refused, not silently re-checksummed.
  const i = [...maker].findIndex((ch, k) => k > 1 && /[a-fA-F]/.test(ch));
  const typoMixed = maker.slice(0, i) + (maker[i] === maker[i].toUpperCase() ? maker[i].toLowerCase() : maker[i].toUpperCase()) + maker.slice(i + 1);
  assert.throws(
    () => withEnv({ TEAM_MAKER_ADDRESS: typoMixed, DEPLOYMENT_FILE: none }, () => loadConfig({ ...base })),
    /checksum is wrong/,
  );
});

test("R30b unset: the local deployment's maker on a local chain, otherwise nothing", () => {
  const file = join(dir, "deployment.json");
  writeFileSync(file, JSON.stringify({ makerKey: KEYS[2] }));
  const local = withEnv({ TEAM_MAKER_ADDRESS: undefined, DEPLOYMENT_FILE: file }, () => loadConfig({ ...base }));
  assert.equal(local.teamMaker, privateKeyToAccount(KEYS[2]).address);
  const bare = withEnv({ TEAM_MAKER_ADDRESS: undefined, DEPLOYMENT_FILE: join(dir, "missing.json") }, () => loadConfig({ ...base }));
  assert.equal(bare.teamMaker, null);
});
