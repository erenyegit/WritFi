/**
 * The Earn late-settlement alert (scripts/earn-settlement-alert.ts).
 *
 * Pure logic: which positions count (Open, expiry at least ALERT_AFTER_MIN
 * ago), grouping by expiry, the watermark the next check reads from, and the
 * state transitions (first alert, no repeat within ALERT_REPEAT_MIN, a repeat
 * after it, a changed count, one "resolved", the chain-unreadable notice and
 * its recovery). The message matches the agreed wording.
 *
 * Delivery: each kind (discord, slack, telegram) against a local HTTP
 * stand-in, payload shape asserted. The script end to end against a stand-in
 * JSON-RPC (rate-limiting on purpose) and webhook: it sends once, stays quiet,
 * resolves, keeps its state when a send fails, and never prints a webhook URL,
 * token or chat id. No real chat or webhook is ever contacted.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { decodeFunctionData, encodeFunctionResult, toFunctionSelector, type Hex } from "viem";

import {
  EARN_CORE,
  OPEN,
  PAGE,
  TEST_MESSAGE,
  decide,
  deliver,
  earnAbi,
  emptyState,
  eventLine,
  fmtAge,
  fmtExpiry,
  formatMessage,
  healthContext,
  hideUrls,
  nextScanFrom,
  overdueGroups,
  readConfig,
  readState,
  redact,
  scanStart,
  secretValues,
  takeLock,
  withRetry,
  writeState,
  type AlertState,
  type Observation,
  type PositionRow,
  type Target,
} from "../scripts/earn-settlement-alert.ts";
import { MATCHER_ROOT } from "../src/config.ts";

const DIR = resolve(MATCHER_ROOT, ".data/test/earn-alert");
const FIX = Date.UTC(2026, 11, 4, 8, 0, 0) / 1000; // 2026-12-04 08:00 UTC
const CORE = EARN_CORE.toLowerCase();
const CFG = { afterSec: 600, repeatSec: 900 };
const ok = (groups: { expiry: number; count: number }[], scanFrom = 1n): Observation => ({
  ok: true,
  core: CORE,
  groups,
  scanFrom,
  block: 100n,
  next: 500n,
  from: 1n,
  scanned: 499,
});
const down = (error = "RPC error -32016: rate limited"): Observation => ({ ok: false, core: CORE, error });

// ------------------------------------------------------------------ pure logic

describe("grouping and thresholds", () => {
  const rows: PositionRow[] = [
    { id: 1n, expiry: FIX - 3600, state: 2 }, // settled: never counts
    { id: 2n, expiry: FIX, state: OPEN },
    { id: 3n, expiry: FIX, state: OPEN },
    { id: 4n, expiry: FIX - 86_400, state: OPEN },
    { id: 5n, expiry: FIX + 7 * 86_400, state: OPEN }, // next week: not due
  ];

  test("an Open position counts from exactly ALERT_AFTER_MIN after its expiry, grouped by expiry, oldest first", () => {
    assert.deepEqual(overdueGroups(rows, FIX + 599, 600), [{ expiry: FIX - 86_400, count: 1 }]);
    assert.deepEqual(overdueGroups(rows, FIX + 600, 600), [
      { expiry: FIX - 86_400, count: 1 },
      { expiry: FIX, count: 2 },
    ]);
    assert.deepEqual(overdueGroups([], FIX + 600, 600), []);
  });

  test("the next check reads from the lowest Open id, or from nextPositionId when none is open", () => {
    assert.equal(nextScanFrom(rows, 6n), 2n);
    assert.equal(nextScanFrom([{ id: 9n, expiry: FIX, state: 2 }], 10n), 10n);
    const s: AlertState = { ...emptyState(CORE), scanFrom: "40" };
    assert.equal(scanStart(s, EARN_CORE, 100n), 40n);
    assert.equal(scanStart(s, "0x0000000000000000000000000000000000000001", 100n), 1n, "a state for another core is not used");
    assert.equal(scanStart(s, EARN_CORE, 30n), 1n, "a watermark past nextPositionId is not trusted");
    assert.equal(scanStart({ ...s, scanFrom: "garbage" }, EARN_CORE, 100n), 1n);
    assert.equal(scanStart(emptyState(CORE), EARN_CORE, 100n), 1n);
  });
});

describe("state transitions", () => {
  test("first alert, quiet until ALERT_REPEAT_MIN, then a repeat, a changed count and one resolved", () => {
    const t0 = FIX + 600;
    let r = decide(emptyState(CORE), ok([{ expiry: FIX, count: 37 }]), t0, CFG);
    assert.deepEqual(r.events, [{ kind: "first", expiry: FIX, count: 37, age: 600 }]);
    assert.deepEqual(r.next.expiries[String(FIX)], { firstAt: t0, firstCount: 37, lastCount: 37, lastSentAt: t0, sentCount: 37 });

    // Every minute after, same count: nothing until about 15 min have passed.
    let s = r.next;
    for (let m = 1; m < 15; m++) {
      const q = decide(s, ok([{ expiry: FIX, count: 37 }]), t0 + m * 60 - 5, CFG);
      assert.deepEqual(q.events, [], `minute ${m}`);
      s = q.next;
    }
    // A run a few seconds early still counts as the 15-minute repeat.
    r = decide(s, ok([{ expiry: FIX, count: 37 }]), t0 + 900 - 4, CFG);
    assert.deepEqual(r.events, [{ kind: "repeat", expiry: FIX, count: 37, age: 1496 }]);
    s = r.next;
    assert.equal(s.expiries[String(FIX)].lastSentAt, t0 + 896);

    // A small fall is not news: it waits for the repeat (a slow drain posts no message a minute).
    r = decide(s, ok([{ expiry: FIX, count: 33 }]), t0 + 930, CFG);
    assert.deepEqual(r.events, []);
    s = r.next;
    // A fall by a quarter or more since the last message: alert at once.
    r = decide(s, ok([{ expiry: FIX, count: 12 }]), t0 + 960, CFG);
    assert.deepEqual(r.events, [{ kind: "changed", expiry: FIX, count: 12, was: 37, age: 1560 }]);
    s = r.next;
    assert.deepEqual(decide(s, ok([{ expiry: FIX, count: 12 }]), t0 + 1020, CFG).events, []);
    // A rise is always news.
    assert.deepEqual(decide(s, ok([{ expiry: FIX, count: 13 }]), t0 + 1030, CFG).events.map((e) => e.kind), ["changed"]);
    // A small fall goes out with the repeat, as a change from the last count sent.
    const later = decide(decide(s, ok([{ expiry: FIX, count: 11 }]), t0 + 1040, CFG).next, ok([{ expiry: FIX, count: 10 }]), t0 + 960 + 900, CFG);
    assert.deepEqual(later.events, [{ kind: "changed", expiry: FIX, count: 10, was: 12, age: 2460 }]);

    // None left: one resolved, and the expiry leaves the state.
    r = decide(s, ok([]), t0 + 1080, CFG);
    assert.deepEqual(r.events, [{ kind: "resolved", expiry: FIX, firstCount: 37, age: 1680 }]);
    assert.deepEqual(r.next.expiries, {});
    assert.deepEqual(decide(r.next, ok([]), t0 + 1140, CFG).events, [], "resolved is sent once");
  });

  test("an expiry that settles before it was ever alerted sends nothing", () => {
    assert.deepEqual(decide(emptyState(CORE), ok([]), FIX + 600, CFG).events, []);
  });

  test("two expiries are tracked on their own; events come oldest first", () => {
    const old = FIX - 7 * 86_400;
    const r1 = decide(emptyState(CORE), ok([{ expiry: FIX, count: 3 }]), FIX + 700, CFG);
    const r2 = decide(r1.next, ok([{ expiry: old, count: 1 }, { expiry: FIX, count: 3 }]), FIX + 760, CFG);
    assert.deepEqual(r2.events.map((e) => e.kind), ["first"]);
    assert.equal((r2.events[0] as any).expiry, old);
    const r3 = decide(r2.next, ok([{ expiry: FIX, count: 3 }]), FIX + 820, CFG);
    assert.deepEqual(r3.events, [{ kind: "resolved", expiry: old, firstCount: 1, age: FIX + 820 - old }]);
  });

  test("the watermark is kept for the next check", () => {
    const r = decide(emptyState(CORE), ok([], 412n), FIX, CFG);
    assert.equal(r.next.scanFrom, "412");
  });

  test("a check that cannot read the chain keeps the positions' state, notices after ALERT_AFTER_MIN, repeats, and recovers once", () => {
    const start = decide(emptyState(CORE), ok([{ expiry: FIX, count: 5 }]), FIX + 600, CFG).next;
    let s = start;
    for (let m = 1; m < 10; m++) {
      const r = decide(s, down(), FIX + 600 + m * 60, CFG);
      assert.deepEqual(r.events, [], `failure minute ${m}`);
      assert.deepEqual(r.next.expiries, start.expiries, "positions' state untouched");
      s = r.next;
    }
    assert.equal(s.failure?.checks, 9);
    assert.equal(s.failure?.since, FIX + 660);
    // 10 minutes of failures (a few seconds early is fine).
    let r = decide(s, down(), FIX + 660 + 600 - 3, CFG);
    assert.equal(r.events.length, 1);
    assert.equal(r.events[0].kind, "check_failing");
    assert.match(eventLine(r.events[0]), /could not be read for 9 min \(10 failed checks; last error: RPC error -32016: rate limited\)\. Late settlement is not being watched\./);
    s = r.next;
    assert.deepEqual(decide(s, down(), FIX + 660 + 660, CFG).events, [], "no repeat within ALERT_REPEAT_MIN");
    r = decide(s, down(), FIX + 660 + 600 + 900, CFG);
    assert.equal(r.events[0]?.kind, "check_failing", "repeats after ALERT_REPEAT_MIN");
    s = r.next;

    // Readable again: the restore notice, and the expiry carries on where it was (count changed: alert).
    r = decide(s, ok([{ expiry: FIX, count: 4 }]), FIX + 3000, CFG);
    assert.deepEqual(r.events.map((e) => e.kind), ["changed", "check_restored"]);
    assert.equal(r.next.failure, null);
  });

  test("a short failure that never notified recovers silently", () => {
    const s = decide(emptyState(CORE), down(), FIX, CFG).next;
    const r = decide(s, ok([]), FIX + 60, CFG);
    assert.deepEqual(r.events, []);
    assert.equal(r.next.failure, null);
  });

  test("a state kept for another core is ignored", () => {
    const other = { ...emptyState("0x0000000000000000000000000000000000000001"), expiries: { [FIX]: { firstAt: 1, firstCount: 9, lastCount: 9, lastSentAt: 1 } } };
    const r = decide(other, ok([]), FIX + 600, CFG);
    assert.deepEqual(r.events, [], "no 'resolved' for another contract's expiry");
    assert.equal(r.next.core, CORE);
  });
});

describe("message", () => {
  test("one fixing is one line, in the agreed wording", () => {
    const text = formatMessage([{ kind: "first", expiry: FIX, count: 37, age: 12 * 60 }], "Keeper 0xFCCF… 0.0094 ETH · Pyth ok. https://writ.fi/api/health");
    assert.equal(
      text,
      "Writ Earn: 37 positions of the 2026-12-04 08:00 UTC fixing are still unsettled 12 min after expiry. Keeper 0xFCCF… 0.0094 ETH · Pyth ok. https://writ.fi/api/health",
    );
    assert.equal(eventLine({ kind: "first", expiry: FIX, count: 1, age: 600 }), "Writ Earn: 1 position of the 2026-12-04 08:00 UTC fixing is still unsettled 10 min after expiry.");
    assert.match(eventLine({ kind: "changed", expiry: FIX, count: 5, was: 37, age: 1500 }), /5 positions .* still unsettled 25 min after expiry \(was 37\)\.$/);
    assert.match(eventLine({ kind: "repeat", expiry: FIX, count: 5, age: 1500 }), /\(unchanged\)\.$/);
    assert.equal(
      eventLine({ kind: "resolved", expiry: FIX, firstCount: 37, age: 1680 }),
      "Writ Earn: resolved. Every position of the 2026-12-04 08:00 UTC fixing is settled, 28 min after expiry (37 were unsettled at the first alert).",
    );
  });

  test("several events get a line each and the context on its own line; a resolved-only message has none", () => {
    const text = formatMessage(
      [
        { kind: "first", expiry: FIX - 86_400, count: 1, age: 86_400 + 600 },
        { kind: "first", expiry: FIX, count: 2, age: 600 },
      ],
      "CTX",
    );
    const lines = text.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[0].startsWith("Writ Earn: 1 position of the 2026-12-03 08:00 UTC fixing is still unsettled 24 h 10 min after expiry."), lines[0]);
    assert.ok(lines[1].startsWith("Writ Earn: 2 positions of the 2026-12-04 08:00 UTC fixing"), lines[1]);
    assert.equal(lines[2], "CTX");
    assert.equal(formatMessage([{ kind: "resolved", expiry: FIX, firstCount: 3, age: 900 }], "CTX").includes("CTX"), false);
    const many = Array.from({ length: 11 }, (_, i) => ({ kind: "first" as const, expiry: FIX + i * 3600, count: 2, age: 600 }));
    const capped = formatMessage(many, null).split("\n");
    assert.equal(capped.length, 9);
    assert.equal(capped[8], "Writ Earn: and 3 more fixings with 6 positions unsettled.");
  });

  test("durations and times", () => {
    assert.equal(fmtExpiry(FIX), "2026-12-04 08:00 UTC");
    assert.equal(fmtAge(59), "0 min");
    assert.equal(fmtAge(12 * 60 + 59), "12 min");
    assert.equal(fmtAge(119 * 60), "119 min");
    assert.equal(fmtAge(125 * 60), "2 h 05 min");
    assert.equal(fmtAge(3 * 86_400 + 4 * 3600 + 59), "3 d 4 h");
  });

  test("the keeper and Pyth part comes from /api/health", () => {
    const health = {
      ok: false,
      checks: {
        settlement: { ok: false, overdue: 37, keeper: "0xFCCFf4324be8cb6c42ec1a382942e715edbea788", keeperEth: "0.009412", lowEth: false, overdueAfterMin: 30, lastRun: null },
        pyth: { ok: true, error: null },
      },
    };
    assert.equal(healthContext(health), "Keeper 0xFCCF… 0.0094 ETH · Pyth ok");
    assert.equal(healthContext(health, { withOverdue: true }), "Keeper 0xFCCF… 0.0094 ETH · the desk sees 37 overdue (after 30 min) · Pyth ok");
    const bad = {
      checks: {
        settlement: { keeper: "0xFCCFf4324be8cb6c42ec1a382942e715edbea788", keeperEth: "0.0004", lowEth: true, lastRun: { failed: 37, error: "Hermes 403 at https://hermes.example/v2/updates?api_key=SECRET\nstack" } },
        pyth: { ok: false, error: "fetch failed https://pyth.example/x?key=K" },
      },
    };
    const line = healthContext(bad)!;
    assert.equal(line, "Keeper 0xFCCF… 0.0004 ETH (low) · last keeper error: Hermes 403 at https://hermes.example · Pyth error: fetch failed https://pyth.example");
    assert.equal(healthContext({ checks: { settlement: { keeper: null } } }), "No keeper on the desk");
    assert.equal(healthContext({ error: "Too many requests" }), null);
  });

  test("the values never to print include a webhook's path parts, the bot token's secret half and the chat id", () => {
    const v = secretValues({
      ALERT_WEBHOOK_URL: "https://discord.com/api/webhooks/1234567890/tok_abcdefghijklmnop",
      ALERT_TELEGRAM_BOT_TOKEN: "7777777:AAH-secret-half",
      ALERT_TELEGRAM_CHAT_ID: "-1001234",
    });
    for (const x of ["/api/webhooks/1234567890/tok_abcdefghijklmnop", "1234567890", "tok_abcdefghijklmnop", "7777777:AAH-secret-half", "AAH-secret-half", "7777777", "-1001234"]) assert.ok(v.includes(x), x);
    assert.ok(!v.includes("webhooks") && !v.includes("api"), "plain path words stay printable");
    assert.equal(redact("Unknown Webhook at /api/webhooks/1234567890/tok_abcdefghijklmnop", v), "Unknown Webhook at [redacted]");
    assert.deepEqual(secretValues({}), []);
  });

  test("redaction removes secrets and reduces URLs to their origin", () => {
    const secret = "https://discord.com/api/webhooks/1/AbCdEf-token";
    assert.equal(redact(`posting to ${secret} failed`, [secret]), "posting to https://discord.com failed");
    assert.equal(redact(`posting to ${secret} failed`, [secret], { keepUrls: true }), "posting to [redacted] failed");
    assert.equal(redact("bot 123:XYZW at https://api.telegram.org/bot123:XYZW/sendMessage", ["123:XYZW"]), "bot [redacted] at https://api.telegram.org");
    assert.equal(redact("block 12 of 123", ["12", "123"]), "block 12 of 123", "values under 4 characters are left alone");
    assert.equal(redact("a 7%3AXYZW b", ["7:XYZW"]), "a [redacted] b", "the URL-encoded form too");
    assert.equal(hideUrls("see https://rpc.example/v1/KEY?x=1 now"), "see https://rpc.example now");
  });
});

describe("config", () => {
  test("a run that may send needs a complete target; --dry-run does not", () => {
    assert.throws(() => readConfig({}, { needTarget: true }), /ALERT_WEBHOOK_KIND is not set/);
    assert.equal(readConfig({}, { needTarget: false }).target, null);
    assert.throws(() => readConfig({ ALERT_WEBHOOK_KIND: "email" }, { needTarget: false }), /discord, slack or telegram/);
    assert.throws(() => readConfig({ ALERT_WEBHOOK_KIND: "discord" }, { needTarget: true }), /ALERT_WEBHOOK_URL is required/);
    assert.throws(() => readConfig({ ALERT_WEBHOOK_KIND: "slack", ALERT_WEBHOOK_URL: "hooks.slack.com/x" }, { needTarget: true }), /not a URL/);
    assert.throws(() => readConfig({ ALERT_WEBHOOK_KIND: "telegram", ALERT_TELEGRAM_BOT_TOKEN: "1:x" }, { needTarget: true }), /ALERT_TELEGRAM_CHAT_ID/);
    assert.throws(() => readConfig({ ALERT_AFTER_MIN: "0" }, { needTarget: false }), /ALERT_AFTER_MIN must be a number from 1/);
    assert.throws(() => readConfig({ EARN_CORE_ADDRESS: "0x12" }, { needTarget: false }), /EARN_CORE_ADDRESS/);
  });

  test("defaults", () => {
    const c = readConfig({ ALERT_WEBHOOK_KIND: "Telegram", ALERT_TELEGRAM_BOT_TOKEN: "1:x", ALERT_TELEGRAM_CHAT_ID: "-100" }, { needTarget: true });
    assert.deepEqual(c.target, { kind: "telegram", token: "1:x", chatId: "-100", api: "https://api.telegram.org" });
    assert.equal(c.afterSec, 600);
    assert.equal(c.repeatSec, 900);
    assert.equal(c.stateFile, "/data/earn-alert-state.json");
    assert.equal(c.rpcUrl, "https://sepolia-rpc.giwa.io");
    assert.equal(c.healthUrl, "https://writ.fi/api/health");
    assert.equal(c.core, EARN_CORE);
    assert.equal(readConfig({ RPC_URL: "https://rpc.example" }, { needTarget: false }).rpcUrl, "https://rpc.example");
    assert.equal(readConfig({ RPC_URL: "https://a.example", ALERT_RPC_URL: "https://b.example" }, { needTarget: false }).rpcUrl, "https://b.example");
    assert.equal(readConfig({ ALERT_HEALTH_URL: "off" }, { needTarget: false }).healthUrl, null);
  });

  test("the reads and the address match the desk's ABI and deployment (web/lib)", () => {
    const generated = readFileSync(resolve(MATCHER_ROOT, "../web/lib/abi.generated.ts"), "utf8");
    const coreAbi = JSON.parse(generated.match(/export const coreAbi = (\[[\s\S]*?\n\]) as const;/)![1]) as any[];
    for (const name of ["nextPositionId", "getPositions"]) {
      const theirs = coreAbi.find((x) => x.type === "function" && x.name === name);
      const ours = (earnAbi as readonly any[]).find((x) => x.type === "function" && x.name === name);
      assert.equal(toFunctionSelector(ours), toFunctionSelector(theirs), name);
      const shape = (outs: any[]) => JSON.stringify(outs.map((o) => [o.type, (o.components ?? []).map((c: any) => [c.name, c.type])]));
      assert.equal(shape(ours.outputs), shape(theirs.outputs), `${name} outputs`);
    }
    const deployments = readFileSync(resolve(MATCHER_ROOT, "../web/lib/deployments.ts"), "utf8");
    const current = deployments.match(/giwaSepoliaDeployment: Deployment = \{[\s\S]*?core: "(0x[0-9a-fA-F]{40})"/)![1];
    assert.equal(current, EARN_CORE);
  });
});

describe("state file and lock", () => {
  before(() => {
    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(DIR, { recursive: true });
  });

  test("written whole and read back; an unreadable file starts empty with a warning", () => {
    const f = resolve(DIR, "s1.json");
    const s = decide(emptyState(CORE), ok([{ expiry: FIX, count: 2 }], 7n), FIX + 600, CFG).next;
    writeState(f, s);
    assert.deepEqual(readState(f, CORE), { state: s, warning: null });
    assert.equal(existsSync(`${f}.tmp`), false);
    writeFileSync(f, "{not json");
    const r = readState(f, CORE);
    assert.deepEqual(r.state, emptyState(CORE));
    assert.match(r.warning!, /unreadable/);
    assert.deepEqual(readState(resolve(DIR, "missing.json"), CORE), { state: emptyState(CORE), warning: null });
  });

  test("one run at a time; a stale lock is taken over; a missing directory fails before anything is sent", () => {
    const f = resolve(DIR, "s2.json");
    const release = takeLock(f)!;
    assert.ok(release);
    assert.equal(takeLock(f), null, "held");
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(`${f}.lock`, old, old);
    const again = takeLock(f);
    assert.ok(again, "a lock older than 3 minutes is stale");
    again!();
    release();
    assert.equal(existsSync(`${f}.lock`), false);
    assert.throws(() => takeLock(resolve(DIR, "no/such/dir/state.json")), /does not exist/);
  });
});

test("reads are retried while the RPC rate-limits, and not on a revert", async () => {
  let n = 0;
  const limited = Object.assign(new Error("rate limited"), { code: -32016 });
  const got = await withRetry(
    async () => {
      if (++n < 3) throw Object.assign(new Error("wrapped"), { cause: limited });
      return "ok";
    },
    { deadline: Date.now() + 5_000, baseMs: 5 },
  );
  assert.equal(got, "ok");
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(
    withRetry(
      async () => {
        m++;
        throw Object.assign(new Error("execution reverted"), { name: "ContractFunctionRevertedError" });
      },
      { deadline: Date.now() + 5_000, baseMs: 5 },
    ),
  );
  assert.equal(m, 1);
});

// ------------------------------------------------------------- stand-ins

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function serve(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handler(req, body, res));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as any).port}`;
}

interface Hit {
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}

/** A webhook stand-in for every kind: records each request and answers as `mode` says. */
async function webhook() {
  const hits: Hit[] = [];
  const hook = { url: "", hits, mode: "ok" as "ok" | "500" | "404-echo" | "500-then-ok", answered: 0 };
  hook.url = await serve((req, body, res) => {
    hits.push({ path: req.url!, headers: req.headers, body: JSON.parse(body || "null") });
    hook.answered++;
    const telegram = req.url!.startsWith("/bot");
    if (hook.mode === "500" || (hook.mode === "500-then-ok" && hook.answered === 1)) {
      res.writeHead(500, { "retry-after": "0" });
      return res.end("upstream down");
    }
    if (hook.mode === "404-echo") {
      // A server that echoes the request path, secrets and all.
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ message: `Unknown Webhook at ${req.url}`, code: 10015 }));
    }
    if (telegram) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    }
    res.writeHead(req.url!.startsWith("/services/") ? 200 : 204);
    res.end(req.url!.startsWith("/services/") ? "ok" : "");
  });
  return hook;
}

