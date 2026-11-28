// Counts a beta from the chain alone, at one block: which outside wallets wrote
// their first position since the baseline, which of those positions have
// expired, which of them have settled and which are still open. It also lists
// every expired position still waiting for settlement, whoever wrote it. Read
// only, no key.
//
//   node web/scripts/beta-count.mjs <baseline.json> [--cohort <cohort.json>] [--internal <file>]
//
// baseline.json: startPositionId (nextPositionId when the beta began), with
// startBlock and startedAt for the record; team, the wallets that are ours; and
// participants, the wallets invited. Each entry is an address or
// { "address": ..., "role": ... }. --cohort takes the invited wallets from a
// snapshot written by cohort-snapshot.mjs instead, and names it in the report.
// Our own test wallets (web/scripts/testbots, INTERNAL_WRITERS on the server)
// are left out of every count like the team and reported apart: list them in
// the baseline's internal, or give --internal a file holding their addresses
// (any text: every 0x address in it is read, an INTERNAL_WRITERS= line too).
// Any writer not on the team list counts as outside, invited or not, and a
// wallet counts once however many positions it writes. RPC_URL overrides the
// public GIWA Sepolia endpoint.

import { readFileSync } from "node:fs";
import { createPublicClient, getAddress, http, parseAbi } from "viem";

const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const OPEN = 1;
const SETTLED = 2;

const abi = parseAbi([
  "function nextPositionId() view returns (uint256)",
  "function getPositions(uint256 fromId, uint256 count) view returns ((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium, uint64 settlementPrice, bool assigned, uint8 state)[])",
  "function getWriterPositionIds(address writer) view returns (uint256[])",
]);

const file = process.argv[2];
const flag = (name) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? (process.argv[at + 1] ?? "") : null;
};
const cohortFile = flag("--cohort");
const internalFile = flag("--internal");
if (!file || file.startsWith("--") || cohortFile === "" || internalFile === "") {
  console.error("usage: node web/scripts/beta-count.mjs <baseline.json> [--cohort <cohort.json>] [--internal <file>]");
  process.exit(2);
}
const base = JSON.parse(readFileSync(file, "utf8"));
const cohort = cohortFile ? JSON.parse(readFileSync(cohortFile, "utf8")) : null;
// getAddress throws on a malformed address or a broken checksum.
const addressOf = (entry) => getAddress(typeof entry === "string" ? entry : entry.address);
const team = new Set((base.team ?? []).map(addressOf));
const addressesIn = (text) => [...text.matchAll(/0x[0-9a-fA-F]{40}/g)].map((m) => getAddress(m[0].toLowerCase()));
const internal = new Set([
  ...(base.internal ?? []).map(addressOf),
  ...(internalFile ? addressesIn(readFileSync(internalFile, "utf8")) : []),
]);
// A widened snapshot lists everyone in under members, kept wallets that are not
// in its ranking included; an older one has only its ranking's selected wallets.
const cohortWallets = (c) => (Array.isArray(c.members) ? c.members : c.ranking.filter((r) => r.selected).map((r) => r.wallet));
const invited = new Set(cohort ? cohortWallets(cohort).map(addressOf) : (base.participants ?? []).map(addressOf));
const start = BigInt(base.startPositionId);
for (const a of invited) if (team.has(a)) console.error(`warning: ${a} is on both lists; it counts as team`);
for (const a of invited) if (internal.has(a)) console.error(`warning: ${a} is invited and internal; it counts as internal`);

const client = createPublicClient({ transport: http(process.env.RPC_URL || "https://sepolia-rpc.giwa.io") });
const at = await client.getBlockNumber();
const now = (await client.getBlock({ blockNumber: at })).timestamp;
const read = (functionName, args = []) => client.readContract({ address: CORE, abi, functionName, args, blockNumber: at });

