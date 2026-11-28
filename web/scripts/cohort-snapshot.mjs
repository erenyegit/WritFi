#!/usr/bin/env node
// Builds the beta cohort from a leaderboard snapshot.
//
// Input is the CSV that Early access admin downloads (/early/admin): every
// account with its full wallet, as the team's own export. Nothing here reads
// the database or the chain, so it can run anywhere and changes nothing.
//
// The board's own rule ranks it: points high to low, then the earlier join,
// then the wallet itself as a last tie-break, so the same file always gives the
// same order. Hidden accounts and the team's wallets (--team) are left out. The
// top --size become the cohort; widening it later means a bigger --size on the
// same file, which keeps everyone already in.
//
// Written next to the CSV unless --out says otherwise (keep them out of the
// repository: they pair wallets with X accounts):
//   <cohort>.json         the snapshot: time, source hash, rule, full ranking
//   <cohort>-dry-run.md   the cohort for review, with referral patterns flagged
//   <cohort>.env          BETA_COHORT and BETA_WRITERS, for the server
//
// The flags only point a person at something to look at. Nothing is removed,
// hidden or banned here, and a flag is not a finding.
//
//   node web/scripts/cohort-snapshot.mjs --export <file.csv> --size 100
//        [--team team.txt] [--cohort <id>] [--at <ISO time>] [--out <dir>]
//
// Widening from a newer export: --keep names the wallets already in (an earlier
// <cohort>.json, whose selected wallets are read, or any file of addresses, such
// as the server's BETA_WRITERS pasted into a text file). They all stay in, as
// they are, and --size then counts the wallets added: the top of the newer
// ranking that are not kept already. Nobody already in can drop out this way.
//
//   node web/scripts/cohort-snapshot.mjs --export <newer.csv> --keep <current.txt> --size 200
//        [--team team.txt] [--cohort <id>] [--at <ISO time>] [--out <dir>]

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------- arguments
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith("--")) continue;
  args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true;
}
const usage = () => {
  console.error(
    "usage: node web/scripts/cohort-snapshot.mjs --export <file.csv> --size <n> [--keep <file>] [--team <file>] [--cohort <id>] [--at <ISO>] [--out <dir>]",
  );
  process.exit(2);
};
if (!args.export || !args.size) usage();
const size = Number(args.size);
if (!Number.isInteger(size) || size < 1) usage();

// ---------------------------------------------------------------- CSV
/** RFC 4180: quoted fields may hold commas, quotes ("") and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((f) => f !== ""));
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ""])));
}

const file = path.resolve(String(args.export));
const raw = readFileSync(file);
const sha256 = createHash("sha256").update(raw).digest("hex");
const rows = parseCsv(raw.toString("utf8"));
const need = ["wallet", "points", "joined_at", "held"];
for (const k of need) if (rows.length && !(k in rows[0])) throw new Error(`the CSV has no "${k}" column; is it the /early/admin download?`);

const readList = (p) =>
  new Set(
    readFileSync(path.resolve(p), "utf8")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^0x[0-9a-f]{40}$/.test(s)),
  );
const team = args.team ? readList(String(args.team)) : new Set();

/** Stops before anything is written: a widening from a bad list would leave people out. */
const fail = (why) => {
  console.error(`--keep: ${why}. Nothing was written.`);
  process.exit(1);
};

/**
 * The wallets already in, in their own order: an earlier snapshot's members
 * (or, for a first snapshot, its selected wallets), or every address in a text
 * file such as a pasted BETA_WRITERS= line. Every entry must be a full wallet
 * address: a cut or mistyped one stops the run instead of quietly dropping
 * someone, and so does a list with no wallet in it. Repeats are kept once.
 */