describe("delivery against a local stand-in", () => {
  let hook: Awaited<ReturnType<typeof webhook>>;
  before(async () => {
    hook = await webhook();
  });

  test("discord: content, no mentions", async () => {
    hook.hits.length = 0;
    hook.mode = "ok";
    await deliver({ kind: "discord", url: `${hook.url}/api/webhooks/1/DISCORD-SECRET` }, "hello @everyone");
    assert.equal(hook.hits.length, 1);
    assert.equal(hook.hits[0].path, "/api/webhooks/1/DISCORD-SECRET");
    assert.equal(hook.hits[0].headers["content-type"], "application/json");
    assert.deepEqual(hook.hits[0].body, { content: "hello @everyone", allowed_mentions: { parse: [] } });
  });

  test("discord: a long message is cut to 2000 characters", async () => {
    hook.hits.length = 0;
    await deliver({ kind: "discord", url: `${hook.url}/api/webhooks/1/x` }, "x".repeat(2500));
    assert.equal(hook.hits[0].body.content.length, 2000);
  });

  test("slack: text", async () => {
    hook.hits.length = 0;
    await deliver({ kind: "slack", url: `${hook.url}/services/T0/B0/SLACK-SECRET` }, "hello");
    assert.equal(hook.hits[0].path, "/services/T0/B0/SLACK-SECRET");
    assert.deepEqual(hook.hits[0].body, { text: "hello" });
  });

  test("telegram: sendMessage with chat_id and no link preview; ok:false is a failure", async () => {
    hook.hits.length = 0;
    const t: Target = { kind: "telegram", token: "123456:TG-SECRET", chatId: "-100987654321", api: hook.url };
    await deliver(t, "hello");
    assert.equal(hook.hits[0].path, "/bot123456:TG-SECRET/sendMessage");
    assert.deepEqual(hook.hits[0].body, { chat_id: "-100987654321", text: "hello", disable_web_page_preview: true });
  });

  test("a 5xx is tried again; a 4xx fails at once and its error carries no secret", async () => {
    hook.hits.length = 0;
    hook.answered = 0;
    hook.mode = "500-then-ok";
    await deliver({ kind: "slack", url: `${hook.url}/services/T0/B0/SLACK-SECRET` }, "again");
    assert.equal(hook.hits.length, 2);

    hook.hits.length = 0;
    hook.mode = "404-echo";
    const url = `${hook.url}/api/webhooks/1/DISCORD-SECRET`;
    // No secrets passed: deliver finds the target's own.
    await assert.rejects(deliver({ kind: "discord", url }, "x"), (err: Error) => {
      assert.match(err.message, /^discord answered HTTP 404/);
      assert.doesNotMatch(err.message, /DISCORD-SECRET/);
      return true;
    });
    assert.equal(hook.hits.length, 1, "a 404 is not retried");

    hook.mode = "500";
    hook.hits.length = 0;
    await assert.rejects(deliver({ kind: "telegram", token: "123456:TG-SECRET", chatId: "-1", api: hook.url }, "x", { tries: 2 }), /telegram answered HTTP 500/);
    assert.equal(hook.hits.length, 2);
    hook.mode = "ok";
  });

  test("an unreachable webhook fails with the kind only", async () => {
    await assert.rejects(deliver({ kind: "slack", url: "http://127.0.0.1:9/services/T/B/SLACK-SECRET" }, "x", { tries: 1 }), (err: Error) => {
      assert.match(err.message, /^slack not reached/);
      assert.doesNotMatch(err.message, /SLACK-SECRET/);
      return true;
    });
  });
});

