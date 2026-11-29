/**
 * P1–P7 evidence on the preview, read-only. Take a snapshot before a test
 * session, run the session (MetaMask), then report what happened on chain
 * since the snapshot: balance changes per account against the expected
 * values, every trade, deposit, withdrawal, cancel and session event with an
 * explorer link, and each settlement (kind, price, minutes after T, the
 * keeper's transaction and its sender, the per-account settlement). With
 * PYTH_API_KEY set, every settlement price is also checked against Hermes'
 * tick at the anchor; with KEEPER_ADDRESS set (the keeper address from the
 * matcher's /health), every settlement transaction must come from it.
 *
 *   RPC_URL=… CLEARING_ADDRESS=0x… TOKEN_ADDRESS=0x… ACCOUNTS=alice=0x…,bob=0x…
 *     node matcher/scripts/evidence.ts snapshot <before.json>
 *     node matcher/scripts/evidence.ts report <before.json> --expect expected.json [--md report.md] [--json]
 *
 * expected.json: { "alice": { "free": "24983.000000", "positions": { "3": 1 } } }
 * Every account in ACCOUNTS needs both: free = clearing balance minus locked,
 * in tUSDC with at most 6 decimals, compared exactly in token units; and
 * positions = the complete set of non-zero positions (series id to lots, long
 * positive; {} means flat). A position the file does not list must be 0.
 *
 * Every state read of one run is pinned to one block. The report refuses a
 * snapshot taken for another chain, clearing, token or account list. Exit 0
 * means VERIFIED: expectations were given, every one matched, and every
 * requested check (Hermes) succeeded. Anything else, including a value that
 * could not be checked, is NOT VERIFIED with exit 1. Nothing is sent; no key
 * is needed (PYTH_API_KEY only for the Hermes check).
 */
import { readFileSync, writeFileSync } from "node:fs";

import { createPublicClient, formatEther, getAddress, http, parseAbi, type Address } from "viem";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { CHAIN_ID, instrumentName } from "../shared/orders.ts";
import { giwa, safeError } from "../src/chain.ts";
import { fetchHermesUpdate } from "../src/keeper.ts";

const [cmd, file, ...rest] = process.argv.slice(2);
const opt = (name: string) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : undefined);

// Before anything can fail (settings, RPC, files): a report run that does not
// complete must never leave an earlier VERIFIED markdown report in place.
const md = cmd === "report" ? opt("md") : undefined;
if (md) writeFileSync(md, "# Preview evidence\n\n## Verdict\nNOT VERIFIED: the report did not complete.\n");
const env = process.env;
const rpcUrl = env.RPC_URL || "https://sepolia-rpc.giwa.io";
const clearing = (env.CLEARING_ADDRESS ?? "") as Address;
const token = (env.TOKEN_ADDRESS ?? "") as Address;
const explorer = (env.EXPLORER || "https://sepolia-explorer.giwa.io").replace(/\/$/, "");
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
if (!["snapshot", "report"].includes(cmd ?? "") || !file || !isAddr(clearing) || !isAddr(token)) {
  console.error("usage: CLEARING_ADDRESS=0x… TOKEN_ADDRESS=0x… ACCOUNTS=label=0x…,… node matcher/scripts/evidence.ts snapshot|report <file.json>");
  process.exit(2);
}
const accounts = (env.ACCOUNTS ?? "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x, i) => {
    const [label, addr] = x.includes("=") ? x.split("=").map((y) => y.trim()) : [`account${i + 1}`, x];
    return { label, address: addr as Address };
  });
const badAccount = accounts.find((a) => !isAddr(a.address));
if (!accounts.length || badAccount || new Set(accounts.map((a) => a.label)).size !== accounts.length) {
  console.error(badAccount ? `ACCOUNTS: ${badAccount.label} is not an address` : "ACCOUNTS is required (label=0x…, comma separated, unique labels)");
  process.exit(2);
}

const chain = { ...giwa, rpcUrls: { default: { http: [rpcUrl] } } } as const;
const pub = createPublicClient({ chain: chain as any, transport: http(rpcUrl, { retryCount: 2, timeout: 15_000 }) });
if ((await pub.getChainId()) !== CHAIN_ID) throw new Error(`RPC is not chain ${CHAIN_ID}`);

// ----------------------------------------------------- exact token amounts

