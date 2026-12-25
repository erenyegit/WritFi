/**
 * List series on the clearing contract (owner only). Dry run by default: it
 * prints the plan and sends nothing. Applies the listing floor (product
 * change): no call with a strike below half the index at listing time.
 *
 *   OWNER_PRIVATE_KEY=… RPC_URL=… CLEARING_ADDRESS=… \
 *     node scripts/list-series.ts --weekly --short 45 --offsets -2000,-1000,0,1000,2000 [--index 60000] [--broadcast]
 *
 * --weekly is the next Friday 08:00 UTC (the one after, from Friday 07:00 UTC
 * on). --weekly-on 2026-12-11 lists the weekly of that Friday instead, so the
 * next week's book can be listed days before the current one expires.
 *
 * The index comes from --index, else Pyth (PYTH_API_KEY), else the run stops.
 * Broadcast sends one listing at a time from a local nonce, so a lagging RPC
 * cannot hand out a stale one; a "nonce too low" is retried after checking
 * that the series did not land meanwhile.
 */
import { createPublicClient, createWalletClient, http, parseEventLogs, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { clearingAbi } from "../shared/abi.ts";
import { CHAIN_ID, instrumentName, type Address } from "../shared/orders.ts";
import { giwa } from "../src/chain.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const rpcUrl = process.env.RPC_URL ?? "https://sepolia-rpc.giwa.io";
const clearing = process.env.CLEARING_ADDRESS as Address;
const key = process.env.OWNER_PRIVATE_KEY as Hex | undefined;
if (!clearing) throw new Error("CLEARING_ADDRESS is required");

const chain = { ...giwa, rpcUrls: { default: { http: [rpcUrl] } } } as const;
const pub = createPublicClient({ chain: chain as any, transport: http(rpcUrl) });
if ((await pub.getChainId()) !== CHAIN_ID) throw new Error(`RPC is not chain ${CHAIN_ID}`);

async function index(): Promise<{ value: number; source: string }> {
  const fromArg = opt("index");
  if (fromArg !== undefined) {
    const value = Number(fromArg);
    if (!(value > 0 && Number.isFinite(value))) throw new Error(`--index ${fromArg}: a price above 0 is needed`);
    return { value, source: "--index" };
  }
  if (process.env.PYTH_API_KEY) {
    const url = `${process.env.HERMES_URL || "https://pyth.dourolabs.app/hermes"}/v2/updates/price/latest?ids[]=e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43&parsed=true`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.PYTH_API_KEY}` } });
    if (!r.ok) throw new Error(`Pyth ${r.status}`);
    const p = ((await r.json()) as any).parsed[0].price;
    const value = Number(p.price) * 10 ** Number(p.expo);
    if (!(value > 0 && Number.isFinite(value))) throw new Error("Pyth gave no usable price");
    return { value, source: "pyth" };
  }
  throw new Error("no index: pass --index or set PYTH_API_KEY");
}

const idx = await index();
const now = Number((await pub.getBlock({ blockTag: "latest" })).timestamp);
const atm = Math.round(idx.value / 1000) * 1000;
// Each strike once, whatever the list repeats: two series with one name cannot be told apart in the terminal.
const offsets = [
  ...new Set(
    (opt("offsets") ?? "-2000,-1000,0,1000,2000").split(",").map((raw) => {
      const off = raw.trim() === "" ? NaN : Number(raw);
      if (!Number.isInteger(off)) throw new Error(`--offsets: "${raw}" is not a whole number`);
      if (atm + off <= 0) throw new Error(`--offsets: ${off} from ${atm} is not a strike above 0`);
      return off;
    }),
  ),
];
const expiries: { t: number; kind: string }[] = [];
if (flag("weekly")) {
  const d = new Date(now * 1000);
  d.setUTCHours(8, 0, 0, 0);
  let add = (5 - d.getUTCDay() + 7) % 7;
  if (add === 0 && d.getTime() / 1000 <= now + 3600) add = 7;
  d.setUTCDate(d.getUTCDate() + add);
  expiries.push({ t: Math.floor(d.getTime() / 1000), kind: "weekly" });
}
const weeklyOn = opt("weekly-on");
if (weeklyOn) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weeklyOn)) throw new Error("--weekly-on takes a date, YYYY-MM-DD");
  const d = new Date(`${weeklyOn}T08:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.getUTCDay() !== 5) throw new Error(`--weekly-on ${weeklyOn} is not a Friday`);
  const t = d.getTime() / 1000;
  if (t <= now + 3600) throw new Error(`--weekly-on ${weeklyOn}: that fixing is less than an hour away or past`);
  if (!expiries.some((e) => e.t === t)) expiries.push({ t, kind: "weekly" });
}
const shortMin = opt("short");
if (shortMin !== undefined) {
  const minutes = Number(shortMin);
  if (!(minutes > 0 && Number.isFinite(minutes))) throw new Error(`--short ${shortMin}: minutes above 0 are needed`);
  const t = Math.ceil((now + minutes * 60) / 60) * 60;
  if (!expiries.some((e) => e.t === t)) expiries.push({ t, kind: "short_demo" });
}
if (expiries.length === 0) throw new Error("nothing to list: pass --weekly, --weekly-on <date> and/or --short <minutes>");

