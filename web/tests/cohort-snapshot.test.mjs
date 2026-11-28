import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "cohort-snapshot.mjs");
const HEADER =
  "rank,wallet,x_handle,x_post,x_followers,x_verified,x_created_at,referral_status,points,friends_qualified,friends_joined,referral_wp,invited_by,steps,joined_at,held";

const w = (hex) => "0x" + hex.padStart(40, "0");
const F = w("f1"); // farms referrals
const B = w("b2");
const A = w("a3");
const D = w("0b"); // ties C on points and joined_at; wins on the wallet
const C = w("0c");
const H = w("ee"); // hidden
const T = w("7e"); // team
const row = (o) =>
  [
    "",
    o.wallet,
    o.x ?? "",
    "",
    o.followers ?? "",
    "",
    o.xCreated ?? "",
    o.status ?? "",
    o.points,
    o.fq ?? 0,
    o.fj ?? 0,
    o.rwp ?? 0,
    o.by ?? "",
    o.steps ?? "waitlist follow_x",
    o.joined,
    o.held ? "yes" : "",
  ]
    .map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v))
    .join(",");

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "cohort-"));
  const rows = [
    row({ wallet: H, points: 5000, joined: "2026-10-30T08:00:00Z", held: true }),
    row({ wallet: T, points: 3000, joined: "2026-10-30T08:30:00Z" }),
    row({ wallet: F, points: 2100, rwp: 2000, fq: 6, fj: 6, joined: "2026-10-30T08:40:00Z", x: 'farm, "inc"' }),
    row({ wallet: B, points: 900, joined: "2026-10-30T09:00:00Z" }),
    row({ wallet: A, points: 900, joined: "2026-10-30T10:00:00Z" }),
    row({ wallet: C, points: 800, joined: "2026-10-30T11:00:00.000Z" }),
    row({ wallet: D, points: 800, joined: "2026-10-30T11:00:00.000Z" }),
    row({ wallet: "0x123", points: 9999, joined: "2026-10-30T07:00:00Z" }),
  ];
  // Six invites of F: within five minutes, X accounts two days apart, almost no followers, first step only.
  for (let i = 0; i < 6; i++) {
    rows.push(
      row({
        wallet: w(`10${i}`),
        points: 100,
        by: F,
        status: "qualified",
        steps: "waitlist",
        followers: i % 3,
        xCreated: `2026-09-0${1 + (i % 2)}T00:00:00Z`,
        joined: `2026-10-31T12:0${i}:00Z`,
      }),
    );
  }
  const csv = path.join(dir, "export.csv");
  writeFileSync(csv, [HEADER, ...rows].join("\n") + "\n");
  writeFileSync(path.join(dir, "team.txt"), `${T}\n`);
  return { dir, csv };
}

const run = (csv, dir, size) => {
  execFileSync("node", [SCRIPT, "--export", csv, "--size", String(size), "--team", path.join(dir, "team.txt"), "--at", "2026-11-24T09:00:00Z", "--out", path.join(dir, `out${size}`)], { encoding: "utf8" });
  const base = path.join(dir, `out${size}`, `lb-20261124-top${size}`);
  return {
    json: JSON.parse(readFileSync(`${base}.json`, "utf8")),
    md: readFileSync(`${base}-dry-run.md`, "utf8"),
    env: readFileSync(`${base}.env`, "utf8"),
  };
};