const DECIMALS = 6;
/** tUSDC base units as an exact decimal string with all 6 decimals. */
function fmt(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = a.toString().padStart(DECIMALS + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -DECIMALS)}.${s.slice(-DECIMALS)}`;
}
/** "1991", "1991.5", "-10.000001" → base units; null if not a tUSDC amount with at most 6 decimals. */
function parseUsdc(x: unknown): bigint | null {
  const t = typeof x === "number" ? String(x) : x;
  if (typeof t !== "string") return null;
  const m = t.trim().match(/^(-?)(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const v = BigInt(m[2]) * 10n ** BigInt(DECIMALS) + BigInt((m[3] ?? "").padEnd(DECIMALS, "0") || "0");
  return m[1] ? -v : v;
}
const link = (hash: string) => `${explorer}/tx/${hash}`;
const c = { address: clearing, abi: clearingAbi } as const;

// ------------------------------------------------ state at one fixed block

async function stateAt(blockNumber: bigint) {
  const block = await pub.getBlock({ blockNumber });
  const at = { blockNumber };
  const count = Number(await pub.readContract({ ...c, functionName: "seriesCount", ...at }));
  const out: Record<string, any> = {};
  for (const a of accounts) {
    const [eth, wallet, balance, locked] = await Promise.all([
      pub.getBalance({ address: a.address, ...at }),
      pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [a.address], ...at }) as Promise<bigint>,
      pub.readContract({ ...c, functionName: "balance", args: [a.address], ...at }) as Promise<bigint>,
      pub.readContract({ ...c, functionName: "locked", args: [a.address], ...at }) as Promise<bigint>,
    ]);
    const positions: Record<string, number> = {};
    for (let id = 0; id < count; id++) {
      const p = (await pub.readContract({ ...c, functionName: "position", args: [BigInt(id), a.address], ...at })) as bigint;
      if (p !== 0n) positions[id] = Number(p);
    }
    out[a.label] = { address: a.address, eth: eth.toString(), wallet: wallet.toString(), balance: balance.toString(), locked: locked.toString(), positions };
  }
  return { version: 2, chainId: CHAIN_ID, at: new Date(Number(block.timestamp) * 1000).toISOString(), block: Number(blockNumber), clearing, token, seriesCount: count, accounts: out };
}

if (cmd === "snapshot") {
  const s = await stateAt(await pub.getBlockNumber());
  writeFileSync(file, JSON.stringify(s, null, 2));
  console.log(`snapshot at block ${s.block} (${s.at}) for ${accounts.map((a) => a.label).join(", ")} → ${file}`);
  process.exit(0);
}

// ------------------------------------------------------------------ report

const before = JSON.parse(readFileSync(file, "utf8"));
// The snapshot must belong to these settings; otherwise nothing below means anything.
const settingErrors: string[] = [];
if (before.version !== 2) settingErrors.push("the snapshot was written by an older version of this script; take a new one");
if (before.chainId !== CHAIN_ID) settingErrors.push(`chain ${before.chainId} in the snapshot, ${CHAIN_ID} here`);
if (String(before.clearing).toLowerCase() !== clearing.toLowerCase()) settingErrors.push(`clearing ${before.clearing} in the snapshot, ${clearing} here`);
if (String(before.token).toLowerCase() !== token.toLowerCase()) settingErrors.push(`token ${before.token} in the snapshot, ${token} here`);
const snapLabels = Object.keys(before.accounts ?? {});
for (const a of accounts) {
  const s = before.accounts?.[a.label];
  if (!s) settingErrors.push(`${a.label} is not in the snapshot`);
  else if (String(s.address).toLowerCase() !== a.address.toLowerCase()) settingErrors.push(`${a.label} is ${s.address} in the snapshot, ${a.address} here`);
}
for (const l of snapLabels) if (!accounts.some((a) => a.label === l)) settingErrors.push(`${l} is in the snapshot but not in ACCOUNTS`);
if (settingErrors.length) {
  const text = `NOT VERIFIED: the snapshot does not match the current settings:\n- ${settingErrors.join("\n- ")}`;
  if (md) writeFileSync(md, `# Preview evidence\n\n## Verdict\n${text}\n`);
  console.error(text);
  process.exit(1);
}

