/**
 * Preview preflight: can this machine reach what the matcher and the keeper
 * need, with the keys it was given? Run it on the target server (for example
 * as a one-off command in the matcher container), first before the deploy and
 * again after the contracts are deployed with ORDERBOOK_ADAPTER set (the
 * address the deploy script prints), so the fetched settlement proofs are also
 * verified by the new adapter on chain.
 *
 *   PYTH_API_KEY=… RPC_URL=… [HERMES_URL=…] [DERIBIT_URL=…] [ORDERBOOK_ADAPTER=0x…]
 *   [OWNER_PRIVATE_KEY=… ORDERBOOK_DEPLOYER_PRIVATE_KEY=… FILLER_PRIVATE_KEY=… KEEPER_PRIVATE_KEY=… MAKER_PRIVATE_KEY=…]
 *     node matcher/scripts/preflight.ts [--json] [--anchors 1795950000,1795952700]
 *
 * It sends no transaction and writes nothing. Secret values are never
 * printed: keys show only as their public address, URLs only as their origin,
 * and every output line is scrubbed of the secret strings before it is
 * written. The same request code as the matcher (Feeds) and the keeper
 * (fetchHermesUpdate) is used, so a pass here means those calls work from
 * this machine.
 */
import { createPublicClient, encodeAbiParameters, formatEther, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { CHAIN_ID, type Address } from "../shared/orders.ts";
import { bsPrice, ivFor, markStatus } from "../shared/pricing.ts";
import { giwa } from "../src/chain.ts";
import type { Config } from "../src/config.ts";
import { Feeds } from "../src/feeds.ts";
import { fetchHermesUpdate } from "../src/keeper.ts";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const anchorsArg = argv.includes("--anchors") ? argv[argv.indexOf("--anchors") + 1] : undefined;

const env = process.env;
const rpcUrl = env.RPC_URL || "https://sepolia-rpc.giwa.io";
const hermesUrl = env.HERMES_URL || "https://pyth.dourolabs.app/hermes";
const deribitUrl = env.DERIBIT_URL || "https://www.deribit.com";
const pythApiKey = env.PYTH_API_KEY ?? "";
const adapter = (env.ORDERBOOK_ADAPTER || "") as Address;
const KEY_VARS = ["OWNER_PRIVATE_KEY", "ORDERBOOK_DEPLOYER_PRIVATE_KEY", "FILLER_PRIVATE_KEY", "KEEPER_PRIVATE_KEY", "MAKER_PRIVATE_KEY"] as const;

// ------------------------------------------------------------- output safety

// Keys, and any long path segment or query of a configured URL (RPC providers
// often put an API key in the path).
const urlParts = [rpcUrl, hermesUrl, deribitUrl].flatMap((u) => {
  try {
    const x = new URL(u);
    return [...x.pathname.split("/"), x.search.slice(1)].filter((p) => p.length >= 16);
  } catch {
    return [u];
  }
});
const secrets = [pythApiKey, ...KEY_VARS.map((k) => env[k] ?? ""), ...urlParts]
  .flatMap((v) => [v, v.replace(/^0x/, "")])
  .filter((v) => v.length >= 8)
  .sort((a, b) => b.length - a.length);
/** Remove every secret string and any URL query from a line. */
function scrub(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/g, "$1?[query hidden]");
}
const origin = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return "(invalid URL)";
  }
};
/** A short, secret-free reason for a failed call. */
function why(err: unknown): string {
  const e = err as any;
  const code = e?.cause?.code ?? e?.code ?? e?.cause?.errors?.[0]?.code;
  if (e?.name === "TimeoutError" || e?.name === "AbortError" || e?.cause?.name === "TimeoutError") return "timed out";
  if (code) return `network error ${code}`;
  if (e?.message === "fetch failed" && e?.cause?.message) return `network error: ${String(e.cause.message).slice(0, 120)}`;
  // Scrub the whole text first, so a cut below cannot split a secret.
  return scrub(String(e?.shortMessage ?? e?.message ?? e)).split("\n")[0].slice(0, 200);
}

type Level = "PASS" | "WARN" | "FAIL" | "SKIP";
/**
 * Required checks must all be PASS (that is the runbook's rule, and the exit
 * code follows it). The rest is informational: shown, never counted as passed.
 */
