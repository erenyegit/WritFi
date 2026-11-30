import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getAddress, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { Address, Hex } from "../shared/orders.ts";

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

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const dep = readLocalDeployment(env.DEPLOYMENT_FILE ? resolve(env.DEPLOYMENT_FILE) : LOCAL_DEPLOYMENT_FILE);
  const rpcUrl = overrides.rpcUrl ?? env.RPC_URL ?? dep?.rpcUrl ?? "http://127.0.0.1:8545";
  const local = isLocalRpc(rpcUrl);
  const cfg: Config = {
    rpcUrl,
    clearing: (overrides.clearing ?? env.CLEARING_ADDRESS ?? dep?.clearing) as Address,
    token: (overrides.token ?? env.TOKEN_ADDRESS ?? dep?.token) as Address,
    deployBlock: overrides.deployBlock ?? BigInt(env.DEPLOY_BLOCK ?? dep?.deployBlock ?? 0),
    fillerKey: (overrides.fillerKey ?? env.FILLER_PRIVATE_KEY ?? (local ? dep?.fillerKey : undefined)) as Hex,
    keeperKey: (overrides.keeperKey ?? env.KEEPER_PRIVATE_KEY ?? (local ? dep?.keeperKey : undefined) ?? null) as Hex | null,
    proofSource: overrides.proofSource ?? ((env.PROOF_SOURCE as Config["proofSource"]) || (env.PYTH_API_KEY ? "hermes" : "none")),
    port: overrides.port ?? Number(env.PORT ?? 8790),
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
    ...overrides,
  };
  if (!cfg.clearing || !cfg.token) throw new Error("CLEARING_ADDRESS and TOKEN_ADDRESS are required (or run the local deploy)");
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
