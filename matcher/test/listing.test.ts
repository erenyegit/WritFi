/**
 * The series listing script (scripts/list-series.ts) on a local stack: the
 * dry run sends nothing and prints each series with its T in unix seconds;
 * the broadcast lists them; a second run skips what is already on chain; the
 * listing floor skips calls below half the index.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";

import { clearingAbi } from "../shared/abi.ts";
import { MATCHER_ROOT } from "../src/config.ts";
import { KEYS, Stack } from "./harness.ts";

let s: Stack;
before(async () => {
  s = await Stack.start("listing");
});
after(async () => s?.stop());

function run(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const p = spawn("node", ["scripts/list-series.ts", ...args], {
      cwd: MATCHER_ROOT,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, RPC_URL: s.rpcUrl, CLEARING_ADDRESS: s.clearing, OWNER_PRIVATE_KEY: KEYS[0] },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => done({ code: code ?? -1, out }));
  });
}
const count = async () => Number(await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "seriesCount" }));

test("R29 list-series: dry run prints T, broadcast lists, a second run skips existing series, the floor skips low calls", async () => {
  const args = ["--short", "45", "--index", "60000", "--offsets", "-31000,0"];
  const dry = await run(args);
  assert.equal(dry.code, 0, dry.out);
  assert.equal(await count(), 0, "the dry run sends nothing");
  const t = Number(dry.out.match(/T=(\d+)/)![1]);
  assert.match(dry.out, new RegExp(`list  BTC-\\S+-60000-C  short_demo  T=${t}`));
  assert.match(dry.out, new RegExp(`skip  BTC-\\S+-29000-C  short_demo  T=${t}  \\(listing floor`));
  assert.match(dry.out, /dry run: nothing sent/);

  const sent = await run([...args, "--broadcast"]);
  assert.equal(sent.code, 0, sent.out);
  const listed = [...sent.out.matchAll(/listed (\S+) as series (\d+) T=(\d+)/g)];
  assert.equal(listed.length, 3, sent.out); // 60000 call and put, 29000 put; the 29000 call is below the floor
  for (const [, , id, tt] of listed) {
    const ser = (await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "getSeries", args: [BigInt(id)] })) as any;
    assert.equal(Number(ser.expiry), Number(tt), "the printed T is the series' expiry on chain");
  }
  assert.equal(await count(), 3);

  // The same plan again (same minute): nothing is listed twice.
  const again = await run([...args, "--broadcast"]);
  assert.equal(again.code, 0, again.out);
  if (Number(again.out.match(/T=(\d+)/)![1]) === t) {
    assert.equal(await count(), 3, again.out);
    assert.match(again.out, /skip  BTC-\S+-60000-C  short_demo  T=\d+  \(exists as series \d+\)/);
  }
});

test("R29b list-series --weekly-on lists the weekly of a given Friday; a date that is not a Friday is refused", async () => {
  // A Friday 2 to 8 days ahead (the local chain runs on the wall clock).
  const d = new Date(Date.now() + 2 * 86_400_000);
  d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7));
  const day = d.toISOString().slice(0, 10);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8) / 1000;

  const bad = await run(["--weekly-on", new Date(d.getTime() + 86_400_000).toISOString().slice(0, 10), "--index", "60000"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /is not a Friday/);

  const before = await count();
  const args = ["--weekly-on", day, "--index", "60000", "--offsets", "0"];
  const dry = await run(args);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, new RegExp(`list  BTC-\\S+-60000-C  weekly  T=${t}`));
  assert.equal(await count(), before, "the dry run sends nothing");

  const sent = await run([...args, "--broadcast"]);
  assert.equal(sent.code, 0, sent.out);
  const listed = [...sent.out.matchAll(/listed (\S+) as series (\d+) T=(\d+)/g)];
  assert.equal(listed.length, 2, sent.out);
  for (const [, , id] of listed) {
    const ser = (await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "getSeries", args: [BigInt(id)] })) as any;
    assert.equal(Number(ser.expiry), t);
  }
});

test("R29c list-series: a strike or an expiry given twice is planned once; values that are not numbers are refused", async () => {
  const names = (out: string) => [...out.matchAll(/^list {2}(\S+)/gm)].map((m) => m[1]);
  const twice = await run(["--short", "45", "--index", "60000", "--offsets", "0,1000,0,1000"]);
  assert.equal(twice.code, 0, twice.out);
  assert.equal(names(twice.out).length, 2, twice.out);
  assert.equal(new Set(names(twice.out)).size, 2);
  const bad: [string[], RegExp][] = [
    [["--short", "45", "--index", "abc"], /--index abc/],
    [["--short", "45", "--index", "60000", "--offsets", "0,x"], /--offsets: "x" is not a whole number/],
    [["--short", "45", "--index", "60000", "--offsets", "-60000"], /is not a strike above 0/],
    [["--short", "soon", "--index", "60000"], /--short soon/],
  ];
  for (const [args, message] of bad) {
    const r = await run(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.out, message);
  }
});