const required = new Set<string>(["runtime", "rpc", "key filler", "key keeper", "pyth index", "deribit iv", "mark weekly", "mark short", "clock"]);
const results: { check: string; level: Level; required: boolean; detail: string }[] = [];
function report(check: string, level: Level, detail: string) {
  const req = required.has(check);
  // A required check is either met or not: anything short of PASS is a FAIL.
  const lv: Level = req && level !== "PASS" ? "FAIL" : level;
  const r = { check, level: lv, required: req, detail: scrub(detail) };
  results.push(r);
  if (!asJson) console.log(scrub(`[${lv}] ${check.padEnd(16)} ${r.detail}${req ? "" : " (informational)"}`));
}
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- the checks

// Node runs the matcher's TypeScript directly (type stripping, 22.18 or later).
{
  const [maj, min] = process.versions.node.split(".").map(Number);
  report("runtime", maj > 22 || (maj === 22 && min >= 18) ? "PASS" : "FAIL", `Node ${process.versions.node} (needs 22.18 or later)`);
}

const chain = { ...giwa, rpcUrls: { default: { http: [rpcUrl] } } } as const;
const pub = createPublicClient({ chain: chain as any, transport: http(rpcUrl, { retryCount: 0, timeout: 8_000 }) });

let chainTime: number | null = null;
try {
  const { value: id, ms } = await timed(() => pub.getChainId());
  const block = await pub.getBlock({ blockTag: "latest" });
  chainTime = Number(block.timestamp);
  if (id !== CHAIN_ID) report("rpc", "FAIL", `chain id ${id}, expected ${CHAIN_ID} (${origin(rpcUrl)})`);
  else report("rpc", "PASS", `chain ${id} · block ${block.number} · ${ms} ms · ${origin(rpcUrl)}`);
} catch (err) {
  report("rpc", "FAIL", `${origin(rpcUrl)}: ${why(err)}`);
}

// Keys: public address, nonce and gas only. Separate keys per role (owner and
// deployer may be one key). Every address is resolved first, so a shared key
// is flagged whichever role comes first.
const role = (n: string) => (n === "ORDERBOOK_DEPLOYER_PRIVATE_KEY" ? "OWNER_PRIVATE_KEY" : n);
const addressOf = new Map<string, Address>();
for (const name of KEY_VARS) {
  try {
    if (env[name]) addressOf.set(name, privateKeyToAccount(env[name] as Hex).address);
  } catch {
    /* reported below */
  }
}
for (const name of KEY_VARS) {
  const v = env[name];
  const label = `key ${name.replace("ORDERBOOK_", "").replace("_PRIVATE_KEY", "").toLowerCase()}`;
  if (!v) {
    report(label, "SKIP", required.has(label) ? `${name} is not set; the matcher needs it` : "not set here");
    continue;
  }
  let address: Address;
  try {
    address = privateKeyToAccount(v as Hex).address;
  } catch {
    report(label, "FAIL", "not a valid private key");
    continue;
  }
  const dup = [...addressOf].filter(([other, addr]) => other !== name && role(other) !== role(name) && addr === address).map(([other]) => other).join(", ") || undefined;
  try {
    const [bal, nonce] = await Promise.all([pub.getBalance({ address }), pub.getTransactionCount({ address })]);
    // 0.001 ETH: about 120 fills at the cost measured on GIWA Sepolia (30 Nov 2026).
    const low = bal < 10n ** 15n;
    const level: Level = dup || low ? "WARN" : "PASS";
    report(label, level, `${address} · ${formatEther(bal)} ETH · nonce ${nonce}${low ? " · below 0.001 ETH" : ""}${dup ? ` · same address as ${dup}` : ""}`);
  } catch (err) {
    report(label, "FAIL", `${address}: ${why(err)}`);
  }
}

// The matcher's own request code with the preview settings.
const cfg = {
  indexSource: "pyth",
  ivSource: "deribit",
  hermesUrl,
  deribitUrl,
  pythApiKey,
  local: false,
} as unknown as Config;
const feeds = new Feeds(cfg);

if (!pythApiKey) {
  report("pyth index", "FAIL", "PYTH_API_KEY is not set");
} else {
  try {
    const { ms } = await timed(() => feeds.refreshIndex());
    const idx = feeds.index!;
    const age = now() - idx.time;
    const level: Level = idx.value > 1_000 && age <= 10 ? "PASS" : "FAIL";
    report("pyth index", level, `BTC/USD ${idx.value.toFixed(2)} · published ${age} s ago (limit 10 s) · ${ms} ms · ${origin(hermesUrl)}`);
  } catch (err) {
    report("pyth index", "FAIL", `${origin(hermesUrl)}: ${why(err)}`);
  }
}

