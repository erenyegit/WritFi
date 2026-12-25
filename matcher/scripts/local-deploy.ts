/**
 * Local-only setup on anvil (chain id 91342): deploy the orderbook contracts
 * with anvil's public test keys, fund the team treasury roles, and list a
 * weekly series plus short demo series around the current index. Writes
 * matcher/.local/deployment.json. Refuses to run against a non-local RPC.
 *
 *   anvil --chain-id 91342
 *   node scripts/local-deploy.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { createPublicClient, createWalletClient, http, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { CHAIN_ID, USDC, type Hex } from "../shared/orders.ts";
import { giwa } from "../src/chain.ts";
import { LOCAL_DEPLOYMENT_FILE, MATCHER_ROOT } from "../src/config.ts";

// anvil's default, publicly known development keys (never real funds).
const ANVIL_KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const host = new URL(rpcUrl).hostname;
if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("local-deploy only runs against a local anvil");

const transport = http(rpcUrl);
const pub = createPublicClient({ chain: giwa as any, transport });
if ((await pub.getChainId()) !== CHAIN_ID) throw new Error(`anvil must run with --chain-id ${CHAIN_ID}`);

const [owner, filler, maker] = ANVIL_KEYS.map((k) => privateKeyToAccount(k));
const contracts = resolve(MATCHER_ROOT, "../contracts");

// MOCK_ORACLE=1 (local only): settle demo series from the pinned/local index with
// MockTickAdapter, so the keeper can show the settlement path without Hermes.
let adapterOverride: string | undefined;
if (process.env.MOCK_ORACLE === "1") {
  const art = JSON.parse(readFileSync(resolve(contracts, "out/OrderbookBase.t.sol/MockTickAdapter.json"), "utf8"));
  const w = createWalletClient({ account: owner, chain: giwa as any, transport });
  const hash = await w.sendTransaction({ data: art.bytecode.object, chain: undefined } as any);
  adapterOverride = (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
}

const out = execFileSync(
  "forge",
  ["script", "script/DeployOrderbook.s.sol", "--rpc-url", rpcUrl, "--broadcast", "--slow"],
  {
    cwd: contracts,
    env: {
      ...process.env,
      ORDERBOOK_DEPLOYER_PRIVATE_KEY: ANVIL_KEYS[0],
      ORDERBOOK_FILLER_ADDRESS: filler.address,
      ORDERBOOK_VAULT_FUNDING: "100000",
      ...(adapterOverride ? { ORDERBOOK_REUSE_ADAPTER: adapterOverride } : {}),
    },
    encoding: "utf8",
  },
);
const grab = (k: string) => {
  const m = out.match(new RegExp(`${k}\\s+(0x[0-9a-fA-F]{40}|\\d+)`));
  if (!m) throw new Error(`deploy output missing ${k}`);
  return m[1];
};
const clearing = grab("ORDERBOOK_CLEARING") as Hex;
const token = grab("ORDERBOOK_TOKEN") as Hex;
const adapter = grab("ORDERBOOK_ADAPTER") as Hex;
const deployBlock = Number(await pub.getBlockNumber()) - 4;

const wallet = createWalletClient({ account: owner, chain: giwa as any, transport });
const send = async (address: Hex, abi: any, functionName: string, args: unknown[]) => {
  const hash = await wallet.writeContract({ address, abi, functionName, args } as any);
  return pub.waitForTransactionReceipt({ hash });
};

// Team maker inventory from the genesis treasury (the owner on local).
await send(token, tokenAbi, "transfer", [maker.address, 1_000_000n * USDC]);

// Index for strikes: Deribit's BTC index (local only).
let index = Number(process.env.LOCAL_INDEX ?? 0);
if (!index) {
  // Deribit's index when reachable, else Coinbase spot (local strike grid only).
  try {
    const r = await fetch("https://www.deribit.com/api/v2/public/get_index_price?index_name=btc_usd", { signal: AbortSignal.timeout(4_000) });
    index = Number(((await r.json()) as any).result.index_price);
  } catch {
    const r = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", { signal: AbortSignal.timeout(4_000) });
    index = Number(((await r.json()) as any).data.amount);
  }
}
const atm = Math.round(index / 1000) * 1000;
const strikes = [-2000, -1000, 0, 1000, 2000].map((d) => atm + d);

const now = Math.floor(Date.now() / 1000);
const nextFriday = (() => {
  const d = new Date();
  d.setUTCHours(8, 0, 0, 0);
  const add = (5 - d.getUTCDay() + 7) % 7 || (d.getTime() / 1000 <= now ? 7 : 0);
  d.setUTCDate(d.getUTCDate() + add);
  return Math.floor(d.getTime() / 1000);
})();
const demo = Math.ceil((now + 45 * 60) / 60) * 60;
const p1 = demo + 10 * 60;

const listed: { id: number; expiry: number; strike: number; isCall: boolean; role: string }[] = [];
const list = async (expiry: number, strike: number, isCall: boolean, role: string) => {
  // Listing floor (product change): no call below half the index.
  if (isCall && strike < 0.5 * index) return;
  const rc = await send(clearing, clearingAbi, "listSeries", [BigInt(expiry), BigInt(strike), isCall]);
  const ev = parseEventLogs({ abi: clearingAbi, logs: rc.logs, eventName: "SeriesListed" })[0] as any;
  listed.push({ id: Number(ev.args.seriesId), expiry, strike, isCall, role });
};
for (const k of strikes) {
  await list(nextFriday, k, true, "weekly");
  await list(nextFriday, k, false, "weekly");
}
for (const k of strikes) {
  await list(demo, k, true, "short_demo");
  await list(demo, k, false, "short_demo");
}
await list(p1, atm, true, "p1_demo");

const deployment = {
  rpcUrl,
  clearing,
  token,
  adapter,
  deployBlock,
  ownerKey: ANVIL_KEYS[0],
  fillerKey: ANVIL_KEYS[1],
  makerKey: ANVIL_KEYS[2],
  keeperKey: ANVIL_KEYS[3],
  mockOracle: process.env.MOCK_ORACLE === "1",
  index,
  series: listed,
};
mkdirSync(dirname(LOCAL_DEPLOYMENT_FILE), { recursive: true });
writeFileSync(LOCAL_DEPLOYMENT_FILE, JSON.stringify(deployment, null, 2));
console.log(`clearing ${clearing}\ntoken    ${token}\nadapter  ${adapter}\nseries   ${listed.length} (index ${index.toFixed(0)})`);
console.log(`written  ${LOCAL_DEPLOYMENT_FILE}`);
