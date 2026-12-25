import { readFileSync, existsSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getAddress, isAddress, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { Address, Hex } from "../shared/orders.ts";
import { DEFAULT_PACE } from "./indexer.ts";
import type { IndexerPace } from "./indexer.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const MATCHER_ROOT = resolve(here, "..");

export interface Config {
  rpcUrl: string;
  clearing: Address;
  token: Address;
  deployBlock: bigint;
  fillerKey: Hex;
  /** Settlement keeper key; the keeper is off without one. */
  keeperKey: Hex | null;
  /** Where settlement proofs come from: Hermes, or (local MockTickAdapter only) the pinned index. */
  proofSource: "hermes" | "mock" | "none";
  port: number;
  /**
   * Listen address. 127.0.0.1 by default; set HOST=0.0.0.0 in a container so
   * the proxy and the maker container can reach the matcher.
   */
  host: string;
  /** API login lifetime (a session-key login never outlives its session). */
  loginTtlMs: number;
  dataDir: string;
  indexSource: "pyth" | "deribit" | "coinbase" | "manual";
  ivSource: "deribit" | "local_fixture" | "manual";
  pythApiKey: string;
  hermesUrl: string;
  deribitUrl: string;
  /** Local anvil only: dev helpers such as funding gas. */
  local: boolean;
  /**
   * The team maker's account. Book levels report how many of their lots are
   * its orders, so the terminal can label that depth. Null: nothing labelled.
   */
  teamMaker: Address | null;
  /** Sponsored (zero-ETH) grants and revokes; null when the relayer is off. */
  relayer: RelayerConfig | null;
  /**
   * Socket peers (addresses or CIDR ranges) whose X-Forwarded-For is believed
   * for per-IP limits (RELAY_TRUSTED_PROXIES; default: private and loopback
   * ranges, where the proxy in front of the container connects from). Empty:
   * X-Forwarded-For is never used.
   */
  trustedProxies: string[];
  /**
   * How fast the indexer reads: INDEXER_INTERVAL_MS at the head (500),
   * INDEXER_CATCHUP_INTERVAL_MS while catching up after a restart (2000) and
   * INDEXER_RANGE_BLOCKS per eth_getLogs (2000, at most 10000). A read refused
   * for load waits 5 s, doubling to 60 s, before the next.
   * INDEXER_OVERLAP_BLOCKS (10): blocks below the cursor every read covers again.
   */
  indexerPace: IndexerPace;
  /** Per-client-IP limits on what costs chain reads or work before an account is known. */
  ipLimits: IpLimits;
}

/** 0 turns a limit off. */
export interface IpLimits {
  /** MATCHER_ORDERS_PER_IP_S: order attempts per second (each account has its own limit of 10 as well). */
  ordersPerSecond: number;
  /** MATCHER_LOGINS_PER_IP_MIN: private/login per minute. */
  loginsPerMinute: number;
  /** MATCHER_RELAY_PER_IP_MIN: relay_info with an account, and sponsored joins, per minute. Revokes count on their own. */
  relayPerMinute: number;
  /** MATCHER_SOCKETS_PER_IP: WebSocket connections open at once. */
  sockets: number;
}

export const DEFAULT_IP_LIMITS: IpLimits = { ordersPerSecond: 50, loginsPerMinute: 60, relayPerMinute: 120, sockets: 100 };

export interface RelayerConfig {
  /** Sends SessionGrant transactions (join and renewal). */
  joinKey: Hex;
  /** Sends AccountRevoke transactions only, so a pending grant never delays a revoke. */
  revokeKey: Hex;
  joinsPerAccountDay: number;
  joinsPerIpDay: number;
  revokesPerAccountDay: number;
  revokesPerIpDay: number;
  /** Gas the relayer may spend per UTC day, in wei, both keys together. */
  dailyGasBudgetWei: bigint;
  /** Part of the daily budget only revokes may spend; grants may spend the rest. */
  revokeBudgetShare: number;
  /** Least a request holds against the budget until its receipt says what it cost. */
  minReserveWei: bigint;
}

export interface LocalDeployment {
  rpcUrl: string;
  clearing: Address;
  token: Address;
  adapter: Address;
  deployBlock: number;
  ownerKey: Hex;
  fillerKey: Hex;
  makerKey: Hex;
  keeperKey?: Hex;
  relayJoinKey?: Hex;
  relayRevokeKey?: Hex;
}

export const LOCAL_DEPLOYMENT_FILE = resolve(MATCHER_ROOT, ".local/deployment.json");

export function readLocalDeployment(file = LOCAL_DEPLOYMENT_FILE): LocalDeployment | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as LocalDeployment;
}