// Settlement proofs as the keeper fetches them. Series can be settled until
// D = T + 7 days, so a 7-day-old proof must still be retrievable.
const anchors: { label: string; t: number }[] = anchorsArg
  ? anchorsArg.split(",").map((x) => ({ label: `t=${x}`, t: Number(x) }))
  : [
      { label: "1 h ago", t: now() - 3_600 },
      { label: "24 h ago", t: now() - 86_400 },
      { label: "7 d ago", t: now() - 7 * 86_400 },
    ];
for (const a of anchors) required.add(`hermes ${a.label}`);
const adapterResults: string[] = [];
let adapterOk = true;
if (adapter) required.add("adapter");
const adapterAbi = [
  {
    type: "function",
    name: "getSettlementPrice",
    stateMutability: "payable",
    inputs: [{ name: "expiry", type: "uint64" }, { name: "data", type: "bytes" }],
    outputs: [{ type: "uint64" }],
  },
] as const;
for (const a of anchors) {
  const label = `hermes ${a.label}`;
  if (!pythApiKey) {
    report(label, "FAIL", "PYTH_API_KEY is not set");
    continue;
  }
  try {
    const { value: p, ms } = await timed(() => fetchHermesUpdate(hermesUrl, pythApiKey, a.t));
    const lag = p.publishTime - a.t;
    const inWindow = p.publishTime > 0 && lag >= 0 && lag <= 60;
    report(label, inWindow ? "PASS" : "FAIL", `tick ${lag} s after the anchor${inWindow ? "" : " (outside the 60 s window)"} · ${(p.update.length - 2) / 2} bytes · ${ms} ms`);
    if (adapter) {
      try {
        const data = encodeAbiParameters([{ type: "bytes[]" }], [[p.update]]);
        const { result } = await pub.simulateContract({ address: adapter, abi: adapterAbi, functionName: "getSettlementPrice", args: [BigInt(a.t), data] });
        adapterResults.push(`${a.label}: verified ${(Number(result) / 1e8).toFixed(2)}`);
      } catch (err) {
        adapterResults.push(`${a.label}: REJECTED (${why(err)})`);
        adapterOk = false;
      }
    }
  } catch (err) {
    report(label, "FAIL", `${origin(hermesUrl)}: ${why(err)}`);
    if (adapter) {
      adapterResults.push(`${a.label}: no proof to check`);
      adapterOk = false;
    }
  }
}
// The new adapter must accept every proof the keeper will fetch (step 5).
if (!adapter) report("adapter", "SKIP", "ORDERBOOK_ADAPTER is not set: step 5 sets it after the contract deploy");
else report("adapter", adapterOk && adapterResults.length === anchors.length ? "PASS" : "FAIL", `${adapter} · ${adapterResults.join(" · ") || "nothing checked"}`);