const nowBlock = await pub.getBlockNumber();
if (nowBlock < BigInt(before.block)) {
  const text = `NOT VERIFIED: the chain is at block ${nowBlock}, before the snapshot's block ${before.block}`;
  if (md) writeFileSync(md, `# Preview evidence\n\n## Verdict\n${text}\n`);
  console.error(text);
  process.exit(1);
}
const now = await stateAt(nowBlock);
const byAddr = new Map(accounts.map((a) => [a.address.toLowerCase(), a.label]));
const who = (addr: string) => byAddr.get(addr.toLowerCase()) ?? `${addr.slice(0, 6)}…${addr.slice(-4)}`;
const extraAbi = parseAbi(["event FallbackRecorded(uint256 indexed seriesId, uint64 price1e8)"]);
/** Every value that did not match or could not be checked. */
const problems: string[] = [];

// Logs between the two pinned blocks, in chunks the RPC accepts.
const logs: any[] = [];
for (let from = BigInt(before.block) + 1n; from <= nowBlock; from += 5_000n) {
  const to = from + 4_999n > nowBlock ? nowBlock : from + 4_999n;
  logs.push(...(await pub.getLogs({ address: clearing, events: [...(clearingAbi as any[]).filter((x) => x.type === "event"), ...extraAbi] as any, fromBlock: from, toBlock: to })));
}
const times = new Map<bigint, number>();
async function timeOf(bn: bigint) {
  if (!times.has(bn)) times.set(bn, Number((await pub.getBlock({ blockNumber: bn })).timestamp));
  return times.get(bn)!;
}
const series = new Map<number, { id: number; expiry: number; name: string }>();
async function ser(id: number) {
  if (!series.has(id)) {
    const s = (await pub.readContract({ ...c, functionName: "getSeries", args: [BigInt(id)], blockNumber: nowBlock })) as any;
    series.set(id, { id, expiry: Number(s.expiry), name: instrumentName(Number(s.expiry), Number(s.strike), s.isCall) });
  }
  return series.get(id)!;
}
const mine = (a?: string) => !!a && byAddr.has(a.toLowerCase());

const lines: string[] = [];
const json: Record<string, unknown> = { from: { block: before.block, at: before.at }, to: { block: Number(nowBlock), at: now.at } };
const out = (s = "") => lines.push(s);
out(`# Preview evidence`);
out(`From block ${before.block} (${before.at}) to ${nowBlock} (${now.at}) · clearing ${clearing} · token ${token}`);

// Balances, exact to the token unit.
out(`\n## Balances (tUSDC, at block ${nowBlock})`);
out(`| Account | Wallet | Clearing | Locked | Free | Free change | Positions (series: lots) | ETH |`);
out(`| --- | --- | --- | --- | --- | --- | --- | --- |`);
const balances: Record<string, unknown> = {};
for (const a of accounts) {
  const b = before.accounts[a.label];
  const n = now.accounts[a.label];
  const freeB = BigInt(b.balance) - BigInt(b.locked);
  const freeN = BigInt(n.balance) - BigInt(n.locked);
  const change = freeN - freeB;
  balances[a.label] = { wallet: fmt(BigInt(n.wallet)), balance: fmt(BigInt(n.balance)), locked: fmt(BigInt(n.locked)), free: fmt(freeN), free_change: fmt(change), positions: n.positions };
  const pos = Object.entries<number>(n.positions).map(([id, lots]) => `${id}: ${lots}`).join(", ") || "flat";
  out(`| ${a.label} | ${fmt(BigInt(n.wallet))} | ${fmt(BigInt(n.balance))} | ${fmt(BigInt(n.locked))} | ${fmt(freeN)} | ${change >= 0n ? "+" : ""}${fmt(change)} | ${pos} | ${formatEther(BigInt(n.eth))} |`);
}
json.balances = balances;