function isLocalRpc(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

/** TEAM_MAKER_ADDRESS if set (must be an address); on a local chain, the deployment's maker. */
function teamMakerFrom(value: string | undefined, localMakerKey: Hex | undefined): Address | null {
  if (value) {
    // Strict: an all-lowercase address or a correct EIP-55 checksum; a mistyped checksummed value is refused.
    if (!isAddress(value)) throw new Error("TEAM_MAKER_ADDRESS is not an address (or its checksum is wrong)");
    return getAddress(value) as Address;
  }
  return localMakerKey ? (privateKeyToAccount(localMakerKey).address as Address) : null;
}

function wholeNumber(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} must be a whole number >= 0`);
  return n;
}

/**
 * RELAYER_JOIN_PRIVATE_KEY and RELAYER_REVOKE_PRIVATE_KEY turn the relayer on.
 * Both or neither; two different keys, neither the filler's nor the keeper's
 * (each key has its own nonce sequence, and a shared one would let a stuck
 * fill hold up an emergency revoke). Limits default to the plan's suggestions.
 */
function relayerFrom(env: NodeJS.ProcessEnv, dep: LocalDeployment | null, local: boolean, fillerKey: Hex | undefined, keeperKey: Hex | null): RelayerConfig | null {
  const joinKey = (env.RELAYER_JOIN_PRIVATE_KEY || (local ? dep?.relayJoinKey : undefined) || undefined) as Hex | undefined;
  const revokeKey = (env.RELAYER_REVOKE_PRIVATE_KEY || (local ? dep?.relayRevokeKey : undefined) || undefined) as Hex | undefined;
  if (!joinKey && !revokeKey) return null;
  if (!joinKey || !revokeKey) throw new Error("RELAYER_JOIN_PRIVATE_KEY and RELAYER_REVOKE_PRIVATE_KEY must be set together (or neither)");
  const addr = (k: Hex, name: string) => {
    try {
      return privateKeyToAccount(k).address.toLowerCase();
    } catch {
      throw new Error(`${name} is not a valid private key`);
    }
  };
  const join = addr(joinKey, "RELAYER_JOIN_PRIVATE_KEY");
  const revoke = addr(revokeKey, "RELAYER_REVOKE_PRIVATE_KEY");
  if (join === revoke) throw new Error("RELAYER_JOIN_PRIVATE_KEY and RELAYER_REVOKE_PRIVATE_KEY must be different keys");
  const others: [string, Hex | null | undefined][] = [
    ["FILLER_PRIVATE_KEY", fillerKey],
    ["KEEPER_PRIVATE_KEY", keeperKey],
  ];
  for (const [name, k] of others) {
    if (!k) continue;
    let a: string;
    try {
      a = privateKeyToAccount(k).address.toLowerCase();
    } catch {
      continue; // reported by its own check
    }
    if (a === join || a === revoke) throw new Error(`the relayer keys must differ from ${name}`);
  }
  const ethAmount = (name: string, value: string | undefined, fallback: string): bigint => {
    let v: bigint;
    try {
      v = parseEther(value || fallback);
    } catch {
      throw new Error(`${name} must be an ETH amount, for example ${fallback}`);
    }
    if (v < 0n) throw new Error(`${name} must be >= 0`);
    return v;
  };
  const share = env.RELAY_REVOKE_BUDGET_SHARE ? Number(env.RELAY_REVOKE_BUDGET_SHARE) : 0.2;
  if (!(share >= 0 && share <= 1)) throw new Error("RELAY_REVOKE_BUDGET_SHARE must be between 0 and 1");
  return {
    joinKey,
    revokeKey,
    joinsPerAccountDay: wholeNumber("RELAY_JOINS_PER_ACCOUNT_DAY", env.RELAY_JOINS_PER_ACCOUNT_DAY, 3),
    joinsPerIpDay: wholeNumber("RELAY_JOINS_PER_IP_DAY", env.RELAY_JOINS_PER_IP_DAY, 10),
    revokesPerAccountDay: wholeNumber("RELAY_REVOKES_PER_ACCOUNT_DAY", env.RELAY_REVOKES_PER_ACCOUNT_DAY, 5),
    revokesPerIpDay: wholeNumber("RELAY_REVOKES_PER_IP_DAY", env.RELAY_REVOKES_PER_IP_DAY, 20),
    dailyGasBudgetWei: ethAmount("RELAY_DAILY_GAS_BUDGET_ETH", env.RELAY_DAILY_GAS_BUDGET_ETH, "0.01"),
    revokeBudgetShare: share,
    minReserveWei: ethAmount("RELAY_MIN_RESERVE_ETH", env.RELAY_MIN_RESERVE_ETH, "0.00003"),
  };
}

/** Private, loopback and link-local ranges: where a proxy on the same host or network connects from. */
export const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "::1/128", "fc00::/7", "fe80::/10"];

/** RELAY_TRUSTED_PROXIES: comma-separated addresses or CIDR ranges, "none" for no proxy; default the private ranges. */
function trustedProxiesFrom(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") return PRIVATE_RANGES;
  if (value.trim().toLowerCase() === "none") return [];
  return value.split(",").map((raw) => {
    const m = raw.trim().match(/^([^/]+)(?:\/(\d{1,3}))?$/);
    const v = m ? isIP(m[1]) : 0;
    const max = v === 4 ? 32 : 128;
    const bits = m?.[2] !== undefined ? Number(m[2]) : max;
    if (!v || bits > max) throw new Error(`RELAY_TRUSTED_PROXIES: "${raw.trim()}" is not an IP address or CIDR range`);
    return `${m![1]}/${bits}`;
  });
}

function indexerPaceFrom(env: NodeJS.ProcessEnv): IndexerPace {
  const intervalMs = wholeNumber("INDEXER_INTERVAL_MS", env.INDEXER_INTERVAL_MS, DEFAULT_PACE.intervalMs);
  const catchupIntervalMs = wholeNumber("INDEXER_CATCHUP_INTERVAL_MS", env.INDEXER_CATCHUP_INTERVAL_MS, DEFAULT_PACE.catchupIntervalMs);
  const rangeBlocks = wholeNumber("INDEXER_RANGE_BLOCKS", env.INDEXER_RANGE_BLOCKS, Number(DEFAULT_PACE.rangeBlocks));
  if (intervalMs < 100 || intervalMs > 60_000) throw new Error("INDEXER_INTERVAL_MS must be between 100 and 60000");
  if (catchupIntervalMs < 100 || catchupIntervalMs > 60_000) throw new Error("INDEXER_CATCHUP_INTERVAL_MS must be between 100 and 60000");
  const overlapBlocks = wholeNumber("INDEXER_OVERLAP_BLOCKS", env.INDEXER_OVERLAP_BLOCKS, Number(DEFAULT_PACE.overlapBlocks));
  if (overlapBlocks > 1_000) throw new Error("INDEXER_OVERLAP_BLOCKS must be between 0 and 1000");
  // The public RPC answers at most 10,000 blocks per eth_getLogs.
  if (rangeBlocks < 1 || rangeBlocks > 10_000) throw new Error("INDEXER_RANGE_BLOCKS must be between 1 and 10000");
  return { ...DEFAULT_PACE, intervalMs, catchupIntervalMs, rangeBlocks: BigInt(rangeBlocks), overlapBlocks: BigInt(overlapBlocks) };
}

function ipLimitsFrom(env: NodeJS.ProcessEnv): IpLimits {
  const d = DEFAULT_IP_LIMITS;
  return {
    ordersPerSecond: wholeNumber("MATCHER_ORDERS_PER_IP_S", env.MATCHER_ORDERS_PER_IP_S, d.ordersPerSecond),
    loginsPerMinute: wholeNumber("MATCHER_LOGINS_PER_IP_MIN", env.MATCHER_LOGINS_PER_IP_MIN, d.loginsPerMinute),
    relayPerMinute: wholeNumber("MATCHER_RELAY_PER_IP_MIN", env.MATCHER_RELAY_PER_IP_MIN, d.relayPerMinute),
    sockets: wholeNumber("MATCHER_SOCKETS_PER_IP", env.MATCHER_SOCKETS_PER_IP, d.sockets),
  };
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const dep = readLocalDeployment(env.DEPLOYMENT_FILE ? resolve(env.DEPLOYMENT_FILE) : LOCAL_DEPLOYMENT_FILE);
  const rpcUrl = overrides.rpcUrl ?? env.RPC_URL ?? dep?.rpcUrl ?? "http://127.0.0.1:8545";
  const local = isLocalRpc(rpcUrl);
  const cfg: Config = {
    rpcUrl,
    clearing: (overrides.clearing ?? env.CLEARING_ADDRESS ?? dep?.clearing) as Address,
    token: (overrides.token ?? env.TOKEN_ADDRESS ?? dep?.token) as Address,
    deployBlock: overrides.deployBlock ?? BigInt(wholeNumber("DEPLOY_BLOCK", env.DEPLOY_BLOCK, dep?.deployBlock ?? 0)),
    fillerKey: (overrides.fillerKey ?? env.FILLER_PRIVATE_KEY ?? (local ? dep?.fillerKey : undefined)) as Hex,
    keeperKey: (overrides.keeperKey ?? env.KEEPER_PRIVATE_KEY ?? (local ? dep?.keeperKey : undefined) ?? null) as Hex | null,
    proofSource: overrides.proofSource ?? ((env.PROOF_SOURCE as Config["proofSource"]) || (env.PYTH_API_KEY ? "hermes" : "none")),
    port: overrides.port ?? wholeNumber("PORT", env.PORT, 8790),
    host: overrides.host ?? (env.HOST || "127.0.0.1"),
    loginTtlMs: overrides.loginTtlMs ?? Number(env.LOGIN_TTL_S || 86_400) * 1000,
    dataDir: overrides.dataDir ?? env.DATA_DIR ?? resolve(MATCHER_ROOT, ".data/matcher"),
    indexSource: overrides.indexSource ?? ((env.INDEX_SOURCE as Config["indexSource"]) || (env.PYTH_API_KEY ? "pyth" : "deribit")),
    ivSource: overrides.ivSource ?? ((env.IV_SOURCE as Config["ivSource"]) || "deribit"),
    pythApiKey: env.PYTH_API_KEY ?? "",
    hermesUrl: env.HERMES_URL || "https://pyth.dourolabs.app/hermes",
    deribitUrl: env.DERIBIT_URL || "https://www.deribit.com",
    local,
    teamMaker: teamMakerFrom(env.TEAM_MAKER_ADDRESS, local ? dep?.makerKey : undefined),
    relayer: null,
    trustedProxies: trustedProxiesFrom(env.RELAY_TRUSTED_PROXIES),
    indexerPace: indexerPaceFrom(env),
    ipLimits: ipLimitsFrom(env),
    ...overrides,
  };
  if (overrides.relayer === undefined) cfg.relayer = relayerFrom(env, dep, local, cfg.fillerKey, cfg.keeperKey);
  if (!cfg.clearing || !cfg.token) throw new Error("CLEARING_ADDRESS and TOKEN_ADDRESS are required (or run the local deploy)");
  // Not refused: a matcher that has already indexed works from its saved cursor.
  if (!cfg.local && cfg.deployBlock === 0n) console.warn("[config] DEPLOY_BLOCK is not set: a new database will index from block 0, which takes days");
  if (!cfg.fillerKey) throw new Error("FILLER_PRIVATE_KEY is required");
  // Only Pyth (index) and Deribit (IV) may back the mark outside a local chain.
  if (!cfg.local && cfg.indexSource !== "pyth") throw new Error("INDEX_SOURCE must be pyth outside a local chain");
  if (!cfg.local && cfg.ivSource !== "deribit") throw new Error("IV_SOURCE must be deribit outside a local chain");
  if (!cfg.local && cfg.proofSource !== "hermes") throw new Error("PROOF_SOURCE must be hermes outside a local chain");
  if (!cfg.local && !cfg.keeperKey) throw new Error("KEEPER_PRIVATE_KEY is required outside a local chain");
  if (!(cfg.loginTtlMs >= 5_000 && cfg.loginTtlMs <= 86_400_000)) throw new Error("LOGIN_TTL_S must be between 5 and 86400");
  if (cfg.indexSource === "pyth" && !cfg.pythApiKey) throw new Error("PYTH_API_KEY is not set");
  if (cfg.proofSource === "hermes" && !cfg.pythApiKey) throw new Error("PROOF_SOURCE=hermes needs PYTH_API_KEY");
  return cfg;
}