// Deribit: the IV the matcher uses, and a mark for a weekly and a short series.
let deribitTime: number | null = null;
try {
  const { ms } = await timed(() => feeds.refreshIv());
  const smiles = feeds.smiles ?? [];
  const oldest = Math.min(...smiles.map((s) => s.sourceTime));
  report("deribit iv", "PASS", `${smiles.length} expiries with a usable smile · oldest quote ${now() - oldest} s old · ${ms} ms · ${origin(deribitUrl)}`);
  try {
    const r = await fetch(`${deribitUrl}/api/v2/public/get_index_price?index_name=btc_usd`, { signal: AbortSignal.timeout(5_000) });
    const body = (await r.json()) as any;
    const t = Math.floor(Number(body.usOut ?? body.usIn) / 1e6);
    if (r.ok && Number.isFinite(t) && t > 0) deribitTime = t; // the clock check needs a real reading
    const dIdx = Number(body.result?.index_price);
    if (!r.ok) report("index compare", "WARN", `Deribit index answered HTTP ${r.status}`);
    else if (!(dIdx > 0)) report("index compare", "WARN", "Deribit index: no price in the answer");
    else if (!feeds.index) report("index compare", "WARN", `Deribit ${dIdx.toFixed(2)} · no Pyth index to compare with`);
    else {
      const diff = (Math.abs(dIdx - feeds.index.value) / feeds.index.value) * 100;
      report("index compare", diff <= 1 ? "PASS" : "WARN", `Deribit ${dIdx.toFixed(2)} vs Pyth ${feeds.index.value.toFixed(2)} · ${diff.toFixed(2)}% apart`);
    }
  } catch (err) {
    report("index compare", "WARN", `Deribit index: ${why(err)}`);
  }
  // A fresh index for the marks: the IV and Deribit calls above take seconds.
  await feeds.refreshIndex().catch(() => undefined);
  if (feeds.index) {
    const t = now();
    const friday = new Date(t * 1000);
    friday.setUTCHours(8, 0, 0, 0);
    let add = (5 - friday.getUTCDay() + 7) % 7;
    if (add === 0 && friday.getTime() / 1000 <= t + 3_600) add = 7;
    friday.setUTCDate(friday.getUTCDate() + add);
    const strike = Math.round(feeds.index.value / 1_000) * 1_000;
    for (const s of [
      { label: "mark weekly", expiry: Math.floor(friday.getTime() / 1000) },
      { label: "mark short", expiry: t + 45 * 60 },
    ]) {
      const iv = ivFor(feeds.smiles, s.expiry, strike, t);
      const status = markStatus(t, feeds.index.time, feeds.index.value, iv);
      const mark = bsPrice(feeds.index.value, strike, iv.iv, s.expiry - t, true);
      report(
        s.label,
        status === "ok" ? "PASS" : "FAIL",
        `${new Date(s.expiry * 1000).toISOString().slice(0, 16)}Z ${strike} C · IV ${(iv.iv * 100).toFixed(1)}% (${iv.source}) · mark ${mark.toFixed(2)} · status ${status}`,
      );
    }
  } else {
    report("mark weekly", "FAIL", "no Pyth index to price with");
    report("mark short", "FAIL", "no Pyth index to price with");
  }
} catch (err) {
  report("deribit iv", "FAIL", `${origin(deribitUrl)}: ${why(err)}`);
  report("mark weekly", "FAIL", "no Deribit IV to price with");
  report("mark short", "FAIL", "no Deribit IV to price with");
}

// Clock: index freshness is 10 s and login timestamps allow 5 min. The chain's
// latest block trails by a block or two, so it gets a wider margin than the
// Deribit server time.
{
  try {
    chainTime = Number((await pub.getBlock({ blockTag: "latest" })).timestamp); // fresh, one round trip
  } catch {
    /* keep the earlier reading */
  }
  const t = now();
  const parts = [`chain ${chainTime == null ? "not measured" : `${t - chainTime} s`}`, `Deribit ${deribitTime == null ? "not measured" : `${t - deribitTime} s`}`];
  // Both readings are needed: a clock that was not compared is not a passed clock.
  const measured = chainTime != null && deribitTime != null;
  const off = !measured || Math.abs(t - chainTime!) > 15 || Math.abs(t - deribitTime!) > 3;
  report("clock", off ? "FAIL" : "PASS", `this server minus ${parts.join(", ")} (limits 15 s and 3 s)`);
}

// A required check that never ran (an earlier step failed) is not met.
for (const name of required) if (!results.some((r) => r.check === name)) report(name, "FAIL", "not run: an earlier step failed");

const req = results.filter((r) => r.required);
const unmet = req.filter((r) => r.level !== "PASS");
const info = results.filter((r) => !r.required && r.level !== "PASS");
const summary = [
  `Required: ${req.length - unmet.length} of ${req.length} passed${unmet.length ? ` · not met: ${unmet.map((r) => r.check).join(", ")}` : ""}.`,
  info.length ? `Informational, not counted as passed: ${info.map((r) => `${r.check} ${r.level}`).join(", ")}.` : "Informational: all PASS.",
  unmet.length ? "Result: NOT READY (exit 1)." : `Result: required checks passed (exit 0)${info.length ? "; read the informational lines above" : ""}.`,
];
if (asJson) console.log(scrub(JSON.stringify({ at: new Date().toISOString(), ready: !unmet.length, unmet: unmet.map((r) => r.check), informational: info.map((r) => r.check), results }, null, 2)));
else console.log(`\n${summary.join("\n")}`);
process.exit(unmet.length ? 1 : 0);