const utc = (t) => new Date(Number(t) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const usd = (v) => `$${(Number(v) / 1e8).toLocaleString("en-US")}`;
const btc = (v) => `${Number(v) / 1e8} BTC`;

const next = await read("nextPositionId");
const rows = [];
for (let from = start; from < next; from += 200n) {
  const page = await read("getPositions", [from, 200n]);
  page.forEach((p, i) => rows.push({ ...p, id: from + BigInt(i), writer: getAddress(p.writer) }));
}
const ours = rows.filter((r) => internal.has(r.writer) && !team.has(r.writer));
const outside = rows.filter((r) => !team.has(r.writer) && !internal.has(r.writer));
const expired = (r) => r.expiry <= now;

// A first position: the wallet had written none before the baseline.
const writers = [...new Set(outside.map((r) => r.writer))];
const firstTimers = [];
for (const w of writers) {
  const ids = await read("getWriterPositionIds", [w]);
  if (ids.every((i) => i >= start)) firstTimers.push(w);
}

const out = [];
out.push(`### Beta count at block ${at} (${utc(now)})`, "");
out.push(
  `Since position #${start} (baseline block ${base.startBlock ?? "?"}, ${base.startedAt ?? "?"}). ${team.size} team wallets left out, ${internal.size} internal test wallets left out, ${invited.size} wallets invited.`,
  "",
);
if (cohort) {
  const how = cohort.keep
    ? `${cohort.counts?.kept ?? cohort.keep.count} kept from ${cohort.keep.file} and the top ${cohort.size} of the rest`
    : `top ${cohort.size}`;
  out.push(`Cohort ${cohort.cohortId}: snapshot ${cohort.snapshotAt}, ${how} by ${cohort.rule}.`, "");
}
out.push("| | Count |", "| --- | --- |");
out.push(
  `| Outside wallets that wrote their first position | ${firstTimers.length} (invited ${firstTimers.filter((w) => invited.has(w)).length}, not on the list ${firstTimers.filter((w) => !invited.has(w)).length}) |`,
);
out.push(`| Outside positions written | ${outside.length} |`);
out.push(`| Expired | ${outside.filter(expired).length} |`);
out.push(`| Expired and settled | ${outside.filter((r) => expired(r) && r.state === SETTLED).length} |`);
out.push(`| Expired, still open | ${outside.filter((r) => expired(r) && r.state === OPEN).length} |`);
out.push(`| Not expired yet | ${outside.filter((r) => !expired(r)).length} |`, "");
out.push(
  `Internal test wallets, not counted above: ${ours.length} positions from ${new Set(ours.map((r) => r.writer)).size} of ${internal.size} wallets (${ours.filter((r) => r.state === SETTLED).length} settled, ${ours.filter((r) => r.state === OPEN).length} open).`,
  "",
);

if (outside.length) {
  out.push("| # | Writer | Invited | Leg | Strike | Size | Expiry | State |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of outside) {
    const state = r.state === SETTLED ? `settled at ${usd(r.settlementPrice)}, ${r.assigned ? "assigned" : "kept"}` : expired(r) ? "expired, open" : "open";
    out.push(`| ${r.id} | \`${r.writer}\` | ${invited.has(r.writer) ? "yes" : "no"} | ${r.isPut ? "put" : "call"} | ${usd(r.strike)} | ${btc(r.qty)} | ${utc(r.expiry)} | ${state} |`);
  }
  out.push("");
}

// Everything Portfolio's "Settle expiry" would pick up now, team positions included.
const due = new Map();
for (const r of rows.filter((r) => r.state === OPEN && expired(r))) due.set(r.expiry, [...(due.get(r.expiry) ?? []), r.id]);
out.push("Waiting for settlement now, any writer:", "");
if (due.size) {
  out.push("| Expiry | Positions |", "| --- | --- |");
  for (const [e, ids] of [...due].sort(([a], [b]) => (a < b ? -1 : 1))) out.push(`| ${utc(e)} | ${ids.map((i) => `#${i}`).join(", ")} |`);
} else {
  out.push("none");
}
out.push("");

const idle = [...invited].filter((w) => !team.has(w) && !internal.has(w) && !writers.includes(w));
out.push(`Invited wallets with no position yet: ${idle.length ? idle.map((w) => `\`${w}\``).join(", ") : "none"}`);
console.log(out.join("\n"));