function readKept(p) {
  let text;
  try {
    text = readFileSync(path.resolve(p), "utf8");
  } catch {
    fail(`cannot read ${p}`);
  }
  let entries;
  if (p.endsWith(".json")) {
    let snap;
    try {
      snap = JSON.parse(text);
    } catch {
      fail(`${p} is not valid JSON`);
    }
    // A widened snapshot lists everyone in, kept wallets off the ranking included.
    entries = Array.isArray(snap?.members)
      ? snap.members
      : Array.isArray(snap?.ranking)
        ? snap.ranking.filter((e) => e?.selected).map((e) => e?.wallet)
        : fail(`${p} has neither members nor a ranking`);
  } else {
    // Every token that starts like an address has to be one.
    entries = text.split(/[\s,;="'`]+/).filter((t) => /^0x/i.test(t));
  }
  const bad = entries.filter((w) => typeof w !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(w));
  if (bad.length) {
    fail(`${bad.length} entr${bad.length === 1 ? "y is" : "ies are"} not a full wallet address (the first starts ${String(bad[0]).slice(0, 10)})`);
  }
  const seen = new Set();
  const wallets = entries.filter((w) => !seen.has(w.toLowerCase()) && seen.add(w.toLowerCase()));
  if (!wallets.length) fail(`${p} has no wallet in it; an empty list would widen from nobody`);
  return { wallets, repeats: entries.length - wallets.length };
}
const keepRead = args.keep ? readKept(String(args.keep)) : { wallets: [], repeats: 0 };
const kept = keepRead.wallets;
const keptKeys = new Set(kept.map((w) => w.toLowerCase()));

// ---------------------------------------------------------------- ranking
const bad = [];
const accounts = [];
for (const r of rows) {
  const wallet = r.wallet.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
    bad.push(wallet || "(empty)");
    continue;
  }
  accounts.push({
    wallet,
    key: wallet.toLowerCase(),
    points: Number(r.points) || 0,
    joinedAt: r.joined_at,
    joinedMs: Date.parse(r.joined_at),
    // An internal test wallet (an export's internal column) is left out like a hidden account.
    hidden: r.held.trim().toLowerCase() === "yes" || (r.internal ?? "").trim().toLowerCase() === "yes",
    x: r.x_handle || null,
    xFollowers: r.x_followers === "" ? null : Number(r.x_followers),
    xCreatedMs: r.x_created_at ? Date.parse(r.x_created_at) : null,
    referralStatus: r.referral_status || null,
    referralWp: Number(r.referral_wp) || 0,
    friendsQualified: Number(r.friends_qualified) || 0,
    friendsJoined: Number(r.friends_joined) || 0,
    invitedBy: r.invited_by ? r.invited_by.trim().toLowerCase() : null,
    steps: (r.steps || "").trim(),
  });
}
const hidden = accounts.filter((a) => a.hidden);
const teamRows = accounts.filter((a) => !a.hidden && team.has(a.key));
const eligible = accounts
  .filter((a) => !a.hidden && !team.has(a.key))
  .sort((a, b) => b.points - a.points || a.joinedMs - b.joinedMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  .map((a, i) => ({ ...a, rank: i + 1 }));
/** Added now: the top of the ranking, or with --keep the top that is not in already. */
const members = eligible.filter((a) => !keptKeys.has(a.key)).slice(0, size);
const memberKeys = new Set(members.map((m) => m.key));
const byKey = new Map(accounts.map((a) => [a.key, a]));
/** What today's export says about each kept wallet, for the dry run. */
const keptRows = kept.map((w) => {
  const a = byKey.get(w.toLowerCase());
  const rank = eligible.find((e) => e.key === w.toLowerCase())?.rank ?? null;
  const note = !a ? "not in this export" : a.hidden ? "hidden now" : team.has(a.key) ? "on the team list" : "";
  return { wallet: w, a, rank, note };
});

// ---------------------------------------------------------------- referral patterns
const MIN = 60_000;
const DAY = 86_400_000;
/** The most items inside any window of `span` over sorted times. */
function densest(times, span) {
  const t = times.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  let best = 0;
  for (let i = 0, j = 0; j < t.length; j++) {
    while (t[j] - t[i] > span) i++;
    best = Math.max(best, j - i + 1);
  }
  return best;
}
const inviteesOf = new Map();
for (const a of accounts) {
  if (!a.invitedBy) continue;
  inviteesOf.set(a.invitedBy, [...(inviteesOf.get(a.invitedBy) ?? []), a]);
}
const flagsOf = new Map();
const flag = (key, label) => flagsOf.set(key, [...(flagsOf.get(key) ?? []), label]);
for (const [referrer, invitees] of inviteesOf) {
  const burst = densest(invitees.map((i) => i.joinedMs), 10 * MIN);
  if (burst >= 3) flag(referrer, `invites joined in a burst (${burst} within 10 min)`);
  const qualified = invitees.filter((i) => i.referralStatus === "qualified");
  const thin = qualified.filter((i) => i.steps === "" || i.steps === "waitlist");
  if (qualified.length >= 5 && thin.length / qualified.length >= 0.8) {
    flag(referrer, `qualified invites that did only the first step (${thin.length} of ${qualified.length})`);
  }
  const ages = densest(invitees.map((i) => i.xCreatedMs), 3 * DAY);
  if (ages >= 3) flag(referrer, `invites' X accounts created close together (${ages} within 3 days)`);
  const counted = invitees.filter((i) => i.xFollowers !== null);
  const few = counted.filter((i) => i.xFollowers < 5);
  if (counted.length >= 3 && few.length / counted.length >= 0.5) {
    flag(referrer, `invites with almost no X followers (${few.length} of ${counted.length} under 5)`);
  }
}
for (const a of accounts) {
  if (a.points > 0 && a.referralWp / a.points >= 0.7 && a.referralWp >= 300) {
    flag(a.key, `most points from referrals (${Math.round((a.referralWp / a.points) * 100)}%)`);
  }
}
const flaggedReferrers = new Set([...flagsOf.keys()].filter((k) => inviteesOf.has(k)));
for (const a of accounts) {
  if (a.invitedBy && flaggedReferrers.has(a.invitedBy)) flag(a.key, "invited by a flagged account");
}

// ---------------------------------------------------------------- outputs
const snapshotAt = args.at ? new Date(String(args.at)).toISOString() : new Date(statSync(file).mtimeMs).toISOString();
const date = snapshotAt.slice(0, 10).replace(/-/g, "");
const cohortId = String(args.cohort ?? (kept.length ? `lb-${date}-plus${size}` : `lb-${date}-top${size}`));
const outDir = path.resolve(String(args.out ?? path.dirname(file)));
mkdirSync(outDir, { recursive: true });
const RULE = "points high to low, then earlier joined_at, then wallet (lowercase) A to Z; hidden accounts and team wallets left out";

const short = (w) => `${w.slice(0, 6)}…${w.slice(-4)}`;
const rest = eligible.filter((a) => !keptKeys.has(a.key));
const atCut = members.length === size && rest[size] && rest[size].points === members[size - 1].points;
const flaggedMembers = members.filter((m) => flagsOf.has(m.key));
/** Everyone in after this run: the kept wallets as they were, then the ones added. */
const everyone = [...kept, ...members.map((m) => m.wallet)];

const snapshot = {
  cohortId,
  snapshotAt,
  rule: RULE,
  size,
  source: { file: path.basename(file), sha256, rows: rows.length },
  ...(kept.length ? { keep: { file: path.basename(String(args.keep)), count: kept.length } } : {}),
  counts: {
    accounts: accounts.length,
    invalidWallets: bad.length,
    hidden: hidden.length,
    team: teamRows.length,
    eligible: eligible.length,
    kept: kept.length,
    selected: members.length,
  },
  members: everyone,
  ranking: eligible.map((a) => ({
    rank: a.rank,
    wallet: a.wallet,
    points: a.points,
    joinedAt: a.joinedAt,
    selected: memberKeys.has(a.key) || keptKeys.has(a.key),
    ...(keptKeys.has(a.key) ? { kept: true } : {}),
    flags: flagsOf.get(a.key) ?? [],
  })),
};
writeFileSync(path.join(outDir, `${cohortId}.json`), JSON.stringify(snapshot, null, 2) + "\n");

const md = [];
md.push(`# Beta cohort dry run: ${cohortId}`, "");
md.push("Not reviewed or approved: a proposal for a person to check before the beta opens.", "");
md.push("| | |", "| --- | --- |");
md.push(`| Snapshot | ${snapshotAt} |`);
md.push(`| Source | ${path.basename(file)} (${rows.length} rows, sha256 ${sha256.slice(0, 16)}…) |`);
md.push(`| Rule | ${RULE} |`);
md.push(`| Accounts | ${accounts.length}: ${hidden.length} hidden, ${teamRows.length} team, ${bad.length} without a valid wallet |`);
md.push(`| Ranked | ${eligible.length} |`);
if (kept.length) {
  const repeats = keepRead.repeats ? ` (${keepRead.repeats} repeated entr${keepRead.repeats === 1 ? "y" : "ies"} counted once)` : "";
  md.push(`| Kept | ${kept.length} from ${path.basename(String(args.keep))}, all staying in${repeats} |`);
}
md.push(`| ${kept.length ? "Added" : "Selected"} | ${members.length} of ${size} asked |`);
if (kept.length) md.push(`| Total | ${everyone.length}: ${kept.length} kept and ${members.length} added |`);
const tie = !atCut
  ? "no"
  : kept.length
    ? `yes: the last added and the next one both have ${members[size - 1].points} points; joined_at decides`
    : `yes: rank ${size} and ${size + 1} both have ${members[size - 1].points} points; joined_at decides`;
md.push(`| Tie at the cut | ${tie} |`);
md.push(`| ${kept.length ? "Added" : "Selected"} with a flag | ${flaggedMembers.length} |`, "");
if (kept.length) {
  const odd = keptRows.filter((k) => k.note);
  md.push("## Kept", "");
  md.push(`${kept.length} wallets stay in as they were. Today's rank is shown for the record only.`, "");
  if (odd.length) {
    md.push("| Wallet | Today | Note |", "| --- | --- | --- |");
    for (const k of odd) md.push(`| \`${k.wallet}\` | ${k.rank ?? "-"} | ${k.note} |`);
  } else md.push("Every kept wallet is in this export, ranked, not hidden and not on the team list.");
  md.push("");
}
md.push(kept.length ? "## Added" : "## Selected", "");
md.push("| Rank | Wallet | X | Points | Joined (UTC) | Friends | Steps | Flags |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
for (const m of members) {
  const flags = flagsOf.get(m.key) ?? [];
  md.push(
    `| ${m.rank} | \`${m.wallet}\` | ${m.x ? `@${m.x}` : ""} | ${m.points} | ${m.joinedAt.slice(0, 16).replace("T", " ")} | ${m.friendsQualified}/${m.friendsJoined} | ${m.steps.split(" ").filter(Boolean).length} | ${flags.join("; ")} |`,
  );
}
const flaggedRef = [...flaggedReferrers]
  .map((k) => ({ k, a: accounts.find((x) => x.key === k), n: inviteesOf.get(k).length }))
  .sort((x, y) => y.n - x.n);
md.push("", "## Referral patterns to look at", "");
if (!flaggedRef.length) md.push("None of the heuristics fired.");
for (const { k, a, n } of flaggedRef) {
  const sel = keptKeys.has(k)
    ? "kept"
    : a && memberKeys.has(k)
      ? kept.length
        ? "added"
        : "selected"
      : a?.hidden
        ? "hidden"
        : a
          ? `rank ${eligible.find((e) => e.key === k)?.rank ?? "-"}`
          : "not in the export";
  md.push(`- \`${a?.wallet ?? k}\` (${sel}), ${n} invites: ${flagsOf.get(k).join("; ")}`);
}
md.push(
  "",
  "Heuristics, from the export alone: invites joining within minutes of each other, qualified invites that did only the first step, invites' X accounts created within days of each other, invites with almost no followers, and accounts whose points come mostly from referrals. Look before acting; nothing here was changed.",
);
writeFileSync(path.join(outDir, `${cohortId}-dry-run.md`), md.join("\n") + "\n");

const env = [
  kept.length
    ? `# ${cohortId}: ${kept.length} kept from ${path.basename(String(args.keep))}, then the top ${members.length} of the rest of ${eligible.length} ranked at ${snapshotAt} (${RULE}).`
    : `# ${cohortId}: top ${members.length} of ${eligible.length} ranked at ${snapshotAt} (${RULE}).`,
  `# BETA_STATUS stays as it is: open the beta separately, once the cohort is reviewed.`,
  `BETA_COHORT=${cohortId}`,
  `BETA_WRITERS=${everyone.join(",")}`,
];
writeFileSync(path.join(outDir, `${cohortId}.env`), env.join("\n") + "\n");

if (kept.length) {
  console.log(`${cohortId}: ${eligible.length} ranked (${hidden.length} hidden, ${teamRows.length} team left out).`);
  console.log(`  kept, already in:  ${kept.length}${keepRead.repeats ? ` (${keepRead.repeats} repeats counted once)` : ""}`);
  console.log(`  added, new:        ${members.length} of ${size} asked`);
  console.log(`  total in BETA_WRITERS: ${everyone.length}`);
}
else console.log(`${cohortId}: ${members.length} selected of ${eligible.length} ranked (${hidden.length} hidden, ${teamRows.length} team left out).`);
console.log(`${flaggedMembers.length} selected wallet(s) carry a flag; ${flaggedRef.length} referrer(s) flagged.`);
if (bad.length) console.log(`${bad.length} row(s) without a valid wallet were skipped.`);
console.log(`Wrote ${cohortId}.json, ${cohortId}-dry-run.md and ${cohortId}.env to ${outDir}`);
console.log(`First and last selected: ${members[0] ? short(members[0].wallet) : "-"} … ${members.length ? short(members.at(-1).wallet) : "-"}`);