// Expected vs actual: exact comparison; anything that cannot be checked is a problem, not a skip.
const expectFile = opt("expect");
out(`\n## Expected vs actual`);
if (!expectFile) {
  problems.push("no --expect file: nothing was compared");
  out(`No expected values given.`);
} else {
  let exp: any;
  try {
    exp = JSON.parse(readFileSync(expectFile, "utf8"));
  } catch (err) {
    problems.push(`cannot read ${expectFile}: ${safeError(err)}`);
  }
  if (exp !== undefined && (typeof exp !== "object" || exp === null || Array.isArray(exp) || !Object.keys(exp).length)) problems.push(`${expectFile} must map account labels to expected values`);
  else if (exp) {
    out(`| Account | Item | Expected | Actual | |`);
    out(`| --- | --- | --- | --- | --- |`);
    for (const label of Object.keys(exp)) {
      if (!now.accounts[label]) {
        problems.push(`cannot verify ${label}: not one of ACCOUNTS (${accounts.map((a) => a.label).join(", ")})`);
        out(`| ${label} | — | — | — | NOT VERIFIED: unknown account |`);
      }
    }
    for (const { label } of accounts) {
      const n = now.accounts[label];
      const e = exp[label];
      if (e === undefined) {
        problems.push(`cannot verify ${label}: no expectation in ${expectFile}`);
        out(`| ${label} | — | — | — | NOT VERIFIED: no expectation |`);
        continue;
      }
      const fields = e && typeof e === "object" && !Array.isArray(e) ? Object.keys(e) : [];
      const unknown = fields.filter((f) => f !== "free" && f !== "positions");
      if (unknown.length) {
        problems.push(`cannot verify ${label}: unknown field(s) ${unknown.join(", ")} (use "free" and "positions")`);
        out(`| ${label} | ${unknown.join(", ")} | — | — | NOT VERIFIED: unknown field |`);
      }
      // free: exact, in token units.
      const actualFree = BigInt(n.balance) - BigInt(n.locked);
      if (!fields.includes("free")) {
        problems.push(`cannot verify ${label}.free: missing`);
        out(`| ${label} | free | — | ${fmt(actualFree)} | NOT VERIFIED: missing |`);
      } else {
        const want = parseUsdc(e.free);
        if (want === null) {
          problems.push(`cannot verify ${label}.free: ${JSON.stringify(e.free)} is not a tUSDC amount with at most 6 decimals`);
          out(`| ${label} | free | ${JSON.stringify(e.free)} | ${fmt(actualFree)} | NOT VERIFIED: bad amount |`);
        } else {
          const ok = want === actualFree;
          if (!ok) problems.push(`${label}.free: expected ${fmt(want)}, actual ${fmt(actualFree)} (difference ${fmt(actualFree - want)})`);
          out(`| ${label} | free | ${fmt(want)} | ${fmt(actualFree)} | ${ok ? "match" : "MISMATCH"} |`);
        }
      }
      // positions: the complete set; a series not listed must be flat.
      if (!fields.includes("positions")) {
        problems.push(`cannot verify ${label}.positions: missing (use {} for flat)`);
        out(`| ${label} | positions | — | ${JSON.stringify(n.positions)} | NOT VERIFIED: missing |`);
        continue;
      }
      if (typeof e.positions !== "object" || e.positions === null || Array.isArray(e.positions)) {
        problems.push(`cannot verify ${label}.positions: must map series ids to lots ({} for flat)`);
        continue;
      }
      const listed = new Map<string, unknown>(Object.entries(e.positions));
      let bad = false;
      for (const [id, lots] of listed) {
        if (!/^(0|[1-9]\d*)$/.test(id) || Number(id) >= now.seriesCount || !Number.isInteger(lots)) {
          problems.push(`cannot verify ${label}.positions.${id}: ${!/^(0|[1-9]\d*)$/.test(id) || Number(id) >= now.seriesCount ? "no such series" : "lots must be a whole number"}`);
          out(`| ${label} | position ${id} | ${JSON.stringify(lots)} | — | NOT VERIFIED |`);
          bad = true;
        }
      }
      if (bad) continue;
      const ids = [...new Set([...listed.keys(), ...Object.keys(n.positions)])].sort((x, y) => Number(x) - Number(y));
      if (!ids.length) out(`| ${label} | positions | flat | flat | match |`);
      for (const id of ids) {
        const want = Number(listed.get(id) ?? 0);
        const actual = n.positions[id] ?? 0;
        const ok = actual === want;
        if (!ok) problems.push(`${label} position in ${(await ser(Number(id))).name}: expected ${want}${listed.has(id) ? "" : " (not listed)"}, actual ${actual}`);
        out(`| ${label} | position ${(await ser(Number(id))).name} | ${want}${listed.has(id) ? "" : " (not listed)"} | ${actual} | ${ok ? "match" : "MISMATCH"} |`);
      }
    }
  }
}