const plan: { expiry: number; strike: number; isCall: boolean; name: string; kind: string; skipped?: string }[] = [];
for (const e of expiries) {
  for (const off of offsets) {
    const k = atm + off;
    for (const isCall of [true, false]) {
      const name = instrumentName(e.t, k, isCall);
      const skipped = isCall && k < 0.5 * idx.value ? "listing floor: call strike below half the index" : undefined;
      plan.push({ expiry: e.t, strike: k, isCall, name, kind: e.kind, skipped });
    }
  }
}

// Already on chain (a weekly listed in an earlier session): never listed twice.
const existing = new Map<string, number>();
let scanned = 0;
/** Read series ids not seen yet into `existing`. */
async function scan() {
  const count = Number(await pub.readContract({ address: clearing, abi: clearingAbi, functionName: "seriesCount" }));
  for (; scanned < count; scanned++) {
    const s = (await pub.readContract({ address: clearing, abi: clearingAbi, functionName: "getSeries", args: [BigInt(scanned)] })) as any;
    existing.set(`${Number(s.expiry)}:${Number(s.strike)}:${s.isCall}`, scanned);
  }
}
await scan();
for (const p of plan) {
  const id = existing.get(`${p.expiry}:${p.strike}:${p.isCall}`);
  if (id !== undefined && !p.skipped) p.skipped = `exists as series ${id}`;
}

console.log(`index ${idx.value.toFixed(2)} (${idx.source}) · chain time ${new Date(now * 1000).toISOString()}`);
// T in unix seconds too: the preflight's --anchors T,T+300 check needs it.
for (const p of plan) console.log(`${p.skipped ? "skip" : "list"}  ${p.name}  ${p.kind}  T=${p.expiry}${p.skipped ? `  (${p.skipped})` : ""}`);

if (!flag("broadcast")) {
  console.log("\ndry run: nothing sent. Add --broadcast to list these series.");
  process.exit(0);
}
if (!key) throw new Error("OWNER_PRIVATE_KEY is required with --broadcast");
const owner = privateKeyToAccount(key);
const wallet = createWalletClient({ account: owner, chain: chain as any, transport: http(rpcUrl) });
const pendingNonce = () => pub.getTransactionCount({ address: owner.address, blockTag: "pending" });
// Read once while nothing of the owner is in flight, then counted locally.
let nonce = await pendingNonce();
for (const p of plan) {
  if (p.skipped) continue;
  for (let attempt = 1; ; attempt++) {
    try {
      const hash = await wallet.writeContract({ address: clearing, abi: clearingAbi, functionName: "listSeries", args: [BigInt(p.expiry), BigInt(p.strike), p.isCall], nonce } as any);
      const r = await pub.waitForTransactionReceipt({ hash });
      nonce++;
      if (r.status !== "success") throw new Error(`listing ${p.name} reverted (${hash})`);
      const ev = parseEventLogs({ abi: clearingAbi, logs: r.logs, eventName: "SeriesListed" })[0] as any;
      console.log(`listed ${p.name} as series ${ev?.args?.seriesId} T=${p.expiry} (${hash})`);
      break;
    } catch (err) {
      // Refused before it was sent: nothing of it is in flight, so a retry is safe.
      if (attempt >= 3 || !/nonce too low|nonce has already been used/i.test(String((err as Error).message))) throw err;
      console.log(`${p.name}: ${String((err as Error).message).split("\n")[0]}; checking and retrying`);
      await new Promise((r) => setTimeout(r, 2_000));
      await scan();
      const id = existing.get(`${p.expiry}:${p.strike}:${p.isCall}`);
      if (id !== undefined) {
        console.log(`skip  ${p.name}  (listed meanwhile as series ${id})`);
        break;
      }
      nonce = Math.max(nonce, await pendingNonce());
    }
  }
}
