/**
 * TEAM_MAKER_ADDRESS: an explicit address is checksummed; anything else is
 * refused at start; unset on a local chain it falls back to the deployment's
 * maker, and with no deployment nothing is labelled.
 * Relayer keys: both or neither, two different keys, neither the filler's nor
 * the keeper's; the limits default to the plan's suggestions.
 * RELAY_TRUSTED_PROXIES: addresses or CIDR ranges, "none", or by default the
 * private ranges; anything else is refused at start.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { privateKeyToAccount } from "viem/accounts";

import { PRIVATE_RANGES, loadConfig } from "../src/config.ts";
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

test("R30c relayer keys: both or neither, different from each other and from the filler and keeper keys; plan defaults", () => {
  const none = join(dir, "missing.json");
  const clean = {
    DEPLOYMENT_FILE: none,
    TEAM_MAKER_ADDRESS: undefined,
    RELAYER_JOIN_PRIVATE_KEY: undefined,
    RELAYER_REVOKE_PRIVATE_KEY: undefined,
    RELAY_JOINS_PER_ACCOUNT_DAY: undefined,
    RELAY_JOINS_PER_IP_DAY: undefined,
    RELAY_REVOKES_PER_ACCOUNT_DAY: undefined,
    RELAY_REVOKES_PER_IP_DAY: undefined,
    RELAY_DAILY_GAS_BUDGET_ETH: undefined,
    RELAY_REVOKE_BUDGET_SHARE: undefined,
    RELAY_MIN_RESERVE_ETH: undefined,
    RELAY_TRUSTED_PROXIES: undefined,
  };
  const load = (env: Record<string, string | undefined>, over: Record<string, unknown> = {}) => withEnv({ ...clean, ...env }, () => loadConfig({ ...base, ...over } as any));
  assert.equal(load({}).relayer, null);
  const on = load({ RELAYER_JOIN_PRIVATE_KEY: KEYS[7], RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] }).relayer!;
  assert.equal(on.joinKey, KEYS[7]);
  assert.equal(on.revokeKey, KEYS[8]);
  assert.deepEqual(
    { a: on.joinsPerAccountDay, ip: on.joinsPerIpDay, r: on.revokesPerAccountDay, rIp: on.revokesPerIpDay, budget: on.dailyGasBudgetWei, share: on.revokeBudgetShare, min: on.minReserveWei },
    { a: 3, ip: 10, r: 5, rIp: 20, budget: 10_000_000_000_000_000n, share: 0.2, min: 30_000_000_000_000n },
  );
  assert.throws(() => load({ RELAYER_JOIN_PRIVATE_KEY: KEYS[7] }), /must be set together/);
  assert.throws(() => load({ RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] }), /must be set together/);
  assert.throws(() => load({ RELAYER_JOIN_PRIVATE_KEY: KEYS[7], RELAYER_REVOKE_PRIVATE_KEY: KEYS[7] }), /must be different keys/);
  assert.throws(() => load({ RELAYER_JOIN_PRIVATE_KEY: KEYS[1], RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] }), /must differ from FILLER_PRIVATE_KEY/);
  assert.throws(() => load({ RELAYER_JOIN_PRIVATE_KEY: KEYS[7], RELAYER_REVOKE_PRIVATE_KEY: KEYS[9] }, { keeperKey: KEYS[9] }), /must differ from KEEPER_PRIVATE_KEY/);
  assert.throws(() => load({ RELAYER_JOIN_PRIVATE_KEY: "0x1234", RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] }), /RELAYER_JOIN_PRIVATE_KEY is not a valid private key/);
  const keys = { RELAYER_JOIN_PRIVATE_KEY: KEYS[7], RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] };
  assert.throws(() => load({ ...keys, RELAY_REVOKE_BUDGET_SHARE: "1.5" }), /RELAY_REVOKE_BUDGET_SHARE/);
  assert.throws(() => load({ ...keys, RELAY_DAILY_GAS_BUDGET_ETH: "lots" }), /RELAY_DAILY_GAS_BUDGET_ETH/);
  assert.throws(() => load({ ...keys, RELAY_JOINS_PER_ACCOUNT_DAY: "-1" }), /RELAY_JOINS_PER_ACCOUNT_DAY/);
  assert.throws(() => load({ ...keys, RELAY_MIN_RESERVE_ETH: "some" }), /RELAY_MIN_RESERVE_ETH/);
  assert.throws(() => load({ ...keys, RELAY_REVOKES_PER_IP_DAY: "1.5" }), /RELAY_REVOKES_PER_IP_DAY/);
  const tuned = load({ ...keys, RELAY_JOINS_PER_ACCOUNT_DAY: "1", RELAY_DAILY_GAS_BUDGET_ETH: "0.005", RELAY_REVOKE_BUDGET_SHARE: "0.5" }).relayer!;
  assert.equal(tuned.joinsPerAccountDay, 1);
  assert.equal(tuned.dailyGasBudgetWei, 5_000_000_000_000_000n);
  assert.equal(tuned.revokeBudgetShare, 0.5);
});

test("R30d RELAY_TRUSTED_PROXIES: private ranges by default, \"none\", or a list of addresses and CIDR ranges", () => {
  const load = (v: string | undefined) => withEnv({ DEPLOYMENT_FILE: join(dir, "missing.json"), TEAM_MAKER_ADDRESS: undefined, RELAY_TRUSTED_PROXIES: v }, () => loadConfig({ ...base }));
  assert.deepEqual(load(undefined).trustedProxies, PRIVATE_RANGES);
  assert.ok(PRIVATE_RANGES.includes("172.16.0.0/12") && PRIVATE_RANGES.includes("127.0.0.0/8") && PRIVATE_RANGES.includes("::1/128"));
  assert.deepEqual(load("none").trustedProxies, []);
  assert.deepEqual(load(" 10.0.0.5 , 2001:db8::/32").trustedProxies, ["10.0.0.5/32", "2001:db8::/32"]);
  assert.throws(() => load("10.0.0.0/33"), /RELAY_TRUSTED_PROXIES: "10.0.0.0\/33"/);
  assert.throws(() => load("proxy.internal"), /RELAY_TRUSTED_PROXIES/);
  assert.throws(() => load("10.0.0.1/8/1"), /RELAY_TRUSTED_PROXIES/);
});

test("R30e INDEXER_*: the indexer reads at 500 ms at the head, 2 s while catching up, 2,000 blocks a range; bounds are enforced", () => {
  const load = (env: Record<string, string | undefined>) =>
    withEnv({ DEPLOYMENT_FILE: join(dir, "missing.json"), TEAM_MAKER_ADDRESS: undefined, INDEXER_INTERVAL_MS: undefined, INDEXER_CATCHUP_INTERVAL_MS: undefined, INDEXER_RANGE_BLOCKS: undefined, ...env }, () => loadConfig({ ...base }));
  const d = load({}).indexerPace;
  assert.equal(d.intervalMs, 500);
  assert.equal(d.catchupIntervalMs, 2_000);
  assert.equal(d.rangeBlocks, 2_000n);
  assert.equal(d.backoffMs, 5_000);
  assert.equal(d.maxBackoffMs, 60_000);
  const t = load({ INDEXER_INTERVAL_MS: "1000", INDEXER_CATCHUP_INTERVAL_MS: "4000", INDEXER_RANGE_BLOCKS: "1000" }).indexerPace;
  assert.deepEqual([t.intervalMs, t.catchupIntervalMs, t.rangeBlocks], [1_000, 4_000, 1_000n]);
  assert.throws(() => load({ INDEXER_RANGE_BLOCKS: "20000" }), /INDEXER_RANGE_BLOCKS must be between 1 and 10000/);
  assert.throws(() => load({ INDEXER_RANGE_BLOCKS: "0" }), /INDEXER_RANGE_BLOCKS/);
  assert.throws(() => load({ INDEXER_CATCHUP_INTERVAL_MS: "50" }), /INDEXER_CATCHUP_INTERVAL_MS must be between 100 and 60000/);
  assert.throws(() => load({ INDEXER_INTERVAL_MS: "fast" }), /INDEXER_INTERVAL_MS must be a whole number/);
});

test("R30f per-IP limits have defaults, 0 turns one off, anything else is refused; the overlap is bounded; empty DEPLOY_BLOCK and PORT are as unset", () => {
  const names = ["MATCHER_ORDERS_PER_IP_S", "MATCHER_LOGINS_PER_IP_MIN", "MATCHER_RELAY_PER_IP_MIN", "MATCHER_SOCKETS_PER_IP", "INDEXER_OVERLAP_BLOCKS", "INDEXER_RANGE_BLOCKS", "DEPLOY_BLOCK", "PORT"];
  const clean = Object.fromEntries(names.map((n) => [n, undefined]));
  const load = (env: Record<string, string | undefined>, over: Record<string, unknown> = { local: true }) =>
    withEnv({ DEPLOYMENT_FILE: join(dir, "missing.json"), TEAM_MAKER_ADDRESS: undefined, ...clean, ...env }, () => loadConfig({ ...base, ...over } as any));
  assert.deepEqual(load({}).ipLimits, { ordersPerSecond: 50, loginsPerMinute: 60, relayPerMinute: 120, sockets: 100 });
  assert.deepEqual(load({ MATCHER_ORDERS_PER_IP_S: "0", MATCHER_LOGINS_PER_IP_MIN: "5", MATCHER_RELAY_PER_IP_MIN: "", MATCHER_SOCKETS_PER_IP: "7" }).ipLimits, { ordersPerSecond: 0, loginsPerMinute: 5, relayPerMinute: 120, sockets: 7 });
  for (const n of names.slice(0, 5)) for (const v of ["many", "-1", "1.5"]) assert.throws(() => load({ [n]: v }), new RegExp(n));
  assert.equal(load({}).indexerPace.overlapBlocks, 10n);
  assert.equal(load({ INDEXER_OVERLAP_BLOCKS: "0" }).indexerPace.overlapBlocks, 0n);
  assert.throws(() => load({ INDEXER_OVERLAP_BLOCKS: "1001" }), /INDEXER_OVERLAP_BLOCKS must be between 0 and 1000/);
  assert.deepEqual([load({ DEPLOY_BLOCK: "", PORT: "" }).deployBlock, load({ DEPLOY_BLOCK: "", PORT: "" }).port], [0n, 8790]);
  assert.deepEqual([load({ DEPLOY_BLOCK: "123", PORT: "9000" }).deployBlock, load({ DEPLOY_BLOCK: "123", PORT: "9000" }).port], [123n, 9000]);
  assert.throws(() => load({ DEPLOY_BLOCK: "latest" }), /DEPLOY_BLOCK/);

  // Off a local chain a missing deploy block is said, not refused: running deployments must start as before.
  const { warn } = console;
  const said: string[] = [];
  console.warn = (m: string) => void said.push(m);
  try {
    const live = { local: false, indexSource: "pyth", ivSource: "deribit", proofSource: "hermes", keeperKey: KEYS[9], pythApiKey: "x" };
    load({}, live);
    load({ DEPLOY_BLOCK: "5" }, live);
  } finally {
    console.warn = warn;
  }
  assert.equal(said.filter((m) => /DEPLOY_BLOCK is not set/.test(m)).length, 1);
});