// Trades.
out(`\n## Trades`);
out(`| Time (UTC) | Series | Taker | Maker | Side (taker) | Lots | Price | Premium (tUSDC) | Transaction |`);
out(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
const trades: unknown[] = [];
for (const l of logs.filter((x) => x.eventName === "Trade" && (mine(x.args.taker) || mine(x.args.maker)))) {
  const s = await ser(Number(l.args.seriesId));
  const t = new Date((await timeOf(l.blockNumber)) * 1000).toISOString().slice(0, 19);
  // lots × price (USDC per BTC) × 0.01 BTC per lot, in token units.
  const premium = (BigInt(l.args.lots) * BigInt(l.args.price) * 10n ** BigInt(DECIMALS)) / 100n;
  trades.push({ time: t, series: s.name, taker: who(l.args.taker), maker: who(l.args.maker), taker_side: l.args.takerIsBuy ? "buy" : "sell", lots: Number(l.args.lots), price: Number(l.args.price), premium: fmt(premium), tx: link(l.transactionHash) });
  out(`| ${t} | ${s.name} | ${who(l.args.taker)} | ${who(l.args.maker)} | ${l.args.takerIsBuy ? "buy" : "sell"} | ${l.args.lots} | ${l.args.price} | ${fmt(premium)} | [${l.transactionHash.slice(0, 10)}…](${link(l.transactionHash)}) |`);
}
json.trades = trades;

// Account events.
out(`\n## Deposits, withdrawals, cancels and sessions`);
const acctEvents = ["Deposited", "Withdrawn", "FaucetCredited", "SessionAuthorized", "SessionRevoked", "EpochBumped", "OrderClosed"];
const evs: unknown[] = [];
for (const l of logs.filter((x) => acctEvents.includes(x.eventName) && mine(x.args.account))) {
  const t = new Date((await timeOf(l.blockNumber)) * 1000).toISOString().slice(0, 19);
  const detail = l.args.amount != null ? `${fmt(l.args.amount)} tUSDC` : l.args.key ? `key ${l.args.key}` : l.args.nonce != null ? `nonce ${l.args.nonce}` : "";
  evs.push({ time: t, event: l.eventName, account: who(l.args.account), detail, tx: link(l.transactionHash) });
  out(`- ${t} · ${l.eventName} · ${who(l.args.account)} ${detail} · ${link(l.transactionHash)}`);
}
if (!evs.length) out(`- none`);
json.account_events = evs;

// Settlement; with PYTH_API_KEY every price must equal Hermes' tick at its
// anchor, and with KEEPER_ADDRESS every settlement transaction must be the keeper's.
out(`\n## Settlement`);
const hermesRequested = !!env.PYTH_API_KEY;
const keeperAddr = (env.KEEPER_ADDRESS ?? "").trim();
if (keeperAddr && !isAddr(keeperAddr)) problems.push(`KEEPER_ADDRESS ${JSON.stringify(keeperAddr)} is not an address`);
const senders = new Map<string, string>();
/** Who sent a settlement transaction; checked against KEEPER_ADDRESS when given. */
async function sentBy(hash: string, what: string): Promise<string> {
  if (!senders.has(hash)) senders.set(hash, getAddress((await pub.getTransaction({ hash: hash as any })).from));
  const from = senders.get(hash)!;
  if (!keeperAddr || !isAddr(keeperAddr)) return ` · sent by ${from}`;
  if (from.toLowerCase() === keeperAddr.toLowerCase()) return ` · sent by the keeper ${from}`;
  problems.push(`${what}: sent by ${from}, not the keeper ${keeperAddr}`);
  return ` · NOT the keeper: sent by ${from}`;
}
const touched = new Set<number>([...logs.filter((x) => x.eventName === "Trade").map((x) => Number(x.args.seriesId))]);
for (const a of accounts) for (const id of Object.keys(before.accounts[a.label].positions ?? {})) touched.add(Number(id));
const settlements: unknown[] = [];
const kinds = ["normal", "fallback", "cancelled"];
for (const l of logs.filter((x) => (x.eventName === "SeriesFinalized" || x.eventName === "FallbackRecorded") && touched.has(Number(x.args.seriesId)))) {
  const s = await ser(Number(l.args.seriesId));
  const t = await timeOf(l.blockNumber);
  const kind = l.eventName === "FallbackRecorded" ? "fallback recorded" : kinds[Number(l.args.kind)] ?? `kind ${l.args.kind}`;
  const price1e8 = BigInt(l.args.price1e8);
  let hermes = hermesRequested ? "" : " · Hermes check not requested (no PYTH_API_KEY)";
  if (hermesRequested && kind !== "cancelled") {
    const anchor = l.eventName === "FallbackRecorded" || Number(l.args.kind) === 1 ? s.expiry + 300 : s.expiry;
    try {
      const h = await fetchHermesUpdate(env.HERMES_URL || "https://pyth.dourolabs.app/hermes", env.PYTH_API_KEY!, anchor);
      if (h.price1e8 === price1e8) hermes = " · equals Hermes' first tick at the anchor";
      else {
        hermes = ` · MISMATCH: Hermes' tick at the anchor is ${h.price1e8 == null ? "unknown" : (Number(h.price1e8) / 1e8).toFixed(8)}`;
        problems.push(`${s.name} ${kind}: settlement price ${(Number(price1e8) / 1e8).toFixed(8)} differs from Hermes (${h.price1e8 == null ? "no price in the answer" : (Number(h.price1e8) / 1e8).toFixed(8)})`);
      }
    } catch (err) {
      hermes = ` · NOT VERIFIED: Hermes check failed (${safeError(err)})`;
      problems.push(`${s.name} ${kind}: the requested Hermes check failed: ${safeError(err)}`);
    }
  }
  const extra = l.eventName === "SeriesFinalized" ? ` · deficit ${fmt(l.args.deficit)}, vault ${fmt(l.args.vaultDraw)}, minted ${fmt(l.args.minted)}` : "";
  const by = await sentBy(l.transactionHash, `${s.name} ${kind}`);
  settlements.push({ series: s.name, kind, price1e8: price1e8.toString(), minutes_after_expiry: ((t - s.expiry) / 60).toFixed(1), sender: senders.get(l.transactionHash), tx: link(l.transactionHash) });
  out(`- ${s.name} · ${kind} · ${(Number(price1e8) / 1e8).toFixed(8)} · ${((t - s.expiry) / 60).toFixed(1)} min after T${extra}${hermes}${by} · ${link(l.transactionHash)}`);
}
// A series finalized before the snapshot but settled to these accounts after it:
// its price is outside this range, so it cannot be checked here. Say so.
const finalizedInRange = new Set(logs.filter((x) => x.eventName === "SeriesFinalized").map((x) => Number(x.args.seriesId)));
for (const id of new Set(logs.filter((x) => x.eventName === "AccountSettled" && mine(x.args.account)).map((x) => Number(x.args.seriesId)))) {
  if (finalizedInRange.has(id)) continue;
  const s = await ser(id);
  if (hermesRequested) problems.push(`${s.name}: settlement price not checked against Hermes: the series was finalized before the snapshot (take the snapshot before the series expires)`);
  out(`- ${s.name} · finalized before the snapshot: its price is not in this report${hermesRequested ? " · NOT VERIFIED against Hermes" : ""}`);
}
for (const l of logs.filter((x) => x.eventName === "AccountSettled" && mine(x.args.account))) {
  const s = await ser(Number(l.args.seriesId));
  const t = await timeOf(l.blockNumber);
  const by = await sentBy(l.transactionHash, `${s.name} settlement of ${who(l.args.account)}`);
  settlements.push({ series: s.name, account: who(l.args.account), delta: fmt(l.args.delta), minutes_after_expiry: ((t - s.expiry) / 60).toFixed(1), sender: senders.get(l.transactionHash), tx: link(l.transactionHash) });
  out(`- ${s.name} · ${who(l.args.account)} settled ${l.args.delta >= 0n ? "+" : ""}${fmt(l.args.delta)} · ${((t - s.expiry) / 60).toFixed(1)} min after T${by} · ${link(l.transactionHash)}`);
}
if (!settlements.length) out(`- none in this range`);
json.settlements = settlements;

// Verdict.
const verified = problems.length === 0;
json.verdict = verified ? "VERIFIED" : "NOT VERIFIED";
json.problems = problems;
out(`\n## Verdict`);
out(verified ? `VERIFIED: every expected value matched${hermesRequested ? " and every settlement price equals Hermes" : ""}.` : `NOT VERIFIED:\n${problems.map((p) => `- ${p}`).join("\n")}`);

if (md) writeFileSync(md, lines.join("\n") + "\n");
console.log(rest.includes("--json") ? JSON.stringify(json, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) : lines.join("\n"));
process.exit(verified ? 0 : 1);