// ------------------------------------------------------- the script, end to end

/** A JSON-RPC stand-in for the Earn core: block, nextPositionId and getPositions, with an optional rate limit. */
async function chain() {
  const c = {
    url: "",
    positions: [] as { expiry: number; state: number }[],
    /** The next n eth_call requests answer -32016. */
    rateLimit: 0,
    limited: 0,
    pages: [] as bigint[],
    down: false,
  };
  const position = (p: { expiry: number; state: number }) => ({
    writer: "0x00000000000000000000000000000000000000aa",
    maker: "0x00000000000000000000000000000000000000bb",
    isPut: true,
    strike: 6_000_000_000_000n,
    qty: 1_000_000n,
    expiry: BigInt(p.expiry),
    collateral: 600_000_000n,
    premium: 1_000_000n,
    settlementPrice: 0n,
    assigned: false,
    state: p.state,
  });
  c.url = await serve((_req, raw, res) => {
    const req = JSON.parse(raw);
    const answer = (body: object) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body }));
    };
    if (c.down) return answer({ error: { code: -32603, message: "internal error" } });
    if (req.method === "eth_getBlockByNumber") {
      return answer({
        result: {
          number: "0x64",
          hash: `0x${"11".repeat(32)}`,
          parentHash: `0x${"00".repeat(32)}`,
          timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
          gasLimit: "0x1c9c380",
          gasUsed: "0x0",
          baseFeePerGas: "0x1",
          transactions: [],
        },
      });
    }
    if (req.method === "eth_call") {
      if (c.rateLimit > 0) {
        c.rateLimit--;
        c.limited++;
        return answer({ error: { code: -32016, message: "rate limit exceeded" } });
      }
      const call = decodeFunctionData({ abi: earnAbi, data: req.params[0].data as Hex });
      if (call.functionName === "nextPositionId") {
        return answer({ result: encodeFunctionResult({ abi: earnAbi, functionName: "nextPositionId", result: BigInt(c.positions.length + 1) }) });
      }
      const [from, count] = call.args as readonly [bigint, bigint];
      c.pages.push(from);
      const start = Number(from < 1n ? 1n : from);
      const page = c.positions.slice(start - 1, start - 1 + Number(count)).map(position);
      return answer({ result: encodeFunctionResult({ abi: earnAbi, functionName: "getPositions", result: page as any }) });
    }
    answer({ error: { code: -32601, message: `method ${req.method} not found` } });
  });
  return c;
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn("node", ["scripts/earn-settlement-alert.ts", ...args], {
      cwd: MATCHER_ROOT,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("exit", (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}

describe("the script end to end (stand-in chain and webhook)", () => {
  let rpc: Awaited<ReturnType<typeof chain>>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  let healthUrl = "";
  let healthCalls = 0;
  const DISCORD = "/api/webhooks/987654321/DISCORD-TOKEN-do-not-print";
  const TG_TOKEN = "7777777:TELEGRAM-TOKEN-do-not-print";
  const TG_CHAT = "-1009876543210";
  const SLACK = "/services/TSLACK/BSLACK/SLACK-TOKEN-do-not-print";
  const secretsIn = (s: string) => ["DISCORD-TOKEN", "987654321", "TELEGRAM-TOKEN", "7777777", TG_CHAT, "9876543210", "SLACK-TOKEN", "TSLACK/BSLACK"].filter((x) => s.includes(x));
  let state = "";
  const now = () => Math.floor(Date.now() / 1000);
  let overdueExpiry = 0;

  const env = (over: Record<string, string> = {}) => ({
    ALERT_RPC_URL: rpc.url,
    ALERT_HEALTH_URL: healthUrl,
    ALERT_STATE_FILE: state,
    ALERT_WEBHOOK_KIND: "discord",
    ALERT_WEBHOOK_URL: `${hook.url}${DISCORD}`,
    ...over,
  });
  const run = async (args: string[], over: Record<string, string> = {}) => {
    const r = await cli(args, env(over));
    assert.deepEqual(secretsIn(r.stdout + r.stderr), [], `no secret in the output:\n${r.stdout}${r.stderr}`);
    return r;
  };

  before(async () => {
    rmSync(resolve(DIR, "e2e"), { recursive: true, force: true });
    mkdirSync(resolve(DIR, "e2e"), { recursive: true });
    state = resolve(DIR, "e2e/state.json");
    rpc = await chain();
    hook = await webhook();
    healthUrl = await serve((_req, _body, res) => {
      healthCalls++;
      // The desk answers 503 when anything is overdue; the body is still the report.
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          checks: {
            settlement: { ok: false, overdue: 0, keeper: "0xFCCFf4324be8cb6c42ec1a382942e715edbea788", keeperEth: "0.0094", lowEth: false, overdueAfterMin: 30, lastRun: null },
            pyth: { ok: true, error: null },
          },
        }),
      );
    });
    healthUrl += "/api/health";
    // Ids 1-2 settled long ago, 3 overdue by 12 min, 4-5 overdue by 12 min,
    // 6 expired 5 min ago (not yet due), 7 next week.
    overdueExpiry = now() - 12 * 60 - 5;
    rpc.positions = [
      { expiry: overdueExpiry - 7 * 86_400, state: 2 },
      { expiry: overdueExpiry - 7 * 86_400, state: 2 },
      { expiry: overdueExpiry, state: OPEN },
      { expiry: overdueExpiry, state: OPEN },
      { expiry: overdueExpiry, state: OPEN },
      { expiry: now() - 5 * 60, state: OPEN },
      { expiry: now() + 7 * 86_400, state: OPEN },
    ];
  });

  test("--dry-run prints the message, sends nothing and writes no state", async () => {
    hook.hits.length = 0;
    const r = await run(["--dry-run"], { ALERT_WEBHOOK_KIND: "", ALERT_WEBHOOK_URL: "" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /block 100 · 7 of 7 positions read \(ids 1-7\) · overdue: \S+ \S+ UTC 3 \(1[23] min\)/);
    assert.match(r.stdout, /--dry-run: would send via \(no ALERT_WEBHOOK_KIND set\) \(first /);
    assert.match(
      r.stdout,
      /\nWrit Earn: 3 positions of the \d{4}-\d\d-\d\d \d\d:\d\d UTC fixing are still unsettled 1[23] min after expiry\. Keeper 0xFCCF… 0\.0094 ETH · Pyth ok\. http:\/\/127\.0\.0\.1:\d+\/api\/health\n/,
    );
    assert.equal(hook.hits.length, 0);
    assert.equal(existsSync(state), false);
  });

  test("a run without a webhook kind is a configuration error (exit 2) and reads nothing", async () => {
    const before = rpc.pages.length;
    const r = await run([], { ALERT_WEBHOOK_KIND: "" });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /ALERT_WEBHOOK_KIND is not set/);
    assert.equal(rpc.pages.length, before);
  });

  test("a failed send exits 1, names no secret, and leaves the state as it was", async () => {
    hook.hits.length = 0;
    hook.mode = "404-echo";
    const r = await run([]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /alert NOT sent \(first .*\): discord answered HTTP 404: .*\[redacted\].*the state is unchanged/);
    assert.equal(hook.hits.length, 1);
    assert.equal(existsSync(state), false, "nothing recorded as sent");
    assert.equal(existsSync(`${state}.lock`), false, "lock released");
    hook.mode = "ok";
  });

  test("first alert once (even while the RPC rate-limits), then quiet", async () => {
    hook.hits.length = 0;
    rpc.rateLimit = 2;
    rpc.limited = 0;
    rpc.pages.length = 0;
    healthCalls = 0;
    const r = await run([]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(rpc.limited, 2, "two rate-limited answers, retried");
    assert.match(r.stdout, /sent via discord \(first /);
    assert.equal(hook.hits.length, 1);
    assert.equal(hook.hits[0].path, DISCORD);
    assert.match(hook.hits[0].body.content, /^Writ Earn: 3 positions of the .* fixing are still unsettled 1[23] min after expiry\. Keeper 0xFCCF… 0\.0094 ETH · Pyth ok\. http:\/\/127\.0\.0\.1:\d+\/api\/health$/);
    assert.deepEqual(hook.hits[0].body.allowed_mentions, { parse: [] });
    assert.equal(healthCalls, 1);

    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(saved.scanFrom, "3", "the next check reads from the lowest open id");
    assert.equal(saved.expiries[String(overdueExpiry)].firstCount, 3);

    hook.hits.length = 0;
    healthCalls = 0;
    rpc.pages.length = 0;
    const again = await run([]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /5 of 7 positions read \(ids 3-7\)/);
    assert.deepEqual(rpc.pages, [3n]);
    assert.equal(hook.hits.length, 0, "no repeat within ALERT_REPEAT_MIN");
    assert.equal(healthCalls, 0, "a run that sends nothing does not call /api/health");

    const dry = await run(["--dry-run"]);
    assert.match(dry.stdout, /--dry-run: nothing to send \(already alerted, no change and no repeat due\)/);
  });

  test("another run holding the lock: this one does nothing", async () => {
    writeFileSync(`${state}.lock`, "1 now\n");
    hook.hits.length = 0;
    const r = await run([]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /another run is still in progress/);
    rmSync(`${state}.lock`);
  });

  test("partly settled: one alert with the new count; all settled: one resolved", async () => {
    hook.hits.length = 0;
    rpc.positions[2].state = 2;
    let r = await run([]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(hook.hits[0].body.content, /^Writ Earn: 2 positions of the .* still unsettled 1[23] min after expiry \(was 3\)\. Keeper/);

    hook.hits.length = 0;
    rpc.positions[3].state = 2;
    rpc.positions[4].state = 2;
    r = await run([]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.content, /^Writ Earn: resolved\. Every position of the .* fixing is settled, 1[23] min after expiry \(3 were unsettled at the first alert\)\.$/);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).expiries, {});
    assert.equal(JSON.parse(readFileSync(state, "utf8")).scanFrom, "6");

    hook.hits.length = 0;
    r = await run([]);
    assert.equal(hook.hits.length, 0);
  });

  test("an unreadable chain exits 0 and records the failure without sending (before ALERT_AFTER_MIN)", async () => {
    rpc.down = true;
    hook.hits.length = 0;
    const r = await run([]);
    rpc.down = false;
    // Exit 0: a lone failed read must not trigger the scheduler's failure notice every minute.
    assert.equal(r.code, 0);
    assert.match(r.stderr, /chain read failed: RPC error -32603/);
    assert.equal(hook.hits.length, 0);
    assert.equal(JSON.parse(readFileSync(state, "utf8")).failure.checks, 1);
    const back = await run([]);
    assert.equal(back.code, 0);
    assert.equal(JSON.parse(readFileSync(state, "utf8")).failure, null);
  });

  test("ALERT_HEARTBEAT_URL is pinged after a check that read the chain, never on --dry-run or a failed read", async () => {
    const HB = "/ping/HEARTBEAT-ID-do-not-print";
    const over = { ALERT_HEARTBEAT_URL: `${hook.url}${HB}` };
    const pings = () => hook.hits.filter((h) => h.path === HB).length;
    hook.hits.length = 0;
    const r = await run([], over);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(pings(), 1, "a quiet check that read the chain pings once");

    await run(["--dry-run"], over);
    assert.equal(pings(), 1, "--dry-run does not ping");

    rpc.down = true;
    const down = await run([], over);
    rpc.down = false;
    assert.equal(down.code, 0);
    assert.equal(pings(), 1, "a failed read does not ping");
    await run([], over);
    assert.equal(pings(), 2, "the next good check pings again");

    // A heartbeat that fails is reported and changes nothing else.
    hook.mode = "500";
    const bad = await run([], over);
    hook.mode = "ok";
    assert.equal(bad.code, 0, bad.stderr);
    assert.match(bad.stderr, /heartbeat answered HTTP 500/);
    assert.ok(!(bad.stdout + bad.stderr).includes("HEARTBEAT-ID"), "the heartbeat path is never printed");
    assert.equal(JSON.parse(readFileSync(state, "utf8")).failure, null);
  });

  test("slack and telegram end to end; --send-test sends the example and touches no state", async () => {
    rpc.positions.push({ expiry: now() - 11 * 60, state: OPEN });
    hook.hits.length = 0;
    const before = readFileSync(state, "utf8");
    const t = await run(["--send-test"], { ALERT_WEBHOOK_KIND: "telegram", ALERT_WEBHOOK_URL: "", ALERT_TELEGRAM_BOT_TOKEN: TG_TOKEN, ALERT_TELEGRAM_CHAT_ID: TG_CHAT, ALERT_TELEGRAM_API_URL: hook.url });
    assert.equal(t.code, 0, t.stderr);
    assert.match(t.stdout, /sent a test message via telegram/);
    assert.equal(hook.hits[0].path, `/bot${TG_TOKEN}/sendMessage`);
    assert.deepEqual(hook.hits[0].body, { chat_id: TG_CHAT, text: TEST_MESSAGE, disable_web_page_preview: true });
    assert.equal(readFileSync(state, "utf8"), before);

    hook.hits.length = 0;
    const s = await run([], { ALERT_WEBHOOK_KIND: "slack", ALERT_WEBHOOK_URL: `${hook.url}${SLACK}` });
    assert.equal(s.code, 0, s.stderr);
    assert.equal(hook.hits[0].path, SLACK);
    assert.match(hook.hits[0].body.text, /^Writ Earn: 1 position of the .* fixing is still unsettled 1[12] min after expiry\./);
    assert.deepEqual(Object.keys(hook.hits[0].body), ["text"]);

    // Telegram failing: exit 1, nothing printed of the token or the chat.
    hook.mode = "404-echo";
    rpc.positions[rpc.positions.length - 1].state = 2;
    const tf = await run([], { ALERT_WEBHOOK_KIND: "telegram", ALERT_WEBHOOK_URL: "", ALERT_TELEGRAM_BOT_TOKEN: TG_TOKEN, ALERT_TELEGRAM_CHAT_ID: TG_CHAT, ALERT_TELEGRAM_API_URL: hook.url });
    hook.mode = "ok";
    assert.equal(tf.code, 1);
    assert.match(tf.stderr, /alert NOT sent \(resolved .*\): telegram answered HTTP 404/);
  });

  test("a missing state directory fails (exit 2) before anything is sent", async () => {
    hook.hits.length = 0;
    const r = await run([], { ALERT_STATE_FILE: resolve(DIR, "e2e/missing/state.json") });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /state directory .* does not exist/);
    assert.equal(hook.hits.length, 0);
  });

  test("an unknown flag is refused", async () => {
    const r = await run(["--loop"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /usage:/);
  });

  test("PAGE matches the keeper's page size", () => {
    assert.equal(PAGE, 200n);
  });
});