test("ranks by points, then joined_at, then wallet; leaves out hidden, team and broken rows", () => {
  const { dir, csv } = fixture();
  const { json, md, env } = run(csv, dir, 4);
  assert.deepEqual(json.ranking.slice(0, 5).map((r) => r.wallet), [F, B, A, D, C]);
  assert.equal(json.counts.hidden, 1);
  assert.equal(json.counts.team, 1);
  assert.equal(json.counts.invalidWallets, 1);
  assert.ok(!json.ranking.some((r) => r.wallet === H || r.wallet === T));
  assert.match(md, /Tie at the cut \| yes: rank 4 and 5 both have 800 points/);
  const line = env.split("\n").find((l) => l.startsWith("BETA_WRITERS="));
  assert.equal(line, `BETA_WRITERS=${[F, B, A, D].join(",")}`);
  assert.ok(!/BETA_STATUS/.test(env.replace(/^#.*$/gm, "")), "the snapshot never opens the beta");
});

test("flags the referral cluster for review without dropping anyone", () => {
  const { dir, csv } = fixture();
  const { json, md } = run(csv, dir, 4);
  const farmer = json.ranking.find((r) => r.wallet === F);
  assert.ok(farmer.selected, "a flag is not a removal");
  for (const want of [/most points from referrals/, /burst/, /only the first step/, /created close together/, /almost no X followers/]) {
    assert.ok(farmer.flags.some((f) => want.test(f)), `missing ${want}`);
  }
  const invitee = json.ranking.find((r) => r.wallet === w("100"));
  assert.ok(invitee.flags.includes("invited by a flagged account"));
  assert.match(md, /Not reviewed or approved/);
  assert.match(md, /@farm, "inc"/, "quoted CSV fields survive");
});

test("widening from a newer export with --keep keeps everyone in and adds the top of the rest", () => {
  const { dir, csv } = fixture();
  run(csv, dir, 2); // the first cohort: F and B
  const firstJson = path.join(dir, "out2", "lb-20261124-top2.json");
  // Two days on: B fell behind and C climbed past everyone.
  const newer = path.join(dir, "newer.csv");
  writeFileSync(
    newer,
    readFileSync(csv, "utf8")
      .split("\n")
      .map((l) => (l.startsWith(`,${B},`) ? l.replace(",900,", ",100,") : l.startsWith(`,${C},`) ? l.replace(",800,", ",5000,") : l))
      .join("\n"),
  );
  const keep = (from, out) => {
    execFileSync("node", [SCRIPT, "--export", newer, "--keep", from, "--size", "2", "--team", path.join(dir, "team.txt"), "--at", "2026-11-26T09:00:00Z", "--out", path.join(dir, out)], { encoding: "utf8" });
    const base = path.join(dir, out, "lb-20261126-plus2");
    return { json: JSON.parse(readFileSync(`${base}.json`, "utf8")), md: readFileSync(`${base}-dry-run.md`, "utf8"), env: readFileSync(`${base}.env`, "utf8") };
  };
  const writers = (env) => env.split("\n").find((l) => l.startsWith("BETA_WRITERS=")).slice("BETA_WRITERS=".length).split(",");

  const fromJson = keep(firstJson, "plus-json");
  assert.deepEqual(writers(fromJson.env), [F, B, C, A], "B stays in after falling; C and A are added");
  assert.deepEqual(fromJson.json.members, [F, B, C, A]);
  assert.equal(fromJson.json.counts.kept, 2);
  assert.equal(fromJson.json.counts.selected, 2);
  assert.ok(fromJson.json.ranking.find((r) => r.wallet === B).kept);

  // The server's list pasted as text, with a team wallet added by hand: it stays in and is not added twice.
  const pasted = path.join(dir, "current-writers.txt");
  writeFileSync(pasted, `BETA_WRITERS=${F},${B},${T}\n`);
  const fromText = keep(pasted, "plus-text");
  assert.deepEqual(writers(fromText.env), [F, B, T, C, A]);
  assert.match(fromText.md, /on the team list/, "the dry run points at a kept team wallet");
  assert.match(fromText.md, /Kept \| 3 from current-writers\.txt/);
});

test("--keep refuses an empty, cut or unreadable list and writes nothing; repeats count once", () => {
  const { dir, csv } = fixture();
  const attempt = (name, content) => {
    const from = path.join(dir, name);
    writeFileSync(from, content);
    const out = path.join(dir, `out-${name}`);
    const r = spawnSync("node", [SCRIPT, "--export", csv, "--keep", from, "--size", "2", "--at", "2026-11-24T09:00:00Z", "--out", out], { encoding: "utf8" });
    return { status: r.status, stderr: r.stderr, wrote: existsSync(out) && readdirSync(out).length > 0, out };
  };
  for (const [name, content, why] of [
    ["empty.txt", "", /no wallet in it/],
    ["blank-line.txt", "BETA_WRITERS=\n", /no wallet in it/],
    ["cut.txt", `BETA_WRITERS=${F},0x123\n`, /1 entry is not a full wallet address/],
    ["not-json.json", "{ members: [", /not valid JSON/],
    ["no-list.json", JSON.stringify({ cohortId: "x" }), /neither members nor a ranking/],
    ["bad-member.json", JSON.stringify({ members: [F, "0xabc"] }), /not a full wallet address/],
    ["empty-members.json", JSON.stringify({ members: [] }), /no wallet in it/],
  ]) {
    const r = attempt(name, content);
    assert.equal(r.status, 1, `${name} should stop the run`);
    assert.match(r.stderr, why, name);
    assert.match(r.stderr, /Nothing was written/, name);
    assert.ok(!r.wrote, `${name} wrote output`);
  }

  // The same wallet twice, in two cases, in text and in a snapshot: kept once.
  for (const [name, content] of [
    ["repeats.txt", `BETA_WRITERS=${F},${B},${F.toUpperCase().replace("0X", "0x")}\n${B}\n`],
    ["repeats.json", JSON.stringify({ members: [F, B, F.toUpperCase().replace("0X", "0x")] })],
  ]) {
    const r = attempt(name, content);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const env = readFileSync(path.join(r.out, "lb-20261124-plus2.env"), "utf8").replace(/^#.*$/gm, "");
    const list = env.match(/^BETA_WRITERS=(.*)$/m)[1].split(",");
    assert.equal(list.length, new Set(list.map((x) => x.toLowerCase())).size, `${name} kept a repeat`);
    assert.deepEqual(list.slice(0, 2), [F, B]);
    assert.match(readFileSync(path.join(r.out, "lb-20261124-plus2-dry-run.md"), "utf8"), /repeated entr(y|ies) counted once/);
  }
});

test("the same file gives the same snapshot, and a bigger cohort keeps everyone already in", () => {
  const { dir, csv } = fixture();
  const first = run(csv, dir, 4).json;
  const again = run(csv, dir, 4).json;
  assert.deepEqual(again, first);
  const wider = run(csv, dir, 6).json;
  const picked = (j) => j.ranking.filter((r) => r.selected).map((r) => r.wallet);
  assert.deepEqual(picked(wider).slice(0, 4), picked(first));
  assert.equal(picked(wider).length, 6);
});

test("an export's internal test wallet is left out like a hidden account", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cohort-internal-"));
  const I = w("1e"); // ours: the most points, not held, marked internal
  const lines = [
    `${HEADER},internal`,
    `${row({ wallet: I, points: 9000, joined: "2026-10-30T07:00:00Z" })},yes`,
    `${row({ wallet: B, points: 900, joined: "2026-10-30T09:00:00Z" })},`,
    `${row({ wallet: A, points: 800, joined: "2026-10-30T10:00:00Z" })},`,
  ];
  const csv = path.join(dir, "export.csv");
  writeFileSync(csv, lines.join("\n") + "\n");
  writeFileSync(path.join(dir, "team.txt"), "");
  const { json } = run(csv, dir, 1);
  assert.deepEqual(json.members.map((m) => m.toLowerCase()), [B.toLowerCase()]);
});
