/**
 * The Earn late-settlement alert (scripts/earn-settlement-alert.ts).
 *
 * Pure logic: which positions count (Open, expiry at least ALERT_AFTER_MIN
 * ago), grouping by expiry, the watermark the next check reads from, and the
 * state transitions (first alert, no repeat within ALERT_REPEAT_MIN, a repeat
 * after it, a changed count, one "resolved", the chain-unreadable notice and
 * its recovery). The message matches the agreed wording. A weekly fixing is
 * watched and reported once all of it is settled (who settled it and an
 * example transaction), instead of "resolved".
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

import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, toEventSelector, toFunctionSelector, type Address, type Hex } from "viem";

import {
  DESK_KEEPER,
  EARN_CORE,
  MULTICALL3,
  OPEN,
  PAGE,
  TEST_MESSAGE,
  capacityFromHealth,
  capacityLevels,
  capacityLine,
  capacityLowLine,
  capacityRate,
  capacityView,
  fixingIds,
  settlementReport,
  RECHECK_BATCH,
  LOG_DUE,
  ConfigError,
  RECHECK_PARALLEL,
  type ReportHold,
  decideCapacityLow,
  nextSamples,
  DEFAULT_CAPACITY_WARN,
  SAMPLE_SEC,
  decide,
  decideCapacity,
  isWeeklyFixing,
  findToken,
  knownProgress,
  multicallAbi,
  observe,
  progressState,
  main,
  openGroups,
  parseExpiry,
  reportLine,
  settledEvent,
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
  type Config,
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

describe("settlement that goes on or stands still (ALERT_STALL_MIN)", () => {
  const D = { afterSec: 600, repeatSec: 900, stallSec: 360, slowSec: 7200 };
  const seen = (count: number): Observation => ({
    ok: true, core: CORE, groups: [], open: count ? [{ expiry: FIX, count, minId: 1n }] : [], scanFrom: 1n, block: 1n, next: 90_001n, from: 90_001n, scanned: 0,
  });
  /** One check a minute; `at(min)` is the count, or null for a check that failed. */
  const play = (minutes: number, at: (min: number) => number | null, from = emptyState(CORE)) => {
    let state = from;
    const said: { min: number; e: any }[] = [];
    for (let min = 0; min <= minutes; min++) {
      const n = at(min);
      const r = decide(state, n == null ? down() : seen(n), FIX + min * 60, D);
      state = JSON.parse(JSON.stringify(r.next));
      for (const e of r.events) said.push({ min, e });
    }
    return { state, said };
  };
  const kinds = (p: ReturnType<typeof play>) => p.said.map((x) => `${x.min} ${x.e.kind}`);
  // The 1 January shape: 81,000, the first paid in the third minute, 1,835 a minute.
  const friday = (min: number) => Math.max(0, 81_000 - Math.max(0, min - 2) * 1_835);

  test("a large fixing that settles as it should is news three times and never an alarm", () => {
    const p = play(50, friday);
    assert.deepEqual(kinds(p), ["10 running", "25 running", "40 running", "47 resolved"]);
    const first = p.said[0].e;
    assert.equal(first.slow, false);
    assert.ok(Math.abs(first.perMin - 1_835) < 250, String(first.perMin));
    assert.match(eventLine(p.said[1].e), /^Writ Earn: settlement is under way, nothing to do\. 38795 positions of the 2026-12-04 08:00 UTC fixing left 25 min after expiry\. About 1,835 a minute, about 21 min to go\.$/);
  });

  test("it stops half way: said once ALERT_STALL_MIN has passed without one, repeated, and said when it goes on", () => {
    const p = play(60, (m) => friday(m <= 20 ? m : m <= 44 ? 20 : m - 24));
    assert.deepEqual(kinds(p).slice(0, 5), ["10 running", "26 stalled", "41 stalled", "45 running", "60 running"]);
    assert.deepEqual([p.said[1].e.started, p.said[1].e.repeat, p.said[2].e.repeat, p.said[3].e.resumed], [true, false, true, true]);
    assert.match(eventLine(p.said[1].e), /^Writ Earn: SETTLEMENT HAS STOPPED\. 47970 positions .* unsettled 26 min after expiry, and none has settled for 6 min\. Check the keeper's ETH and Pyth first/);
    assert.match(eventLine(p.said[3].e), /^Writ Earn: settlement goes on again\./);
  });

  test("the pace after a stop is taken anew: neither the stop nor what was paid before it is in it", () => {
    const p = play(45, (m) => friday(m <= 20 ? m : m <= 28 ? 20 : m - 8));
    assert.deepEqual(kinds(p), ["10 running", "26 stalled", "29 running", "44 running"]);
    assert.deepEqual([p.said[2].e.resumed, p.said[2].e.perMin, p.said[2].e.slow], [true, null, false], "one minute is no pace yet");
    assert.ok(Math.abs(p.said[3].e.perMin - 1_835) < 1, String(p.said[3].e.perMin));
  });

  test("it never starts: an alarm 6 minutes after the expiry, before ALERT_AFTER_MIN", () => {
    const p = play(22, () => 81_000);
    assert.deepEqual(kinds(p), ["6 stalled", "21 stalled"]);
    assert.match(eventLine(p.said[0].e), /^Writ Earn: SETTLEMENT HAS NOT STARTED\. 81000 positions .* 6 min after expiry, and none of them has settled\./);
    assert.match(eventLine(p.said[1].e), /HAS NOT STARTED \(still\)/);
  });

  test("a keeper that misses a run or two is not an alarm; a small fixing settled at once says nothing", () => {
    assert.deepEqual(kinds(play(9, (m) => (m < 5 ? 3000 : m < 8 ? 2000 : 0))), []);
    assert.deepEqual(kinds(play(9, (m) => (m < 3 ? 226 : 0))), []);
  });

  test("far too slow is said at once, one time, and the repeats say it too", () => {
    const p = play(30, (m) => 81_000 - Math.max(0, m - 2) * 200);
    assert.deepEqual(kinds(p).slice(0, 2), ["7 running", "22 running"]);
    assert.ok(p.said.every((x) => x.e.kind === "running" && x.e.slow));
    assert.match(eventLine(p.said[0].e), /SLOWER THAN PLANNED/);
  });

  test("checks that fail in between neither raise nor hide a stall", () => {
    // Unread from 12 to 17 while it went on: the next count is lower, so nothing stood still.
    assert.ok(!kinds(play(24, (m) => (m >= 12 && m <= 17 ? null : friday(m)))).some((k) => k.endsWith("stalled")));
    // Unread while it stopped: said on the first check that reads.
    assert.ok(kinds(play(20, (m) => (m >= 13 && m <= 17 ? null : friday(Math.min(m, 11))))).includes("18 stalled"));
  });

  test("one position left open is not hidden by the pace of the rest", () => {
    const p = play(30, (m) => Math.max(1, friday(m * 5)));
    assert.equal(p.said.at(-1)!.e.kind, "stalled");
    assert.equal(p.said.at(-1)!.e.count, 1);
  });

  test("config: 6 and 120 minutes; 0 is the count alone; the state file keeps how it went", () => {
    const c = readConfig({}, { needTarget: false });
    assert.deepEqual([c.stallSec, c.slowSec], [360, 7200]);
    assert.equal(readConfig({ ALERT_STALL_MIN: "0" }, { needTarget: false }).stallSec, 0);
    assert.throws(() => readConfig({ ALERT_STALL_MIN: "-1" }, { needTarget: false }), ConfigError);
    const file = resolve(DIR, "drain-state.json");
    mkdirSync(DIR, { recursive: true });
    const { state } = play(20, friday);
    writeState(file, state);
    assert.deepEqual(readState(file, CORE).state.drain, state.drain);
    rmSync(file);
  });
});

describe("weekly settlement report", () => {
  const W = { ...CFG, report: "weekly" as const };
  const at = (open: { expiry: number; count: number; minId: bigint }[], groups: { expiry: number; count: number }[] = []): Observation => ({ ...ok(groups), open });

  test("a weekly fixing is a Friday at 08:00 UTC", () => {
    assert.equal(isWeeklyFixing(FIX), true);
    assert.equal(isWeeklyFixing(FIX + 7 * 86_400), true);
    assert.equal(isWeeklyFixing(FIX - 86_400), false, "Thursday");
    assert.equal(isWeeklyFixing(FIX + 900), false, "a short test expiry");
    assert.equal(parseExpiry("2026-12-04T08:00Z"), FIX);
    assert.equal(parseExpiry(String(FIX)), FIX);
    assert.equal(parseExpiry("soon"), null);
    assert.equal(parseExpiry("2026-12-04T11:00+03:00"), FIX);
    assert.equal(parseExpiry("2026-12-04T08:00"), null, "no zone: refused, not read as local time");
    assert.equal(parseExpiry(String(FIX * 1000)), null, "milliseconds are refused");
  });

  test("Open positions by expiry keep the lowest id", () => {
    assert.deepEqual(
      openGroups([
        { id: 9n, expiry: FIX, state: OPEN },
        { id: 4n, expiry: FIX, state: OPEN },
        { id: 2n, expiry: FIX, state: 2 },
        { id: 7n, expiry: FIX + 604_800, state: OPEN },
      ]),
      [
        { expiry: FIX, count: 2, minId: 4n },
        { expiry: FIX + 604_800, count: 1, minId: 7n },
      ],
    );
  });

  test("watched before its expiry, reported once when all of it is settled, even if it was never late", () => {
    let r = decide(emptyState(CORE), at([{ expiry: FIX, count: 226, minId: 610n }]), FIX - 3600, W);
    assert.deepEqual(r.events, []);
    assert.deepEqual(r.next.watch, { [String(FIX)]: { minId: "610", open: 226 } });
    // The keeper settles a part, then the rest; the lowest id stays the first seen.
    r = decide(r.next, at([{ expiry: FIX, count: 40, minId: 700n }]), FIX + 120, W);
    assert.deepEqual(r.events, []);
    assert.equal(r.next.watch[String(FIX)].minId, "610");
    r = decide(r.next, at([]), FIX + 360, W);
    assert.deepEqual(r.events, [{ kind: "report", expiry: FIX, age: 360, firstCount: null }]);
    assert.deepEqual(r.next.watch, {});
    assert.deepEqual(decide(r.next, at([]), FIX + 420, W).events, [], "reported once");
  });

  test("first seen at or after its expiry (late start, lost state): the report cannot rely on the ids seen open", () => {
    const r = decide(emptyState(CORE), at([{ expiry: FIX, count: 186, minId: 640n }]), FIX + 120, W);
    assert.equal(r.next.watch[String(FIX)].minId, "1");
    const later = decide(r.next, at([{ expiry: FIX, count: 20, minId: 860n }]), FIX + 240, W);
    assert.equal(later.next.watch[String(FIX)].minId, "1", "kept once set");
    assert.deepEqual(decide(later.next, at([]), FIX + 300, W).events.map((e) => e.kind), ["report"]);
  });

  test("a late fixing: the first alert, then one report instead of resolved", () => {
    let r = decide(emptyState(CORE), at([{ expiry: FIX, count: 37, minId: 600n }], [{ expiry: FIX, count: 37 }]), FIX + 600, W);
    assert.deepEqual(r.events.map((e) => e.kind), ["first"]);
    r = decide(r.next, at([]), FIX + 1200, W);
    assert.deepEqual(r.events, [{ kind: "report", expiry: FIX, age: 1200, firstCount: 37 }]);
    assert.deepEqual(r.next.expiries, {});
  });

  test("outside the scope nothing is watched and resolved stays as it was", () => {
    const short = FIX + 900;
    let r = decide(emptyState(CORE), at([{ expiry: short, count: 2, minId: 5n }], [{ expiry: short, count: 2 }]), short + 600, W);
    assert.deepEqual(r.next.watch, {});
    r = decide(r.next, at([]), short + 700, W);
    assert.deepEqual(r.events.map((e) => e.kind), ["resolved"]);
    // ALERT_REPORT=all reports it; off watches nothing at all.
    const all = decide(decide(emptyState(CORE), at([{ expiry: short, count: 2, minId: 5n }]), short - 60, { ...CFG, report: "all" }).next, at([]), short + 60, { ...CFG, report: "all" });
    assert.deepEqual(all.events.map((e) => e.kind), ["report"]);
    assert.deepEqual(decide(emptyState(CORE), at([{ expiry: FIX, count: 2, minId: 5n }]), FIX - 60, { ...CFG, report: "off" }).next.watch, {});
  });

  test("no report while any position is open, before the expiry, after the scope is switched off, or when the chain cannot be read", () => {
    const watched = decide(emptyState(CORE), at([{ expiry: FIX, count: 2, minId: 5n }]), FIX - 60, W).next;
    // Gone before its expiry (not a settlement): dropped without a report.
    const early = decide(watched, at([]), FIX - 30, W);
    assert.deepEqual(early.events, []);
    assert.deepEqual(early.next.watch, {});
    // Still open, the scope switched off: no report, and it is no longer watched.
    const off = decide(watched, at([{ expiry: FIX, count: 2, minId: 5n }]), FIX + 60, { ...CFG, report: "off" });
    assert.deepEqual(off.events, []);
    assert.deepEqual(off.next.watch, {});
    // All settled after the scope was switched off: no report either.
    const offSettled = decide(watched, at([]), FIX + 60, { ...CFG, report: "off" });
    assert.deepEqual(offSettled.events, []);
    assert.deepEqual(offSettled.next.watch, {});
    // A failed read keeps what is watched.
    assert.deepEqual(decide(watched, down(), FIX + 60, W).next.watch, watched.watch);
  });

  test("the fixing's ids are kept once its expiry has passed, while they settle, also by checks that did not finish", () => {
    const key = String(FIX);
    const open = (ids: number[]) => ({ scannedTo: 20n, open: new Map<bigint, number>([...ids.map((id) => [BigInt(id), FIX] as [bigint, number]), [15n, FIX + 604_800]]), recheck: null });
    const obs = (ids: number[]) => ({ ...at(ids.length ? [{ expiry: FIX, count: ids.length, minId: BigInt(ids[0]) }] : []), progress: open(ids) }) as Observation;
    let r = decide(emptyState(CORE), obs([5, 7, 9, 11]), FIX - 60, W);
    assert.equal(r.next.watch[key].ids, undefined, "before its expiry openIds has them");
    // The first check after the expiry runs out of time, with 5 and 7 read settled.
    r = decide(r.next, { ok: false, core: CORE, error: "out of time for this run", progress: open([9, 11]) }, FIX + 60, W);
    assert.deepEqual(r.next.openIds![key], [9, 11]);
    assert.deepEqual(r.next.watch[key].ids, [5, 7, 9, 11]);
    // 12 was written just before the expiry and is read Open only now.
    r = decide(r.next, obs([11, 12]), FIX + 120, W);
    assert.deepEqual(r.next.watch[key].ids, [5, 7, 9, 11, 12]);
    const done = decide(r.next, obs([]), FIX + 180, W);
    assert.deepEqual(done.events.map((e) => e.kind), ["report"]);
    assert.deepEqual(fixingIds(r.next, key), [5, 7, 9, 11, 12]);
    // An older state after its expiry knows only what is still open; none at all is fine too.
    assert.deepEqual(fixingIds({ ...emptyState(CORE), openIds: { [key]: [11] }, watch: { [key]: { minId: "5", open: 1 } } }, key), [11]);
    assert.deepEqual(fixingIds({ ...emptyState(CORE), watch: { [key]: { minId: "5", open: 0 } } }, key), []);
  });

  test("a report that took several runs gives the age at which all of it was found settled", () => {
    const st: AlertState = { ...emptyState(CORE), watch: { [String(FIX)]: { minId: "5", open: 0, doneAt: FIX + 300, reportTries: 4 } } };
    assert.equal((decide(st, at([]), FIX + 900, W).events[0] as any).age, 300);
  });

  test("whether the chain is read at all is never folded into the 'more' line", () => {
    const short = Array.from({ length: 9 }, (_, i) => ({ kind: "first" as const, expiry: FIX + 900 * (i + 1), count: 2, age: 700 }));
    const text = formatMessage([...short, { kind: "check_restored", since: FIX, checks: 12, age: 900 }], null);
    assert.match(text, /the chain can be read again after 15 min/);
    assert.match(text, /and 2 more fixings with 4 positions unsettled\.$/);
  });

  test("a report and the weekly fixing's lines are never folded into the 'more' line", () => {
    const short = Array.from({ length: 9 }, (_, i) => ({ kind: "resolved" as const, expiry: FIX - 3600 + i * 60, firstCount: 1, age: 3600 }));
    const report = { kind: "report" as const, expiry: FIX, age: 300, firstCount: null, report: { total: 226, open: 0, keeper: 226, writer: 0, other: 0, fallback: 0, unknown: 0, exampleTx: "0xabc", lastAt: FIX + 300 } };
    const late = { kind: "first" as const, expiry: FIX + 7 * 86_400, count: 3, age: 600 };
    const text = formatMessage([...short, report, late], null, "https://explorer.test");
    const lines = text.split("\n");
    assert.match(lines[0], /^Writ Earn: all 226 positions of the 2026-12-04 08:00 UTC fixing are settled/);
    assert.match(lines[1], /^Writ Earn: 3 positions of the 2026-12-11 08:00 UTC fixing/);
    assert.equal(lines.length, 9, "the two weekly lines, six short ones, one 'more' line");
    assert.equal(lines[8], "Writ Earn: and 3 more fixings.");
  });

  test("the report line: counts, who settled them, the late alert, an example link; a failed read says so", () => {
    const e = { kind: "report" as const, expiry: FIX, age: 400, firstCount: null as number | null };
    const full = { total: 226, open: 0, keeper: 220, writer: 5, other: 1, fallback: 0, unknown: 0, exampleTx: "0xabc", lastAt: FIX + 372 };
    assert.equal(
      reportLine({ ...e, report: full }, "https://explorer.test/"),
      "Writ Earn: all 226 positions of the 2026-12-04 08:00 UTC fixing are settled, the last one 6 min after expiry. Settled by the keeper 220, by their writer 5, by another wallet 1. Example: https://explorer.test/tx/0xabc",
    );
    assert.equal(
      reportLine({ ...e, firstCount: 37, report: { ...full, fallback: 2, unknown: 1, keeper: 217 } }, "https://explorer.test"),
      "Writ Earn: all 226 positions of the 2026-12-04 08:00 UTC fixing are settled, the last one with a log 6 min after expiry. Settled by the keeper 217, by their writer 5, by another wallet 1, at the owner's fallback price 2, log not found 1. 37 were still unsettled at the first late alert. Example: https://explorer.test/tx/0xabc",
    );
    assert.equal(
      reportLine({ ...e, report: { error: "RPC error -32016: rate limited" } }, "https://explorer.test"),
      "Writ Earn: every position of the 2026-12-04 08:00 UTC fixing is settled, 6 min after expiry. Who settled them could not be read: RPC error -32016: rate limited.",
    );
    assert.match(reportLine({ ...e, report: { ...full, total: 1, keeper: 1, writer: 0, other: 0, exampleTx: null, lastAt: null } }, "x"), /^Writ Earn: all 1 position of .* is settled\. Settled by the keeper 1,/);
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

  test("several events get a line each (a weekly fixing first, then oldest first) and the context on its own line; a resolved-only message has none", () => {
    const text = formatMessage(
      [
        { kind: "first", expiry: FIX - 86_400, count: 1, age: 86_400 + 600 },
        { kind: "first", expiry: FIX, count: 2, age: 600 },
      ],
      "CTX",
    );
    const lines = text.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[0].startsWith("Writ Earn: 2 positions of the 2026-12-04 08:00 UTC fixing"), lines[0]);
    assert.ok(lines[1].startsWith("Writ Earn: 1 position of the 2026-12-03 08:00 UTC fixing is still unsettled 24 h 10 min after expiry."), lines[1]);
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

  test("the report settings: weekly by default, the desk keeper, the GIWA explorer; a bad value is refused", () => {
    const c = readConfig({}, { needTarget: false });
    assert.equal(c.report, "weekly");
    assert.deepEqual(c.keepers, [DESK_KEEPER]);
    assert.equal(c.explorer, "https://sepolia-explorer.giwa.io");
    assert.equal(readConfig({ ALERT_REPORT: "ALL", ALERT_EXPLORER_URL: "https://x.test/" }, { needTarget: false }).explorer, "https://x.test");
    assert.throws(() => readConfig({ ALERT_REPORT: "daily" }, { needTarget: false }), /ALERT_REPORT must be/);
    assert.throws(() => readConfig({ ALERT_KEEPER_ADDRESSES: "0x12" }, { needTarget: false }), /ALERT_KEEPER_ADDRESSES/);
  });

  test("the reads and the address match the desk's ABI and deployment (web/lib)", () => {
    const generated = readFileSync(resolve(MATCHER_ROOT, "../web/lib/abi.generated.ts"), "utf8");
    const coreAbi = JSON.parse(generated.match(/export const coreAbi = (\[[\s\S]*?\n\]) as const;/)![1]) as any[];
    for (const name of ["nextPositionId", "getPositions", "getPosition"]) {
      const theirs = coreAbi.find((x) => x.type === "function" && x.name === name);
      const ours = (earnAbi as readonly any[]).find((x) => x.type === "function" && x.name === name);
      assert.equal(toFunctionSelector(ours), toFunctionSelector(theirs), name);
      const shape = (outs: any[]) => JSON.stringify(outs.map((o) => [o.type, (o.components ?? []).map((c: any) => [c.name, c.type])]));
      assert.equal(shape(ours.outputs), shape(theirs.outputs), `${name} outputs`);
    }
    const theirsEv = coreAbi.find((x) => x.type === "event" && x.name === "OptionSettled");
    assert.equal(toEventSelector(settledEvent[0] as any), toEventSelector(theirsEv), "OptionSettled");
    assert.deepEqual(
      (settledEvent[0] as any).inputs.map((i: any) => [i.name, i.type, !!i.indexed]),
      theirsEv.inputs.map((i: any) => [i.name, i.type, !!i.indexed]),
    );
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
    positions: [] as { expiry: number; state: number; writer?: string }[],
    /** OptionSettled logs eth_getLogs answers with; the sender of each transaction. */
    logs: [] as { id: number; tx: Hex; block: number; viaFallback?: boolean }[],
    senders: {} as Record<string, string>,
    /** eth_getLogs answers an error (not one that is retried). */
    logsDown: false,
    /** eth_getLogs answers an error for a range that reaches this block. */
    logsDownFrom: Infinity,
    /** eth_getLogs refuses more logs than this, as an RPC with a result limit does. */
    maxLogs: Infinity,
    /** eth_getTransactionByHash fails (not retried) once this many more have been answered; the hashes asked for. */
    txLeft: Infinity,
    txReads: [] as string[],
    /** A Multicall3 call whose first id is this fails (not retried); 0: none. */
    failRecheckFrom: 0,
    /** The head block; block n is (head - n) seconds older than now. */
    head: 100,
    /** eth_getLogs calls, as [from, to]. */
    logRanges: [] as [number, number][],
    /** The next n eth_call requests answer -32016. */
    rateLimit: 0,
    limited: 0,
    pages: [] as bigint[],
    /** The ids of each Multicall3 call (getPosition each). */
    rechecks: [] as number[][],
    down: false,
    /** Seconds added to every block's time, to move the chain's clock. */
    clock: 0,
    /** Milliseconds every eth_call waits before it answers. */
    delayMs: 0,
    /** The eth_calls waiting for that answer now, and the most there were at once. */
    waiting: 0,
    mostWaiting: 0,
    /** eth_call fails (not retried) once this many have been answered. */
    failAfter: Infinity,
    calls: 0,
  };
  const position = (p: { expiry: number; state: number; writer?: string }) => ({
    writer: p.writer ?? "0x00000000000000000000000000000000000000aa",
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
  // Encoded once each: a fixing of 20,000 is asked for in many ranges.
  const cache = new Map<object, { topics: unknown; data: Hex }>();
  const encoded = (l: { id: number; viaFallback?: boolean }) => {
    let e = cache.get(l);
    if (!e) {
      const writer = (c.positions[l.id - 1]?.writer ?? "0x00000000000000000000000000000000000000aa") as Hex;
      e = {
        topics: encodeEventTopics({ abi: settledEvent, eventName: "OptionSettled", args: { id: BigInt(l.id), writer } }),
        data: encodeAbiParameters([{ type: "uint64" }, { type: "bool" }, { type: "uint128" }, { type: "bool" }], [6_000_000_000_000n, false, 0n, !!l.viaFallback]),
      };
      cache.set(l, e);
    }
    return e;
  };
  c.url = await serve(async (_req, raw, res) => {
    const req = JSON.parse(raw);
    const answer = (body: object) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body }));
    };
    if (c.down) return answer({ error: { code: -32603, message: "internal error" } });
    if (req.method === "eth_getBlockByNumber") {
      const tag = req.params[0];
      const n = tag === "latest" ? c.head : Number(BigInt(tag));
      return answer({
        result: {
          number: `0x${n.toString(16)}`,
          hash: `0x${"11".repeat(32)}`,
          parentHash: `0x${"00".repeat(32)}`,
          timestamp: `0x${(Math.floor(Date.now() / 1000) + c.clock - (c.head - n)).toString(16)}`,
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
      if (c.calls++ >= c.failAfter) return answer({ error: { code: -32603, message: "internal error" } });
      if (c.delayMs) {
        c.mostWaiting = Math.max(c.mostWaiting, ++c.waiting);
        await new Promise((r) => setTimeout(r, c.delayMs));
        c.waiting--;
      }
      if (String(req.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const agg = decodeFunctionData({ abi: multicallAbi, data: req.params[0].data as Hex });
        const ids: number[] = [];
        const results = (agg.args[0] as readonly { target: Address; callData: Hex }[]).map((sub) => {
          assert.equal(sub.target.toLowerCase(), EARN_CORE.toLowerCase());
          const one = decodeFunctionData({ abi: earnAbi, data: sub.callData });
          assert.equal(one.functionName, "getPosition");
          const id = Number((one.args as readonly [bigint])[0]);
          ids.push(id);
          return { success: true, returnData: encodeFunctionResult({ abi: earnAbi, functionName: "getPosition", result: position(c.positions[id - 1]) as any }) };
        });
        if (ids[0] === c.failRecheckFrom) return answer({ error: { code: -32603, message: "internal error" } });
        c.rechecks.push(ids);
        return answer({ result: encodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", result: results }) });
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
    if (req.method === "eth_getLogs") {
      if (c.logsDown) return answer({ error: { code: -32603, message: "internal error" } });
      const f = req.params[0];
      const lo = Number(BigInt(f.fromBlock));
      const hi = Number(BigInt(f.toBlock));
      c.logRanges.push([lo, hi]);
      if (hi >= c.logsDownFrom) return answer({ error: { code: -32603, message: "internal error" } });
      if (hi - lo + 1 > 10_000) return answer({ error: { code: -32602, message: "block range is too wide" } });
      const inRange = c.logs.filter((l) => l.block >= lo && l.block <= hi);
      if (inRange.length > c.maxLogs) return answer({ error: { code: -32005, message: `query returned more than ${c.maxLogs} results` } });
      const logs = inRange
        .map((l, i) => {
          return {
            address: EARN_CORE.toLowerCase(),
            ...encoded(l),
            blockNumber: `0x${l.block.toString(16)}`,
            blockHash: `0x${"22".repeat(32)}`,
            transactionHash: l.tx,
            transactionIndex: "0x0",
            logIndex: `0x${i.toString(16)}`,
            removed: false,
          };
        });
      return answer({ result: logs });
    }
    if (req.method === "eth_getTransactionByHash") {
      const hash = req.params[0] as string;
      if (c.txLeft-- <= 0) return answer({ error: { code: -32603, message: "internal error" } });
      c.txReads.push(hash);
      return answer({
        result: {
          hash,
          from: c.senders[hash] ?? "0x00000000000000000000000000000000000000cc",
          to: EARN_CORE.toLowerCase(),
          blockHash: `0x${"22".repeat(32)}`,
          blockNumber: "0x60",
          transactionIndex: "0x0",
          nonce: "0x0",
          gas: "0x5208",
          gasPrice: "0x1",
          value: "0x0",
          input: "0x",
          type: "0x0",
          chainId: "0x164ce",
          v: "0x1b",
          r: `0x${"33".repeat(32)}`,
          s: `0x${"44".repeat(32)}`,
        },
      });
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

describe("a check reads only what can have changed, and goes on where it stopped", () => {
  let rpc: Awaited<ReturnType<typeof chain>>;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const cfg = (): Config => ({
    target: null,
    afterSec: 600,
    repeatSec: 900,
    stateFile: "",
    rpcUrl: rpc.url,
    healthUrl: null,
    core: EARN_CORE,
    secrets: [],
    report: "off",
    keepers: [DESK_KEEPER],
    explorer: "https://x.test",
  });
  const reset = (positions: { expiry: number; state: number }[]) => {
    rpc.positions = positions;
    rpc.pages.length = 0;
    rpc.rechecks.length = 0;
    rpc.delayMs = 0;
    rpc.failAfter = Infinity;
    rpc.calls = 0;
    rpc.clock = 0;
    rpc.logs = [];
    rpc.logsDown = false;
    rpc.logRanges.length = 0;
  };
  const openCount = (o: Observation) => (o.ok ? (o.open ?? []).reduce((n, g) => n + g.count, 0) : -1);
  // 650 positions, four pages: every third Open next week, id 5 Open and an hour late, the rest Settled.
  const many = (now: number) =>
    Array.from({ length: 650 }, (_, i) => (i === 4 ? { expiry: now - 3600, state: OPEN } : { expiry: now + 7 * 86_400, state: (i + 1) % 3 === 0 ? OPEN : 2 }));

  before(async () => {
    rpc = await chain();
  });

  test("the state's record of what was read: from scannedTo and openIds, else from the old watermark", () => {
    const s: AlertState = { ...emptyState(CORE), scanFrom: "40" };
    assert.deepEqual(knownProgress(s, EARN_CORE, 100n), { scannedTo: 40n, open: new Map(), recheck: null }, "an older state reads on from its watermark");
    const known = { ...s, scannedTo: "50", openIds: { [String(FIX)]: [41, 44], [String(FIX + 86_400)]: [3] } };
    assert.deepEqual(knownProgress(known, EARN_CORE, 100n), { scannedTo: 50n, open: new Map([[41n, FIX], [44n, FIX], [3n, FIX + 86_400]]), recheck: null });
    assert.deepEqual(progressState(knownProgress(known, EARN_CORE, 100n)), {
      scanFrom: "3",
      scannedTo: "50",
      openIds: { [String(FIX)]: [41, 44], [String(FIX + 86_400)]: [3] },
      recheck: null,
    });
    assert.deepEqual(knownProgress({ ...known, recheck: { to: "42", asOf: FIX } }, EARN_CORE, 100n).recheck, { to: 42n, asOf: FIX });
    assert.equal(knownProgress({ ...known, recheck: { to: "51", asOf: FIX } }, EARN_CORE, 100n).recheck, null, "a re-read mark past scannedTo is not trusted");
    assert.equal(knownProgress({ ...known, openIds: { [String(FIX)]: [50] } }, EARN_CORE, 100n).scannedTo, 40n, "an open id not below scannedTo is not trusted");
    assert.throws(() => knownProgress(known, EARN_CORE, 49n), /the RPC node is behind: it has 48 positions, and 49 were read before/, "a node behind the last one is no reason to forget what was read");
    assert.equal(knownProgress({ ...known, scannedTo: "x" }, EARN_CORE, 100n).scannedTo, 40n);
    assert.equal(knownProgress(known, "0x0000000000000000000000000000000000000001", 100n).scannedTo, 1n, "a state for another core is not used");
    assert.equal(progressState({ scannedTo: 9n, open: new Map(), recheck: null }).scanFrom, "9", "nothing open: the watermark is scannedTo");
  });

  test("out of time part way: a failed check that keeps what it read; the next runs go on, no id read twice or skipped", async () => {
    const now = nowSec();
    reset(many(now));
    rpc.delayMs = 120;
    let state = emptyState(CORE);
    const runs: Observation[] = [];
    for (let i = 0; i < 10; i++) {
      const obs = await observe(cfg(), state, now, 300);
      runs.push(obs);
      state = decide(state, obs, now, CFG).next;
      if (obs.ok) break;
    }
    const first = runs[0];
    assert.equal(first.ok, false, "four pages do not fit in one run here");
    assert.match((first as any).error, /^out of time for this run \(incomplete: read up to id \d+ of 650; the next check goes on from there\)$/);
    assert.ok(runs.length > 1 && runs.at(-1)!.ok, "a later run completes");
    assert.deepEqual(rpc.pages, [1n, 201n, 401n, 601n], "every page once, in order, across the runs");
    const last = runs.at(-1)!;
    assert.ok(last.ok);
    assert.deepEqual(last.groups, [{ expiry: now - 3600, count: 1 }]);
    assert.equal(openCount(last), 217);
    assert.equal(state.scannedTo, "651");
    assert.equal(state.failure, null);
  });

  test("a read that fails part way keeps the pages read; the next run reads on from there", async () => {
    const now = nowSec();
    reset(many(now));
    rpc.failAfter = 3; // nextPositionId and two pages answer, then every eth_call fails
    const bad = await observe(cfg(), emptyState(CORE), now, 5_000);
    assert.equal(bad.ok, false);
    assert.match((bad as any).error, /^RPC error -32603.*\(incomplete: read up to id 400 of 650; the next check goes on from there\)$/);
    const kept = decide(emptyState(CORE), bad, now, CFG).next;
    assert.equal(kept.scannedTo, "401");
    assert.equal(kept.failure!.checks, 1);
    assert.equal(Object.values(kept.openIds!).flat().length, 134, "the open ones of ids 1-400");
    rpc.failAfter = Infinity;
    rpc.pages.length = 0;
    const good = await observe(cfg(), kept, now, 5_000);
    assert.ok(good.ok);
    assert.deepEqual(rpc.pages, [401n, 601n]);
    assert.equal(openCount(good), 217);
    assert.deepEqual(good.groups, [{ expiry: now - 3600, count: 1 }]);
  });

  test("an incomplete check is never 'none' and never 'restored'; the first complete one is", () => {
    const failing: AlertState = { ...emptyState(CORE), failure: { since: FIX, checks: 12, lastError: "out of time for this run", lastSentAt: FIX + 600 } };
    const incomplete: Observation = {
      ok: false,
      core: CORE,
      error: "out of time for this run (incomplete: read up to id 400 of 650; the next check goes on from there)",
      progress: { scannedTo: 401n, open: new Map([[3n, FIX + 86_400]]), recheck: null },
    };
    const r = decide(failing, incomplete, FIX + 900, CFG);
    assert.ok(!r.events.some((e) => e.kind === "check_restored" || e.kind === "resolved"));
    assert.equal(r.next.failure!.checks, 13);
    assert.equal(r.next.failure!.since, FIX);
    assert.equal(r.next.scannedTo, "401");
    assert.deepEqual(r.next.openIds, { [String(FIX + 86_400)]: [3] });
    const done = decide(r.next, ok([]), FIX + 960, CFG);
    assert.deepEqual(done.events.map((e) => e.kind), ["check_restored"]);
    assert.equal(done.next.failure, null);
  });

  test("a node behind the last one asked: a failed check that keeps every id read; the next good one goes on", async () => {
    const now = nowSec();
    reset(many(now));
    let state = decide(emptyState(CORE), await observe(cfg(), emptyState(CORE), now, 5_000), now, CFG).next;
    const before = structuredClone(state);
    const all = rpc.positions;
    rpc.positions = all.slice(0, 649); // one position short of what was read
    const behind = await observe(cfg(), state, now, 5_000);
    assert.equal(behind.ok, false);
    assert.equal((behind as any).error, "the RPC node is behind: it has 649 positions, and 650 were read before");
    state = decide(state, behind, now, CFG).next;
    assert.deepEqual([state.scannedTo, state.openIds], [before.scannedTo, before.openIds]);
    rpc.positions = all;
    rpc.pages.length = 0;
    const good = await observe(cfg(), state, now, 5_000);
    assert.ok(good.ok);
    assert.deepEqual(rpc.pages, [], "nothing is read twice for it");
    assert.equal(openCount(good), 217);
  });

  test("a node that stopped following the chain is a failed check, not a count", async () => {
    const now = nowSec();
    reset(many(now));
    rpc.clock = -2 * 3600;
    const obs = await observe(cfg(), emptyState(CORE), now, 5_000);
    assert.equal(obs.ok, false);
    assert.match((obs as any).error, /^the RPC node is behind: its newest block is 2 h 00 min old$/);
    rpc.clock = -240;
    assert.ok((await observe(cfg(), emptyState(CORE), now, 5_000)).ok, "a few minutes is a slow chain, not a dead node");
  });

  test("a large fixing is read again a few calls at a time, and a failure part way keeps only what comes before it", async () => {
    const now = nowSec();
    reset(Array.from({ length: 8 * RECHECK_BATCH }, () => ({ expiry: now + 600, state: OPEN })));
    let state = decide(emptyState(CORE), await observe(cfg(), emptyState(CORE), now, 20_000), now, CFG).next;
    rpc.clock = 3600;
    rpc.delayMs = 500;
    rpc.mostWaiting = 0;
    const obs = await observe(cfg(), state, now + 3600, 20_000);
    assert.ok(obs.ok);
    assert.equal(rpc.mostWaiting, RECHECK_PARALLEL, "that many at once: not one by one, and not all eight");
    // The third call of the first group fails: the fourth's answer is not taken either.
    rpc.delayMs = 0;
    rpc.failRecheckFrom = 2 * RECHECK_BATCH + 1;
    const bad = await observe(cfg(), state, now + 3600, 5_000);
    rpc.failRecheckFrom = 0;
    assert.equal(bad.ok, false);
    assert.match((bad as any).error, /read 1000 of 4000 positions past expiry again/);
    state = decide(state, bad, now + 3600, CFG).next;
    assert.deepEqual(state.recheck, { to: "1001", asOf: state.recheck!.asOf });
  });

  test("a fixing too large to read again in one run: the next run goes on, each position read once per pass", async () => {
    const now = nowSec();
    const N = 3 * RECHECK_PARALLEL * RECHECK_BATCH;
    reset(Array.from({ length: N }, () => ({ expiry: now + 600, state: OPEN })));
    let state = emptyState(CORE);
    let obs = await observe(cfg(), state, now, 20_000);
    assert.ok(obs.ok);
    state = decide(state, obs, now, CFG).next;
    // An hour on, all of them are past expiry; every fourth has settled. The node has no logs to give.
    rpc.clock = 3600;
    rpc.logsDown = true;
    rpc.positions.forEach((p, i) => {
      if (i % 4 === 0) p.state = 2;
    });
    rpc.delayMs = 120;
    rpc.rechecks.length = 0;
    const runs: Observation[] = [];
    for (let i = 0; i < 6; i++) {
      obs = await observe(cfg(), state, now + 3600, 300);
      runs.push(obs);
      state = decide(state, obs, now + 3600, CFG).next;
      if (obs.ok) break;
    }
    assert.equal(runs[0].ok, false);
    assert.match((runs[0] as any).error, /^out of time for this run \(incomplete: read \d+ of 6000 positions past expiry again; the next check goes on from there\)$/);
    const last = runs.at(-1)!;
    assert.ok(last.ok, "a later run completes");
    const read = rpc.rechecks.flat();
    assert.deepEqual(read.sort((a, b) => a - b), Array.from({ length: N }, (_, i) => i + 1), "each position read again once, none skipped");
    assert.deepEqual(last.groups, [{ expiry: now + 600, count: (N * 3) / 4 }]);
    assert.equal(state.recheck, null, "a complete pass starts the next one afresh");
    rpc.delayMs = 0;
    rpc.rechecks.length = 0;
    obs = await observe(cfg(), state, now + 3600, 10_000);
    assert.ok(obs.ok);
    assert.equal(rpc.rechecks.flat().length, (N * 3) / 4, "the next pass reads the ones still open again");
  });

  test("a large fixing while it settles: told by its logs, with a sample of the positions read", async () => {
    const now = nowSec();
    const N = 3 * LOG_DUE;
    reset(Array.from({ length: N }, () => ({ expiry: now - 60, state: OPEN })));
    rpc.head = 5_000;
    let state = emptyState(CORE);
    let obs = await observe(cfg(), state, now, 20_000);
    assert.ok(obs.ok, (obs as any).error);
    state = decide(state, obs, now, CFG).next;
    const settle = (from: number, to: number, block: number) => {
      for (let id = from; id <= to; id++) {
        rpc.positions[id - 1].state = 2;
        rpc.logs.push({ id, tx: `0x${"ab".repeat(32)}`, block });
      }
    };
    settle(1, 1500, 4_990);
    rpc.rechecks.length = 0;
    rpc.pages.length = 0;
    obs = await observe(cfg(), state, now + 60, 20_000);
    assert.ok(obs.ok, (obs as any).error);
    assert.equal(openCount(obs), N - 1500);
    assert.equal(obs.byLogs, true);
    assert.equal(rpc.rechecks.flat().length, LOG_DUE, "a sample, not all of them");
    assert.ok(Math.min(...rpc.rechecks.flat()) > 1500 && Math.max(...rpc.rechecks.flat()) > N - 10, "spread over the ones left");
    state = decide(state, obs, now + 60, CFG).next;
    assert.equal(state.logsTo, "5000");
    // The next check reads only the blocks since.
    rpc.head = 5_060;
    settle(1501, 3500, 5_030);
    rpc.logRanges.length = 0;
    obs = await observe(cfg(), state, now + 120, 20_000);
    assert.ok(obs.ok);
    assert.deepEqual(rpc.logRanges, [[5_001, 5_060]]);
    assert.equal(openCount(obs), N - 3500);
    state = decide(state, obs, now + 120, CFG).next;
    // Few enough left: every one of them is read, and the logs no more.
    rpc.head = 5_120;
    settle(3501, N - 10, 5_100);
    rpc.rechecks.length = 0;
    obs = await observe(cfg(), state, now + 180, 20_000);
    assert.ok(obs.ok);
    assert.equal(openCount(obs), 10);
    state = decide(state, obs, now + 180, CFG).next;
    rpc.logRanges.length = 0;
    rpc.rechecks.length = 0;
    obs = await observe(cfg(), state, now + 240, 20_000);
    assert.ok(obs.ok);
    assert.equal(rpc.logRanges.length, 0);
    assert.equal(rpc.rechecks.flat().length, 10);
  });

  test("logs that are not whole are not believed: every position is read, over as many runs as it takes", async () => {
    const now = nowSec();
    const N = 3 * LOG_DUE;
    reset(Array.from({ length: N }, () => ({ expiry: now - 60, state: OPEN })));
    rpc.head = 5_000;
    let state = emptyState(CORE);
    let obs = await observe(cfg(), state, now, 20_000);
    assert.ok(obs.ok);
    state = decide(state, obs, now, CFG).next;
    // A third has settled; the node gives none of the logs.
    rpc.positions.forEach((p, i) => {
      if (i % 3 === 0) p.state = 2;
    });
    rpc.delayMs = 120;
    let runs = 0;
    do {
      obs = await observe(cfg(), state, now + 60, 450);
      state = decide(state, obs, now + 60, CFG).next;
    } while (!obs.ok && ++runs < 8);
    assert.ok(obs.ok, "it completes");
    assert.ok(runs > 0, "not in one run");
    assert.equal(openCount(obs), (N * 2) / 3);
  });

  test("a large fixing whose logs come in answers too large, and a run that ends part way, lose nothing", async () => {
    const now = nowSec();
    const N = 3 * LOG_DUE;
    reset(Array.from({ length: N }, () => ({ expiry: now - 60, state: OPEN })));
    rpc.head = 5_000;
    let state = emptyState(CORE);
    let obs = await observe(cfg(), state, now, 20_000);
    state = decide(state, obs, now, CFG).next;
    for (let id = 1; id <= 3000; id++) {
      rpc.positions[id - 1].state = 2;
      rpc.logs.push({ id, tx: `0x${"ab".repeat(32)}`, block: 4_960 + (id % 40) });
    }
    rpc.maxLogs = 400;
    obs = await observe(cfg(), state, now + 60, 20_000);
    rpc.maxLogs = Infinity;
    assert.ok(obs.ok, (obs as any).error);
    assert.equal(openCount(obs), N - 3000);
  });

  test("a position whose expiry passes while a pass is under way is read again, even below the mark", async () => {
    const now = nowSec();
    const first = RECHECK_PARALLEL * RECHECK_BATCH; // one group of calls
    const N = first + 500;
    reset(Array.from({ length: N }, (_, i) => ({ expiry: i === 6 ? now + 5400 : now + 600, state: OPEN })));
    let state = emptyState(CORE);
    let obs = await observe(cfg(), state, now, 10_000);
    assert.ok(obs.ok);
    state = decide(state, obs, now, CFG).next;
    rpc.clock = 3600; // all past expiry but id 7
    rpc.logsDown = true;
    rpc.delayMs = 400;
    rpc.rechecks.length = 0;
    obs = await observe(cfg(), state, now + 3600, 700);
    assert.equal(obs.ok, false);
    state = decide(state, obs, now + 3600, CFG).next;
    assert.deepEqual(rpc.rechecks.flat().sort((a, b) => a - b), Array.from({ length: first + 1 }, (_, i) => i + 1).filter((id) => id !== 7));
    assert.equal(state.recheck!.to, String(first + 2));
    rpc.clock = 7200; // id 7's expiry has passed too
    rpc.delayMs = 0;
    obs = await observe(cfg(), state, now + 7200, 10_000);
    assert.ok(obs.ok, (obs as any).error);
    assert.deepEqual(rpc.rechecks.at(-1)!.slice(0, 2), [7, first + 2], "id 7 is below the mark but was not read after its expiry");
    assert.equal(rpc.rechecks.flat().length, N);
    assert.deepEqual(obs.groups, [{ expiry: now + 600, count: N - 1 }, { expiry: now + 5400, count: 1 }]);
  });

  test("only Open positions whose expiry has passed are read again, at the check's block; a settled one leaves the record", async () => {
    const now = nowSec();
    reset([
      { expiry: now + 60, state: OPEN }, // its expiry passes once the clock moves
      { expiry: now + 7 * 86_400, state: OPEN }, // next week
      { expiry: now - 86_400, state: 2 }, // settled
      { expiry: now - 3600, state: OPEN }, // an hour late
    ]);
    let state = emptyState(CORE);
    const check = async (at: number) => {
      const obs = await observe(cfg(), state, at, 5_000);
      assert.ok(obs.ok, (obs as any).error);
      state = decide(state, obs, at, CFG).next;
      return obs;
    };
    let obs = await check(now);
    assert.deepEqual(rpc.pages, [1n]);
    assert.deepEqual(rpc.rechecks, [], "nothing was known open before");
    assert.deepEqual(obs.groups, [{ expiry: now - 3600, count: 1 }]);

    obs = await check(now);
    assert.deepEqual(rpc.pages, [1n], "no id read twice");
    assert.deepEqual(rpc.rechecks, [[4]], "the late one only; ids 1 and 2 cannot have changed");

    rpc.clock = 3600; // an hour on: id 1's expiry has passed
    obs = await check(now + 3600);
    assert.deepEqual(rpc.rechecks.at(-1), [1, 4]);
    assert.deepEqual(obs.groups, [{ expiry: now - 3600, count: 1 }, { expiry: now + 60, count: 1 }]);

    rpc.positions[0].state = 2;
    rpc.positions[3].state = 2;
    rpc.positions.push({ expiry: now + 7200, state: OPEN }); // written since: read as new
    obs = await check(now + 3600);
    assert.deepEqual(rpc.rechecks.at(-1), [1, 4]);
    assert.deepEqual(rpc.pages, [1n, 5n]);
    assert.deepEqual(obs.groups, []);
    assert.deepEqual(state.openIds, { [String(now + 7200)]: [5], [String(now + 7 * 86_400)]: [2] });

    const before = rpc.rechecks.length;
    obs = await check(now + 3600);
    assert.equal(rpc.rechecks.length, before, "nothing past expiry is known open: no Multicall3 call");
    assert.deepEqual(rpc.pages, [1n, 5n]);
  });
});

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
    // The count alone, as it was before ALERT_STALL_MIN; "settlement that goes on or stands still" has the default.
    ALERT_STALL_MIN: "0",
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
    assert.match(r.stdout, /block 100 · 7 new read \(ids 1-7\) · 0 past expiry read again · 5 open of 7 · overdue: \S+ \S+ UTC 3 \(1[23] min\)/);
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
    assert.equal(saved.scanFrom, "3", "the old watermark is still written: the lowest open id");
    assert.equal(saved.scannedTo, "8", "every id read");
    assert.deepEqual(Object.values(saved.openIds).flat(), [3, 4, 5, 6, 7], "the open ones, by expiry");
    assert.equal(saved.expiries[String(overdueExpiry)].firstCount, 3);

    hook.hits.length = 0;
    healthCalls = 0;
    rpc.pages.length = 0;
    const again = await run([]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /no new ids · 4 past expiry read again · 5 open of 7/);
    assert.deepEqual(rpc.pages, [], "no id is read twice");
    assert.deepEqual(rpc.rechecks.at(-1), [3, 4, 5, 6], "only the open ones past expiry are read again; 7 (next week) is not");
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

describe("the settlement report and the Telegram chat lookup, end to end", () => {
  let rpc: Awaited<ReturnType<typeof chain>>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  let state = "";
  const KEEPER = DESK_KEEPER.toLowerCase();
  const WRITER = "0x00000000000000000000000000000000000000dd";
  const TX_KEEPER = `0x${"ab".repeat(32)}` as Hex;
  const TX_WRITER = `0x${"cd".repeat(32)}` as Hex;
  const TG_TOKEN = "7777777:TELEGRAM-TOKEN-do-not-print-0123456";
  let expiry = 0;
  const env = (over: Record<string, string> = {}) => ({
    ALERT_RPC_URL: rpc.url,
    ALERT_HEALTH_URL: "off",
    ALERT_STATE_FILE: state,
    ALERT_WEBHOOK_KIND: "slack",
    ALERT_WEBHOOK_URL: `${hook.url}/services/T/B/SLACK-TOKEN-do-not-print`,
    ALERT_REPORT: "all",
    ALERT_EXPLORER_URL: "https://explorer.test",
    ALERT_STALL_MIN: "0",
    ...over,
  });

  before(async () => {
    rmSync(resolve(DIR, "report"), { recursive: true, force: true });
    mkdirSync(resolve(DIR, "report"), { recursive: true });
    state = resolve(DIR, "report/state.json");
    rpc = await chain();
    rpc.head = 50_000;
    hook = await webhook();
    expiry = Math.floor(Date.now() / 1000) - 20 * 60;
    // Id 1 an older settled fixing; ids 2-4 the fixing reported here (4 is its writer's own).
    rpc.positions = [
      { expiry: expiry - 7 * 86_400, state: 2 },
      { expiry, state: OPEN },
      { expiry, state: OPEN },
      { expiry, state: OPEN, writer: WRITER },
    ];
  });

  test("late, then all settled: the first alert, then one report with who settled them and an example", async () => {
    hook.hits.length = 0;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(hook.hits[0].body.text, /^Writ Earn: 3 positions of the .* fixing are still unsettled 20 min after expiry\./);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).watch, { [String(expiry)]: { minId: "1", open: 3, ids: [2, 3, 4] } });

    rpc.positions[1].state = 2;
    rpc.positions[2].state = 2;
    rpc.positions[3].state = 2;
    // Block = head - seconds before now: the keeper 3 min after expiry, the writer 5 min 30 s after.
    const blockAt = (t: number) => rpc.head - (Math.floor(Date.now() / 1000) - t);
    rpc.logs = [
      { id: 2, tx: TX_KEEPER, block: blockAt(expiry + 180) },
      { id: 3, tx: TX_KEEPER, block: blockAt(expiry + 180) },
      { id: 4, tx: TX_WRITER, block: blockAt(expiry + 330) },
    ];
    rpc.senders = { [TX_KEEPER]: KEEPER, [TX_WRITER]: WRITER };
    hook.hits.length = 0;
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.equal(
      hook.hits[0].body.text,
      `Writ Earn: all 3 positions of the ${fmtExpiry(expiry)} fixing are settled, the last one 5 min after expiry. Settled by the keeper 2, by their writer 1, by another wallet 0. 3 were still unsettled at the first late alert. Example: https://explorer.test/tx/${TX_KEEPER}`,
    );
    // The logs were read from about the expiry's block on, never wider than 10,000 blocks.
    assert.ok(rpc.logRanges.length >= 1);
    assert.ok(rpc.logRanges[0][0] <= blockAt(expiry) && rpc.logRanges[0][0] >= blockAt(expiry) - 200, `from ${rpc.logRanges[0][0]}`);
    assert.ok(rpc.logRanges.every(([a, b]) => b - a + 1 <= 10_000));
    assert.match(r.stdout, /sent via slack \(report /);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.deepEqual(saved.watch, {});
    assert.deepEqual(saved.expiries, {});

    hook.hits.length = 0;
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 0, "the report is sent once");
  });

  test("--report builds the report on demand, prints it with --dry-run and touches no state", async () => {
    const before = readFileSync(state, "utf8");
    hook.hits.length = 0;
    const r = await cli(["--report", String(expiry), "--dry-run"], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Settled by the keeper 2, by their writer 1, by another wallet 0\. Example: https:\/\/explorer\.test\/tx\/0xabab/);
    assert.doesNotMatch(r.stdout, /first late alert/);
    assert.equal(hook.hits.length, 0);
    assert.equal(readFileSync(state, "utf8"), before);
    const sent = await cli(["--report", String(expiry)], env());
    assert.equal(sent.code, 0, sent.stderr);
    assert.equal(hook.hits.length, 1);
    assert.doesNotMatch(sent.stdout + sent.stderr, /SLACK-TOKEN/);
    assert.equal((await cli(["--report"], env())).code, 2, "--report needs an expiry");
    assert.equal((await cli(["--report", "soon"], env())).code, 2);
    // No position with that expiry: refused, nothing sent.
    hook.hits.length = 0;
    const none = await cli(["--report", String(expiry + 3600)], env());
    assert.equal(none.code, 1);
    assert.match(none.stderr, /no position has the expiry/);
    assert.equal(hook.hits.length, 0);
  });

  test("--report on an expiry far back reads the logs in 10,000-block chunks", async () => {
    const old = Math.floor(Date.now() / 1000) - 6 * 3600;
    rpc.positions.push({ expiry: old, state: 2 });
    const id = rpc.positions.length;
    rpc.logs.push({ id, tx: TX_KEEPER, block: rpc.head - 6 * 3600 + 60 });
    rpc.logRanges.length = 0;
    const r = await cli(["--report", String(old), "--dry-run"], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /all 1 position of the .* fixing is settled, the last one 1 min after expiry\. Settled by the keeper 1,/);
    assert.ok(rpc.logRanges.length >= 1 && rpc.logRanges.every(([a, b]) => b - a + 1 <= 10_000));
  });

  test("a settled position whose log is not found is counted as such", async () => {
    // Expired 19 min ago and still open: late-alerted first.
    rpc.positions.push({ expiry: expiry + 60, state: OPEN });
    const id = rpc.positions.length;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    rpc.positions[id - 1].state = 2;
    hook.hits.length = 0;
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(
      hook.hits[0].body.text,
      /^Writ Earn: all 1 position of the .* fixing is settled\. Settled by the keeper 0, by their writer 0, by another wallet 0, log not found 1\. 1 was still unsettled at the first late alert\.$/,
    );
  });

  test("a report whose details cannot be read waits a few runs, then goes out saying so", async () => {
    // Expires in a moment: watched, never late.
    const soon = Math.floor(Date.now() / 1000) + 2;
    rpc.positions.push({ expiry: soon, state: OPEN });
    const id = rpc.positions.length;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    await new Promise((d) => setTimeout(d, 2500));
    rpc.positions[id - 1].state = 2;
    rpc.logsDown = true;
    hook.hits.length = 0;
    for (let k = 1; k < 5; k++) {
      r = await cli([], env());
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, new RegExp(`report waits for the next run \\(${k} of 5\\)`));
      assert.equal(JSON.parse(readFileSync(state, "utf8")).watch[String(soon)].reportTries, k);
    }
    assert.equal(hook.hits.length, 0, "nothing sent while it waits");
    r = await cli([], env());
    rpc.logsDown = false;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.text, /^Writ Earn: every position of the .* fixing is settled, 0 min after expiry\. Who settled them could not be read: RPC error -32603: internal error\.$/);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).watch, {}, "sent once");
  });

  test("--telegram-chats lists the chats the bot has seen and never prints the token", async () => {
    const updates = { ok: true, result: [{ update_id: 1, message: { chat: { id: -1001234567890, type: "supergroup", title: "Writ Ops" }, text: "/start@writ_ops_bot" } }] };
    const tg = await serve((req, _body, res) => {
      const body =
        req.url === `/bot${TG_TOKEN}/getMe` ? { ok: true, result: { username: "writ_ops_bot" } } : req.url === `/bot${TG_TOKEN}/getUpdates` ? updates : null;
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(body ?? { ok: false, description: "Not Found" }));
    });
    const r = await cli(["--telegram-chats"], { ALERT_TELEGRAM_BOT_TOKEN: TG_TOKEN, ALERT_TELEGRAM_API_URL: tg });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /bot @writ_ops_bot/);
    assert.match(r.stdout, /-1001234567890 {2}supergroup {2}Writ Ops/);
    assert.doesNotMatch(r.stdout + r.stderr, /TELEGRAM-TOKEN|7777777/);

    // Asked for when not in the env (the prompt is stood in for here).
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => lines.push(a.join(" "));
    try {
      const code = await main(["--telegram-chats"], { ALERT_TELEGRAM_API_URL: tg }, { askSecret: async () => TG_TOKEN });
      assert.equal(code, 0);
    } finally {
      console.log = log;
    }
    assert.ok(lines.some((l) => l.includes("-1001234567890")));
    assert.ok(!lines.join("\n").includes("TELEGRAM-TOKEN"));

    // A group upgraded to a supergroup: only the new id is listed.
    updates.result = [
      { update_id: 2, message: { chat: { id: -4012345678, type: "group", title: "Writ Ops" }, text: "/start@writ_ops_bot" } },
      { update_id: 3, message: { chat: { id: -4012345678, type: "group", title: "Writ Ops" }, migrate_to_chat_id: -1002222333444 } },
      { update_id: 4, message: { chat: { id: -1002222333444, type: "supergroup", title: "Writ Ops" }, text: "hi" } },
    ] as any;
    const moved = await cli(["--telegram-chats"], { ALERT_TELEGRAM_BOT_TOKEN: TG_TOKEN, ALERT_TELEGRAM_API_URL: tg });
    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /-1002222333444 {2}supergroup {2}Writ Ops/);
    assert.doesNotMatch(moved.stdout, /-4012345678/);

    // No chat seen yet: a hint, exit 1. A bad token: refused before any call.
    updates.result = [];
    const none = await cli(["--telegram-chats"], { ALERT_TELEGRAM_BOT_TOKEN: TG_TOKEN, ALERT_TELEGRAM_API_URL: tg });
    assert.equal(none.code, 1);
    assert.match(none.stdout, /no chats yet\. In the group, send \/start@writ_ops_bot/);
    const badToken = await cli(["--telegram-chats"], { ALERT_TELEGRAM_BOT_TOKEN: "not-a-token", ALERT_TELEGRAM_API_URL: tg });
    assert.equal(badToken.code, 2);
    assert.match(badToken.stderr, /no bot token in what arrived \(11 characters\)/);
    // A whole copied line, with the invisible marks a chat app adds, still works.
    updates.result = [{ update_id: 5, message: { chat: { id: -1001234567890, type: "supergroup", title: "Writ Ops" }, text: "hi" } }] as any;
    const copied = await cli(["--telegram-chats"], { ALERT_TELEGRAM_BOT_TOKEN: `Token: \u2066${TG_TOKEN.replace("7777777", "77777770")}\u2069 thanks\n`, ALERT_TELEGRAM_API_URL: tg });
    assert.equal(copied.code, 1, "a different token reaches the API (the stand-in answers 404)");
    assert.doesNotMatch(copied.stdout + copied.stderr, /TELEGRAM-TOKEN|77777770/);
  });
});

// ------------------------------------------------------------- capacity watch

describe("the report of a fixing of 20,000 positions", () => {
  const N = 20_000;
  const PER_TX = 40;
  const KEEPER = DESK_KEEPER.toLowerCase();
  const WRITER = "0x00000000000000000000000000000000000000aa";
  const txOf = (i: number) => `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex;
  const expiry = Math.floor(Date.now() / 1000) - 3600;
  let rpc: Awaited<ReturnType<typeof chain>>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  let state = "";
  const cfg = (): Config => ({ target: null, afterSec: 600, repeatSec: 900, stateFile: "", rpcUrl: rpc.url, healthUrl: null, core: EARN_CORE, secrets: [], report: "all", keepers: [DESK_KEEPER], explorer: "https://x.test" });
  const env = (over: Record<string, string> = {}) => ({
    ALERT_RPC_URL: rpc.url,
    ALERT_HEALTH_URL: "off",
    ALERT_STATE_FILE: state,
    ALERT_WEBHOOK_KIND: "slack",
    ALERT_WEBHOOK_URL: `${hook.url}/services/T/B/SLACK-TOKEN-do-not-print`,
    ALERT_REPORT: "all",
    ALERT_EXPLORER_URL: "https://explorer.test",
    ALERT_STALL_MIN: "0",
    ...over,
  });
  const ids = Array.from({ length: N }, (_, i) => i + 101);
  const want = { total: N, open: 0, keeper: N - 80, writer: 40, other: 40, fallback: 0, unknown: 0 };
  const counts = (r: any) => Object.fromEntries(Object.keys(want).map((k) => [k, r[k]]));

  before(async () => {
    rmSync(resolve(DIR, "large"), { recursive: true, force: true });
    mkdirSync(resolve(DIR, "large"), { recursive: true });
    state = resolve(DIR, "large/state.json");
    rpc = await chain();
    hook = await webhook();
    rpc.head = 50_000;
    // 100 of another fixing that settle among them, then the 20,000: 500
    // transactions of 40 within 250 blocks, whose logs are over viem's 10 MiB.
    const block = rpc.head - 3000;
    rpc.positions = [...Array.from({ length: 100 }, () => ({ expiry: expiry - 900, state: 2 })), ...ids.map(() => ({ expiry, state: 2 }))];
    rpc.logs = [
      ...ids.map((id, i) => ({ id, tx: txOf(Math.floor(i / PER_TX)), block: block + Math.floor(i / PER_TX / 2) })),
      ...Array.from({ length: 100 }, (_, i) => ({ id: i + 1, tx: txOf(9_000), block: block + 60 })),
    ];
    for (let t = 0; t < N / PER_TX; t++) rpc.senders[txOf(t)] = t === 3 ? WRITER : t === 7 ? "0x00000000000000000000000000000000000000ee" : KEEPER;
    rpc.senders[txOf(9_000)] = KEEPER;
  });

  test("the logs in one range are over the HTTP answer's size limit, and the RPC's own limit is met too", async () => {
    const hold: ReportHold = { known: ids };
    const r = await settlementReport(cfg(), expiry, hold, 50_000);
    assert.deepEqual(counts(r), want);
    assert.ok(rpc.logRanges.length > 3, "ranges were cut");
    rpc.maxLogs = 2_000;
    assert.deepEqual(counts(await settlementReport(cfg(), expiry, { known: ids }, 50_000)), want);
    rpc.maxLogs = Infinity;
  });

  test("read over several runs: each goes on where the last one stopped, nothing counted twice", async () => {
    rpc.txReads.length = 0;
    let progress: ReportHold["progress"];
    let r: any = null;
    let runs = 0;
    for (; runs < 12 && !r; runs++) {
      rpc.txLeft = 150; // then the reads of this run fail
      const hold: ReportHold = { known: runs ? [] : ids, progress };
      r = await settlementReport(cfg(), expiry, hold, 50_000).catch((err) => {
        assert.ok(hold.moved, `run ${runs} got further: ${err.message}`);
        return null;
      });
      progress = JSON.parse(JSON.stringify(hold.progress)); // as the state file keeps it
    }
    rpc.txLeft = Infinity;
    assert.ok(runs > 1, "it did not fit in one");
    assert.deepEqual(counts(r), want);
    assert.equal(new Set(rpc.txReads).size, N / PER_TX, "the other fixing's transaction is not read");
    assert.ok(rpc.txReads.length < (N / PER_TX) * 2, `${rpc.txReads.length} reads for ${N / PER_TX} transactions`);
  });

  test("a node behind the block where all was seen settled is not read from", async () => {
    await assert.rejects(settlementReport(cfg(), expiry, { known: ids, seenAt: 50_001n }, 5_000), /the RPC node is behind: its newest block is 50000/);
  });

  test("a state from before the ids were kept, with its fixing settled: the logs tell which are its own", async () => {
    writeState(state, { ...emptyState(CORE), scanFrom: String(N + 101), scannedTo: String(N + 101), openIds: {}, watch: { [String(expiry)]: { minId: "1", open: 12, reportTries: 3 } } });
    hook.hits.length = 0;
    const r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.text, /^Writ Earn: all 20000 positions of the .* fixing are settled, the last one \d+ min after expiry\. Settled by the keeper 19920, by their writer 40, by another wallet 40\. Example: /);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).watch, {});
  });

  test("a run that stops part way keeps the report's place in the state, and does not count as a failed try", async () => {
    const key = String(expiry);
    writeState(state, { ...emptyState(CORE), scanFrom: String(N + 101), scannedTo: String(N + 101), openIds: {}, watch: { [key]: { minId: "101", open: 12, ids, reportTries: 4 } } });
    hook.hits.length = 0;
    // The logs of the later half cannot be read.
    const cut = rpc.head - 3000 + 125;
    rpc.logsDownFrom = cut;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /report goes on with the next run \(read below block \d+, up to 50000\): RPC error -32603/);
    assert.equal(hook.hits.length, 0);
    const w = JSON.parse(readFileSync(state, "utf8")).watch[key];
    assert.equal(w.progress.from, String(cut));
    assert.equal(w.progress.missing.length, N / 2);
    assert.equal(w.reportTries, undefined);
    assert.equal(w.ids, undefined, "not kept twice");
    rpc.logsDownFrom = Infinity;
    r = await cli([], env());
    assert.equal(hook.hits.length, 1, r.stderr);
    assert.match(hook.hits[0].body.text, /^Writ Earn: all 20000 positions .* Settled by the keeper 19920, by their writer 40, by another wallet 40\./);
  });

  test("--report without any state reads every position, and with some still open says so", async () => {
    rmSync(state, { force: true });
    hook.hits.length = 0;
    rpc.positions[N + 99].state = OPEN;
    const logs = rpc.logs;
    rpc.logs = logs.filter((l) => l.id !== N + 100);
    const r = await cli(["--report", String(expiry)], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(hook.hits[0].body.text, /^Writ Earn: 19999 of 20000 positions .* Settled by the keeper 19919, by their writer 40, by another wallet 40\. 1 position still open\./);
    assert.equal(existsSync(state), false, "no state written");
    rpc.positions[N + 99].state = 2;
    rpc.logs = logs;
  });
});

describe("capacity watch (ALERT_CAPACITY)", () => {
  const T0 = FIX + 3600;
  const closedBoth = { json: { ok: true, checks: { capacity: { ok: false, roomUsdc: "2.81", roomBtc: "0.00000000", put: { state: "closed" }, call: { state: "closed" } } } } };
  const putOnly = { json: { ok: true, checks: { capacity: { ok: false, roomUsdc: "900.00", roomBtc: "0.00000000", put: { state: "closed" }, call: { state: "open" } } } } };
  const openBoth = { json: { ok: true, checks: { capacity: { ok: true, roomUsdc: "2002.81", roomBtc: "1.00000000", put: { state: "open" }, call: { state: "open" } } } } };

  test("health's answer: sides, unknown when it cannot be had or computed, unsupported when the desk does not report it", () => {
    assert.deepEqual(capacityFromHealth(closedBoth), { known: true, put: "closed", call: "closed", roomUsdc: "2.81", roomBtc: "0.00000000", siteOk: true });
    assert.deepEqual(capacityFromHealth({ error: "HTTP 502" }), { known: false, reason: "health unavailable (HTTP 502)" });
    assert.deepEqual(capacityFromHealth({ json: { ok: false, checks: { capacity: { ok: null, state: "unknown", reason: "maker book unreadable: over rate limit" } } } }), {
      known: false,
      reason: "maker book unreadable: over rate limit",
    });
    assert.deepEqual(capacityFromHealth({ json: { ok: true, checks: { settlement: {} } } }), { unsupported: true });
    // A side state the watch does not know is unknown, not open.
    assert.equal((capacityFromHealth({ json: { checks: { capacity: { put: { state: "weird" }, call: { state: "open" } } } } }) as any).put, "unknown");
  });

  test("closed: nothing before ALERT_AFTER_MIN, one alert at it, quiet, a repeat, back once", () => {
    const v = capacityFromHealth(closedBoth);
    let r = decideCapacity(null, v, T0, CFG);
    assert.deepEqual(r.events, []);
    assert.equal(r.next!.since, T0);
    r = decideCapacity(r.next, v, T0 + 300, CFG);
    assert.deepEqual(r.events, [], "5 min in: not yet");
    r = decideCapacity(r.next, v, T0 + 600, CFG);
    assert.equal(r.events.length, 1);
    assert.deepEqual(r.events[0], { kind: "capacity_out", closed: ["put", "call"], partial: [], age: 600, repeat: false, roomUsdc: "2.81", roomBtc: "0.00000000", siteOk: true });
    r = decideCapacity(r.next, v, T0 + 900, CFG);
    assert.deepEqual(r.events, [], "no repeat within ALERT_REPEAT_MIN");
    r = decideCapacity(r.next, v, T0 + 1500, CFG);
    assert.equal(r.events.length, 1);
    assert.equal((r.events[0] as any).repeat, true);
    r = decideCapacity(r.next, capacityFromHealth(openBoth), T0 + 1560, CFG);
    assert.deepEqual(r.events, [], "open again, but not yet for ALERT_AFTER_MIN");
    assert.equal(r.next!.okSince, T0 + 1560);
    r = decideCapacity(r.next, capacityFromHealth(openBoth), T0 + 2160, CFG);
    assert.deepEqual(r.events, [{ kind: "capacity_back", was: "closed", age: 1560, put: "open", call: "open", roomUsdc: "2002.81", roomBtc: "1.00000000" }]);
    assert.equal(r.next, null);
    assert.deepEqual(decideCapacity(r.next, capacityFromHealth(openBoth), T0 + 2220, CFG).events, []);
  });

  test("a change of sides goes out at once; a problem over before ALERT_AFTER_MIN says nothing", () => {
    let r = decideCapacity(null, capacityFromHealth(closedBoth), T0, CFG);
    r = decideCapacity(r.next, capacityFromHealth(closedBoth), T0 + 600, CFG);
    assert.equal(r.events.length, 1);
    r = decideCapacity(r.next, capacityFromHealth(putOnly), T0 + 660, CFG);
    assert.equal(r.events.length, 1, "calls reopened: said at once");
    assert.deepEqual((r.events[0] as any).closed, ["put"]);
    assert.equal(r.next!.since, T0, "the problem's start is kept");

    const brief = decideCapacity(null, capacityFromHealth(closedBoth), T0, CFG);
    let over = decideCapacity(brief.next, capacityFromHealth(openBoth), T0 + 120, CFG);
    assert.deepEqual(over.events, []);
    over = decideCapacity(over.next, capacityFromHealth(openBoth), T0 + 720, CFG);
    assert.deepEqual(over.events, [], "never said, so its end is not said either");
    assert.equal(over.next, null);
  });

  test("unknown is its own problem, said after ALERT_AFTER_MIN, and never counted as open", () => {
    const u = capacityFromHealth({ error: "rate limited" });
    let r = decideCapacity(null, u, T0, CFG);
    r = decideCapacity(r.next, u, T0 + 600, CFG);
    assert.deepEqual(r.events, [{ kind: "capacity_unknown", age: 600, repeat: false, reason: "health unavailable (rate limited)" }]);
    r = decideCapacity(r.next, capacityFromHealth(openBoth), T0 + 660, CFG);
    assert.deepEqual(r.events, []);
    r = decideCapacity(r.next, capacityFromHealth(openBoth), T0 + 1260, CFG);
    assert.equal(r.events.length, 1);
    assert.equal((r.events[0] as any).kind, "capacity_back");
    assert.equal((r.events[0] as any).was, "unknown");
    assert.equal((r.events[0] as any).age, 660);
    // One side the desk could not price is unknown too, unless the other is closed.
    const half = capacityFromHealth({ json: { ok: true, checks: { capacity: { roomUsdc: "5", roomBtc: "1", put: { state: "open" }, call: { state: "unknown" } } } } });
    const h1 = decideCapacity(null, half, T0, CFG);
    assert.equal(h1.next!.problem, "unknown");
  });

  test("closed, then a health read that fails now and then: still closed; failing for ALERT_AFTER_MIN: unknown at once", () => {
    const c = capacityFromHealth(closedBoth);
    const u = capacityFromHealth({ error: "rate limited" });
    let r = decideCapacity(null, c, T0, CFG);
    r = decideCapacity(r.next, c, T0 + 600, CFG);
    assert.equal(r.events.length, 1);
    r = decideCapacity(r.next, u, T0 + 660, CFG);
    assert.deepEqual(r.events, [], "one failed read changes nothing");
    assert.equal(r.next!.problem, "closed");
    r = decideCapacity(r.next, c, T0 + 720, CFG);
    assert.deepEqual(r.events, []);
    assert.equal(r.next!.unknownSince, null, "a good read clears the failures");
    r = decideCapacity(r.next, u, T0 + 780, CFG);
    r = decideCapacity(r.next, u, T0 + 1200, CFG);
    assert.deepEqual(r.events, [], "failing for 7 min: not yet");
    r = decideCapacity(r.next, u, T0 + 1380, CFG);
    assert.equal(r.events.length, 1, "failing for 10 min: unknown, said at once (a change)");
    assert.equal(r.events[0].kind, "capacity_unknown");
    assert.equal((r.events[0] as any).age, 600, "the time it could not be read, not the time it was closed");
    r = decideCapacity(r.next, c, T0 + 1440, CFG);
    assert.equal(r.events.length, 1, "readable and still closed: said at once (a change)");
    assert.equal(r.events[0].kind, "capacity_out");
  });

  test("a desk hovering at its floors is one problem with its repeats, not a message a minute", () => {
    const c = capacityFromHealth(closedBoth);
    const o = capacityFromHealth(openBoth);
    let r: { events: any[]; next: any } = { events: [], next: null };
    const sent: string[] = [];
    // Closed and open on alternate minutes for an hour.
    for (let m = 0; m <= 60; m++) {
      r = decideCapacity(r.next, m % 2 ? o : c, T0 + m * 60, CFG);
      sent.push(...r.events.map((e) => `${m}:${e.kind}${e.repeat ? "(repeat)" : ""}`));
    }
    assert.deepEqual(sent, ["10:capacity_out", "26:capacity_out(repeat)", "42:capacity_out(repeat)", "58:capacity_out(repeat)"]);
    // Then open for good: back once, ALERT_AFTER_MIN later.
    for (let m = 61; m <= 75; m++) {
      r = decideCapacity(r.next, o, T0 + m * 60, CFG);
      sent.push(...r.events.map((e) => `${m}:${e.kind}`));
    }
    assert.deepEqual(sent.slice(4), ["71:capacity_back"]);
  });

  test("unknown, then the desk reads closed: closed is said at once, timed from the reading that said so", () => {
    const u = capacityFromHealth({ error: "HTTP 502" });
    let r = decideCapacity(null, u, T0, CFG);
    r = decideCapacity(r.next, u, T0 + 600, CFG);
    assert.equal(r.events[0].kind, "capacity_unknown");
    r = decideCapacity(r.next, capacityFromHealth(closedBoth), T0 + 660, CFG);
    assert.equal(r.events.length, 1);
    assert.equal(r.events[0].kind, "capacity_out");
    assert.equal((r.events[0] as any).age, 0);
    assert.match(capacityLine(r.events[0] as any), /^Writ Earn capacity: no new puts or calls can open, as of this check\. /);
    r = decideCapacity(r.next, capacityFromHealth(closedBoth), T0 + 660 + 900, CFG);
    assert.match(capacityLine(r.events[0] as any), /can open, for 15 min \(unchanged\)/);
  });

  test("one failed health read in eight, all others open: never a problem, however long it goes on", () => {
    const u = capacityFromHealth({ error: "rate limited" });
    const o = capacityFromHealth(openBoth);
    let next: any = null;
    for (let m = 0; m <= 180; m++) {
      const r = decideCapacity(next, m % 8 === 0 ? u : o, T0 + m * 60, CFG);
      assert.deepEqual(r.events, [], `minute ${m}`);
      next = r.next;
    }
  });

  test("a message's time is that of what it names: each side's own, and shorter readings that said otherwise are told", () => {
    const u = capacityFromHealth({ error: "HTTP 502" });
    const feed = (views: any[]) => {
      let next: any = null;
      const lines: string[] = [];
      views.forEach((v, m) => {
        const r = decideCapacity(next, v, T0 + m * 60, CFG);
        next = JSON.parse(JSON.stringify(r.next)); // as the state file keeps it
        lines.push(...r.events.map((e) => `${m}: ${eventLine(e)}`));
      });
      return lines;
    };
    const times = (n: number, h: any) => Array.from({ length: n }, () => (h.known === false ? h : capacityFromHealth(h)));
    // Puts closed for 3 h, then calls too: both only since then.
    let lines = feed([...times(180, putOnly), ...times(1, closedBoth)]);
    assert.match(lines.at(-1)!, /^180: .*no new puts or calls can open, as of this check\./);
    // Closed for 3 h, then unreadable.
    lines = feed([...times(180, closedBoth), ...times(11, u)]);
    assert.match(lines.at(-1)!, /^190: .*could not be read for 10 min:/);
    // Open on every other reading.
    lines = feed(Array.from({ length: 11 }, (_, m) => capacityFromHealth(m % 2 ? openBoth : closedBoth)));
    assert.match(lines[0], /^10: .*can open, on and off for 10 min\./);
    // Unreadable for a few of them.
    lines = feed([...times(4, closedBoth), ...times(3, u), ...times(4, closedBoth)]);
    assert.match(lines[0], /^10: .*can open, for 10 min, with some checks unreadable\./);
    // Unreadable, said, readable and open for good: back after the unreadable time.
    lines = feed([...times(12, u), ...times(12, openBoth)]);
    assert.match(lines.at(-1)!, /^22: .*capacity can be read again after 12 min /);
  });

  test("an older state file, which knows only since when there was a problem, is read on", () => {
    const old = { problem: "closed" as const, closed: ["put"], since: T0, lastSentAt: T0 + 600, sentKey: "closed:put", okSince: null, unknownSince: null };
    let r = decideCapacity(old, capacityFromHealth(putOnly), T0 + 1500, CFG);
    assert.equal((r.events[0] as any).age, 1500);
    r = decideCapacity(old, capacityFromHealth(closedBoth), T0 + 1500, CFG);
    assert.equal((r.events[0] as any).age, 0, "calls were not closed before");
    const unknown = { problem: "unknown" as const, closed: [], since: T0, lastSentAt: T0 + 600, sentKey: "unknown", okSince: null, unknownSince: null };
    r = decideCapacity(unknown, capacityFromHealth({ error: "HTTP 502" }), T0 + 1500, CFG);
    assert.equal((r.events[0] as any).age, 1500);
  });

  test("a side that cannot be read is said to be unknown next to a closed one, never open", () => {
    const h = { json: { ok: true, checks: { capacity: { roomUsdc: "5", roomBtc: "0", put: { state: "closed" }, call: { state: "unknown" } } } } };
    let r = decideCapacity(null, capacityFromHealth(h), T0, CFG);
    r = decideCapacity(r.next, capacityFromHealth(h), T0 + 600, CFG);
    assert.match(capacityLine(r.events[0] as any), /no new puts can open \(whether calls can is unknown\), for 10 min\./);
    const both = capacityFromHealth({ json: { checks: { capacity: { put: { state: "unknown" }, call: { state: "unknown" } } } } });
    r = decideCapacity(null, both, T0, CFG);
    r = decideCapacity(r.next, both, T0 + 600, CFG);
    assert.match(capacityLine(r.events[0] as any), /the desk reports puts and calls as unknown\./);
  });

  test("a desk that stops reporting its capacity is unknown; one that never did is not watched", () => {
    const none = { json: { ok: true, checks: { settlement: {} } } };
    assert.deepEqual(capacityView(none, false), { unsupported: true });
    assert.deepEqual(capacityView(none, true), { known: false, reason: "/api/health no longer reports it" });
    assert.deepEqual(capacityView(openBoth, true), capacityFromHealth(openBoth));
  });

  test("a desk that does not report capacity keeps the state and sends nothing", () => {
    const prev = { problem: "closed" as const, closed: ["put"], since: T0, lastSentAt: T0 + 600, sentKey: "closed:put" };
    assert.deepEqual(decideCapacity(prev, { unsupported: true }, T0 + 1200, CFG), { events: [], next: prev });
  });

  test("the lines read as agreed", () => {
    assert.equal(
      capacityLine({ kind: "capacity_out", closed: ["put", "call"], partial: [], age: 600, repeat: false, roomUsdc: "2.81", roomBtc: "0.00000000", siteOk: true }),
      "Writ Earn capacity: no new puts or calls can open, for 10 min. The site is otherwise healthy. Room above the floors: 0.0000 BTC and 2.81 USDC, held quotes counted. Fund the maker (depositMakerUsdc, depositMakerBtc).",
    );
    assert.equal(
      capacityLine({ kind: "capacity_out", closed: ["put"], partial: [], age: 1500, repeat: true, roomUsdc: "900.00", roomBtc: "0.00000000", siteOk: null }),
      "Writ Earn capacity: no new puts can open (calls still can), for 25 min (unchanged). Room above the floors: 0.0000 BTC and 900.00 USDC, held quotes counted. Fund the maker (depositMakerUsdc, depositMakerBtc).",
    );
    assert.equal(
      capacityLine({ kind: "capacity_out", closed: ["call"], partial: ["put"], age: 600, repeat: false, roomUsdc: "3", roomBtc: "0.5", siteOk: false }),
      "Writ Earn capacity: no new calls can open (puts only at some strikes), for 10 min. /api/health also reports a fault. Room above the floors: 0.5000 BTC and 3.00 USDC, held quotes counted. Fund the maker (depositMakerUsdc, depositMakerBtc).",
    );
    assert.equal(
      capacityLine({ kind: "capacity_unknown", age: 600, repeat: false, reason: "health unavailable (HTTP 502)" }),
      "Writ Earn capacity: whether new positions can open could not be read for 10 min: health unavailable (HTTP 502). Treat it as unknown, not as open.",
    );
    assert.equal(
      capacityLine({ kind: "capacity_back", was: "closed", age: 11_400, put: "open", call: "partial", roomUsdc: "2002.81", roomBtc: "1.00000000" }),
      "Writ Earn capacity: new positions can open again after 3 h 10 min (puts open, calls partial). Room above the floors: 1.0000 BTC and 2002.81 USDC, held quotes counted.",
    );
    // Never folded into "and N more" with short test expiries, and no keeper context on its own.
    const many = Array.from({ length: 12 }, (_, i) => ({ kind: "first" as const, expiry: FIX + 900 * (i + 1), count: 1, age: 700 }));
    const text = formatMessage([...many, { kind: "capacity_unknown", age: 600, repeat: false, reason: "x" }], "Keeper ctx");
    assert.match(text, /Writ Earn capacity: whether new positions can open/);
    assert.equal(formatMessage([{ kind: "capacity_unknown", age: 600, repeat: false, reason: "x" }], "Keeper ctx").includes("Keeper ctx"), false);
  });

  test("config: off by default; on needs a health URL; anything else is refused", () => {
    assert.equal(readConfig({}, { needTarget: false }).capacity, false);
    assert.equal(readConfig({ ALERT_CAPACITY: "on" }, { needTarget: false }).capacity, true);
    assert.throws(() => readConfig({ ALERT_CAPACITY: "on", ALERT_HEALTH_URL: "off" }, { needTarget: false }), /ALERT_CAPACITY=on reads ALERT_HEALTH_URL/);
    assert.throws(() => readConfig({ ALERT_CAPACITY: "yes" }, { needTarget: false }), /ALERT_CAPACITY must be on or off/);
  });

  test("the state file keeps the capacity watch", () => {
    mkdirSync(DIR, { recursive: true });
    const file = resolve(DIR, "capacity-state.json");
    const st: AlertState = { ...emptyState(CORE), capacity: { problem: "closed", closed: ["put", "call"], since: T0, lastSentAt: T0 + 600, sentKey: "closed:put,call" } };
    writeState(file, st);
    assert.deepEqual(readState(file, CORE).state.capacity, st.capacity);
    rmSync(file);
  });
});

describe("capacity early warning (puts and calls apart)", () => {
  const T0 = FIX + 3600;
  const WARN = { ...DEFAULT_CAPACITY_WARN, afterSec: 600 };
  const health = (putBtc: string, callUsdc: string, sides = { put: "open", call: "open" }) => ({
    json: {
      ok: true,
      checks: {
        capacity: {
          ok: true,
          roomUsdc: String(Number(callUsdc) + 1200),
          roomBtc: putBtc,
          callRoomUsdc: callUsdc,
          put: { state: sides.put, maxBtcEveryCell: "0.4000" },
          call: { state: sides.call, maxBtcEveryCell: "1.9600" },
        },
      },
    },
  });
  const view = (h: any) => capacityFromHealth(h);
  // Six hours of samples, one every SAMPLE_SEC, falling linearly to the given rooms.
  const history = (now: number, put: [number, number], call: [number, number]) => {
    const out: { at: number; putBtc: number; callUsdc: number }[] = [];
    for (let at = now - 6 * 3600; at < now; at += SAMPLE_SEC) {
      const f = (at - (now - 6 * 3600)) / (6 * 3600);
      out.push({ at, putBtc: put[0] + (put[1] - put[0]) * f, callUsdc: call[0] + (call[1] - call[0]) * f });
    }
    return out;
  };

  test("levels: puts on the BTC room, calls on callRoomUsdc (the room less the put reserve); none when unknown", () => {
    assert.deepEqual(capacityLevels(health("12.9644", "1029571.47")), { putBtc: 12.9644, callUsdc: 1029571.47, putMaxBtc: 0.4, callMaxBtc: 1.96 });
    // An older desk without callRoomUsdc: the whole USDC room.
    assert.equal(capacityLevels({ json: { checks: { capacity: { roomUsdc: "500", roomBtc: "1", put: { state: "open" }, call: { state: "open" } } } } })!.callUsdc, 500);
    assert.equal(capacityLevels({ error: "HTTP 502" }), null);
    assert.equal(capacityLevels({ json: { checks: { capacity: { state: "unknown" } } } }), null);
    assert.equal(capacityLevels({ json: { checks: { capacity: { roomUsdc: "?", roomBtc: "1" } } } }), null);
    assert.equal(capacityLevels({ json: { checks: {} } }), null);
  });

  test("samples: one per SAMPLE_SEC, only as far back as the window needs", () => {
    const lv = capacityLevels(health("5", "200000"))!;
    let s = nextSamples(undefined, lv, T0, WARN.rateSec);
    assert.equal(s.length, 1);
    s = nextSamples(s, lv, T0 + 60, WARN.rateSec);
    assert.equal(s.length, 1, "a minute later: not yet");
    s = nextSamples(s, lv, T0 + SAMPLE_SEC, WARN.rateSec);
    assert.equal(s.length, 2);
    s = nextSamples(s, null, T0 + 2 * SAMPLE_SEC, WARN.rateSec);
    assert.equal(s.length, 2, "nothing read, nothing added");
    s = nextSamples(s, lv, T0 + WARN.rateSec + 2 * SAMPLE_SEC, WARN.rateSec);
    assert.deepEqual(s.map((x) => x.at), [T0 + SAMPLE_SEC, T0 + WARN.rateSec + 2 * SAMPLE_SEC], "the oldest one dropped");
  });

  test("rate: net fall over the window, hours left at it; unknown until half the window is covered; none when it only grows", () => {
    const now = T0 + 7 * 3600;
    const s = history(now, [8, 5], [400_000, 340_000]);
    const put = capacityRate(s, "put", now, 5, WARN.rateSec);
    assert.ok(Math.abs(put.perHour! - 0.5) < 1e-9);
    assert.ok(Math.abs(put.hours! - 10) < 1e-9);
    assert.equal(put.span, 6 * 3600);
    const call = capacityRate(s, "call", now, 340_000, WARN.rateSec);
    assert.ok(Math.abs(call.hours! - 34) < 1e-9);
    // Funded since: the deposit is not netted against the fall.
    const funded = capacityRate(s, "put", now, 9, WARN.rateSec);
    assert.ok(Math.abs(funded.added! - (9 - s.at(-1)!.putBtc)) < 1e-9);
    assert.ok(Math.abs(funded.perHour! - (8 - s.at(-1)!.putBtc) / 6) < 1e-9, "what it fell before the deposit");
    // Only grew: no fall, no estimate.
    assert.equal(capacityRate(history(now, [5, 5], [1, 1]), "put", now, 9, WARN.rateSec).hours, null);
    // Two hours of samples only: not known yet.
    const short = s.filter((x) => x.at >= now - 2 * 3600);
    assert.deepEqual(capacityRate(short, "put", now, 5, WARN.rateSec).perHour, null);
  });

  test("a deposit does not hide the fall: the warning comes ALERT_CAPACITY_WARN_HOURS ahead, not in the last hour", () => {
    let room = 45;
    let s: any[] = [];
    let first: { left: number; line: string } | null = null;
    let st: any = null;
    for (let m = 0; m <= 24 * 60 && !first; m++) {
      room -= 3 / 60;
      if (m === 8 * 60) room += 15;
      const now = T0 + m * 60;
      const lv = { putBtc: room, callUsdc: 1e6, putMaxBtc: null, callMaxBtc: null };
      s = nextSamples(s, lv, now, WARN.rateSec);
      const r = decideCapacityLow(st, lv, { put: capacityRate(s, "put", now, room, WARN.rateSec), call: capacityRate(s, "call", now, 1e6, WARN.rateSec) }, view(health(String(room), "1000000")), now, WARN);
      st = r.next;
      if (r.events.length) first = { left: room / 3, line: eventLine(r.events[0]) };
    }
    assert.ok(first!.left > 11 && first!.left <= 12, `said ${first!.left.toFixed(1)} h ahead`);
    // An hour later, with the deposit in the window: the true rate, and what was left out of it.
    const now = T0 + 9 * 3600;
    const hist = history(now, [24, 24], [1, 1]).map((x, i, a) => ({ ...x, putBtc: 24 - 3 * (i / a.length) * 6 + (i >= 60 ? 15 : 0) }));
    const rate = capacityRate(hist, "put", now, 21, WARN.rateSec);
    assert.ok(Math.abs(rate.perHour! - 3) < 0.05, `${rate.perHour}`);
    assert.match(capacityLowLine({ kind: "capacity_low", side: "put", room: 21, warnAt: 2, rate, maxBtc: null, age: 600, repeat: false }), /it fell 2\.9583 BTC an hour \(leaving out 14\.7500 BTC that came in\): about 7 h 05 min left/);
  });

  test("quotes held for a minute and small rises do not read as money spent: the rate stays the net one", () => {
    const now = T0 + 7 * 3600;
    const flat = history(now, [10, 10], [1, 1]);
    const held = flat.map((x, i) => ({ ...x, putBtc: i % 5 === 2 ? 7 : 10 }));
    assert.equal(capacityRate(held, "put", now, 10, WARN.rateSec).perHour, 0);
    const wobble = flat.map((x, i) => ({ ...x, putBtc: 10 + 0.4 * Math.sin(i) }));
    const r = capacityRate(wobble, "put", now, 10, WARN.rateSec);
    assert.equal(r.added, undefined);
    assert.equal(r.perHour, (wobble[0].putBtc - 10) / 6);
  });

  test("time nobody could read is not time a side was fine: 'no longer low' starts over", () => {
    const low = capacityLevels(health("1", "500000"))!;
    const fine = capacityLevels(health("3", "500000"))!;
    const rate = { perHour: null, hours: null, span: 0 };
    const rates = { put: rate, call: rate };
    const v = view(health("3", "500000"));
    let r = decideCapacityLow(null, low, rates, v, T0, WARN);
    r = decideCapacityLow(r.next, low, rates, v, T0 + 600, WARN);
    assert.equal(r.events.length, 1);
    r = decideCapacityLow(r.next, fine, rates, v, T0 + 660, WARN);
    for (let m = 12; m < 21; m++) r = decideCapacityLow(r.next, null, null, view({ error: "HTTP 502" }), T0 + m * 60, WARN);
    r = decideCapacityLow(r.next, fine, rates, v, T0 + 1260, WARN);
    assert.deepEqual(r.events, [], "one good reading after nine unreadable minutes");
    r = decideCapacityLow(r.next, fine, rates, v, T0 + 1860, WARN);
    assert.deepEqual(r.events.map((e) => e.kind), ["capacity_low_over"]);
  });

  test("a side under its level: said after ALERT_AFTER_MIN, apart from the other side, repeated, and over once", () => {
    const h = health("1.5", "500000");
    const lv = capacityLevels(h)!;
    const rates = { put: capacityRate([], "put", T0, lv.putBtc, WARN.rateSec), call: capacityRate([], "call", T0, lv.callUsdc, WARN.rateSec) };
    let r = decideCapacityLow(null, lv, rates, view(h), T0, WARN);
    assert.deepEqual(r.events, []);
    assert.deepEqual(Object.keys(r.next!), ["put"], "calls are fine, only puts are low");
    r = decideCapacityLow(r.next, lv, rates, view(h), T0 + 600, WARN);
    assert.equal(r.events.length, 1);
    assert.deepEqual(r.events[0], { kind: "capacity_low", side: "put", room: 1.5, warnAt: 2, rate: rates.put, maxBtc: 0.4, age: 600, repeat: false });
    r = decideCapacityLow(r.next, lv, rates, view(h), T0 + 1200, WARN);
    assert.deepEqual(r.events, [], "no repeat within ALERT_CAPACITY_WARN_REPEAT_MIN");
    r = decideCapacityLow(r.next, lv, rates, view(h), T0 + 600 + WARN.repeatSec, WARN);
    assert.equal(r.events.length, 1);
    assert.equal((r.events[0] as any).repeat, true);
    // Funded: fine, but said over only once that has lasted ALERT_AFTER_MIN.
    const ok = health("6", "500000");
    const okLv = capacityLevels(ok)!;
    const okRates = { put: capacityRate([], "put", T0, 6, WARN.rateSec), call: rates.call };
    const t1 = T0 + 600 + WARN.repeatSec + 60;
    r = decideCapacityLow(r.next, okLv, okRates, view(ok), t1, WARN);
    assert.deepEqual(r.events, []);
    r = decideCapacityLow(r.next, okLv, okRates, view(ok), t1 + 600, WARN);
    assert.deepEqual(r.events, [{ kind: "capacity_low_over", side: "put", room: 6, age: t1 - T0 }]);
    assert.equal(r.next, null);
  });

  test("low by the clock: a room above its level that would run out within ALERT_CAPACITY_WARN_HOURS", () => {
    const now = T0 + 7 * 3600;
    const s = history(now, [10, 10], [580_000, 400_000]);
    const h = health("10", "400000");
    const lv = capacityLevels(h)!;
    const rates = { put: capacityRate(s, "put", now, 10, WARN.rateSec), call: capacityRate(s, "call", now, 400_000, WARN.rateSec) };
    assert.ok(Math.abs(rates.call.hours! - 400_000 / 30_000) < 1e-6, "about 13.3 h");
    assert.equal(decideCapacityLow(null, lv, rates, view(h), now, WARN).next, null, "13 h left: over the 12 h line");
    const lv2 = { ...lv, callUsdc: 300_000 };
    const rates2 = { ...rates, call: capacityRate(s, "call", now, 300_000, WARN.rateSec) };
    let r = decideCapacityLow(null, lv2, rates2, view(h), now, WARN);
    assert.deepEqual(Object.keys(r.next!), ["call"]);
    r = decideCapacityLow(r.next, lv2, rates2, view(h), now + 600, WARN);
    assert.equal(r.events.length, 1);
    assert.match(capacityLowLine(r.events[0] as any), /^Writ Earn capacity warning \(calls\): the USDC room for calls is 300,000\.00 USDC\. Over the last 6 h 00 min it fell 46,666\.67 USDC an hour: about 6 h 25 min left at that rate\. Every Friday cell still takes up to 1\.9600 BTC\. Fund the maker \(depositMakerUsdc\) before it closes\.$/);
    // A level of 0 and hours of 0 turn the warning off.
    assert.equal(decideCapacityLow(null, lv2, rates2, view(h), now, { ...WARN, callUsdc: 0, hours: 0 }).next, null);
  });

  test("a side already closed is left to the capacity_out alert; an unreadable health changes nothing", () => {
    const h = health("0", "500000", { put: "closed", call: "open" });
    const lv = capacityLevels(h)!;
    const rates = { put: capacityRate([], "put", T0, 0, WARN.rateSec), call: capacityRate([], "call", T0, lv.callUsdc, WARN.rateSec) };
    let r = decideCapacityLow(null, lv, rates, view(h), T0, WARN);
    r = decideCapacityLow(r.next, lv, rates, view(h), T0 + 1200, WARN);
    assert.deepEqual(r.events, []);
    assert.equal(r.next!.put!.since, T0, "kept, so it is said if the side opens and is still low");
    const same = decideCapacityLow(r.next, null, null, view({ error: "HTTP 502" }), T0 + 1300, WARN);
    assert.deepEqual(same, { events: [], next: r.next });
  });

  test("lines: under the level with no rate yet, and over", () => {
    const rate = { perHour: null, hours: null, span: 3600 };
    assert.equal(
      capacityLowLine({ kind: "capacity_low", side: "put", room: 1.5, warnAt: 2, rate, maxBtc: 0.4, age: 600, repeat: false }),
      "Writ Earn capacity warning (puts): the BTC room for puts is 1.5000 BTC, under the 2.0000 BTC warning level. How fast it falls is not known yet. Every Friday cell still takes up to 0.4000 BTC. Fund the maker (depositMakerBtc) before it closes.",
    );
    assert.match(eventLine({ kind: "capacity_low", side: "put", room: 1.5, warnAt: 2, rate: { perHour: -0.1, hours: null, span: 7200 }, maxBtc: null, age: 600, repeat: true }), /\(still low\)\. It has not fallen over the last 2 h 00 min\. Fund the maker/);
    assert.equal(eventLine({ kind: "capacity_low_over", side: "call", room: 250000, age: 7200 }), "Writ Earn capacity (calls): the USDC room for calls is no longer low after 2 h 00 min: 250,000.00 USDC left.");
  });

  test("config and state: defaults, limits, and the state file keeps samples and low sides", () => {
    assert.deepEqual(readConfig({}, { needTarget: false }).capacityWarn, DEFAULT_CAPACITY_WARN);
    const c = readConfig({ ALERT_CAPACITY_WARN_BTC: "0.5", ALERT_CAPACITY_WARN_USDC: "0", ALERT_CAPACITY_WARN_HOURS: "24", ALERT_CAPACITY_RATE_HOURS: "3", ALERT_CAPACITY_WARN_REPEAT_MIN: "60" }, { needTarget: false }).capacityWarn;
    assert.deepEqual(c, { putBtc: 0.5, callUsdc: 0, hours: 24, rateSec: 3 * 3600, repeatSec: 3600 });
    assert.throws(() => readConfig({ ALERT_CAPACITY_WARN_BTC: "-1" }, { needTarget: false }), /ALERT_CAPACITY_WARN_BTC must be a number/);
    assert.throws(() => readConfig({ ALERT_CAPACITY_RATE_HOURS: "0" }, { needTarget: false }), /ALERT_CAPACITY_RATE_HOURS must be a number/);
    mkdirSync(DIR, { recursive: true });
    const file = resolve(DIR, "capacity-low-state.json");
    const st: AlertState = { ...emptyState(CORE), capacitySamples: [{ at: T0, putBtc: 3, callUsdc: 9 }], capacityLow: { put: { since: T0, lastSentAt: null, okSince: null } } };
    writeState(file, st);
    const back = readState(file, CORE).state;
    assert.deepEqual(back.capacitySamples, st.capacitySamples);
    assert.deepEqual(back.capacityLow, st.capacityLow);
    writeFileSync(file, JSON.stringify({ ...st, capacitySamples: [{ at: "x" }, { at: T0, putBtc: 1, callUsdc: 2 }] }));
    assert.deepEqual(readState(file, CORE).state.capacitySamples, [{ at: T0, putBtc: 1, callUsdc: 2 }], "a malformed sample is dropped");
    rmSync(file);
  });
});

describe("capacity watch end to end (stand-in chain, health and webhook)", () => {
  let rpc: Awaited<ReturnType<typeof chain>>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  let healthUrl = "";
  let healthCalls = 0;
  let capacity: any = null;
  let state = "";
  const now = () => Math.floor(Date.now() / 1000);
  const env = (over: Record<string, string> = {}) => ({
    ALERT_RPC_URL: rpc.url,
    ALERT_HEALTH_URL: healthUrl,
    ALERT_STATE_FILE: state,
    ALERT_WEBHOOK_KIND: "discord",
    ALERT_WEBHOOK_URL: `${hook.url}/api/webhooks/1/CAP-TOKEN-do-not-print`,
    ALERT_CAPACITY: "on",
    ...over,
  });

  before(async () => {
    rmSync(resolve(DIR, "capacity"), { recursive: true, force: true });
    mkdirSync(resolve(DIR, "capacity"), { recursive: true });
    state = resolve(DIR, "capacity/state.json");
    rpc = await chain();
    hook = await webhook();
    healthUrl = await serve((_req, _body, res) => {
      healthCalls++;
      if (capacity === "fail") {
        res.writeHead(502, { "content-type": "text/html" });
        res.end("<html>bad gateway</html>");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, state: "no_capacity", checks: { settlement: { ok: true, overdue: 0 }, pyth: { ok: true }, ...(capacity ? { capacity } : {}) } }));
    });
    healthUrl += "/api/health";
    // Nothing overdue: only the capacity can speak.
    rpc.positions = [{ expiry: now() + 7 * 86_400, state: OPEN }];
  });

  test("a closed desk is watched on every run, alerted once it has lasted, and said back once", async () => {
    capacity = { ok: false, roomUsdc: "2.81", roomBtc: "0.00000000", put: { state: "closed" }, call: { state: "closed" } };
    healthCalls = 0;
    hook.hits.length = 0;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /capacity: put closed, call closed; room 0\.0000 BTC, 2\.81 USDC/);
    assert.equal(healthCalls, 1, "read on a run that sends nothing");
    assert.equal(hook.hits.length, 0, "not yet ALERT_AFTER_MIN");
    const saved = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(saved.capacity.problem, "closed");

    // Ten minutes later, as far as the state knows.
    saved.capacity.since -= 600;
    saved.capacity.sides = { put: saved.capacity.sides.put - 600, call: saved.capacity.sides.call - 600 };
    writeFileSync(state, JSON.stringify(saved));
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.content, /^Writ Earn capacity: no new puts or calls can open, for 10 min\. The site is otherwise healthy\. Room above the floors: 0\.0000 BTC and 2\.81 USDC/);
    assert.equal(healthCalls, 2, "one health read per run, reused");
    assert.ok(!(r.stdout + r.stderr).includes("CAP-TOKEN"));

    hook.hits.length = 0;
    r = await cli([], env());
    assert.equal(hook.hits.length, 0, "no repeat within ALERT_REPEAT_MIN");

    capacity = { ok: true, roomUsdc: "2002.81", roomBtc: "1.00000000", put: { state: "open" }, call: { state: "open" } };
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 0, "open again, not yet for ALERT_AFTER_MIN");
    const fine = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(typeof fine.capacity.okSince, "number");
    // Ten minutes of open, as far as the state knows.
    fine.capacity.okSince -= 600;
    writeFileSync(state, JSON.stringify(fine));
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.content, /^Writ Earn capacity: new positions can open again after \d+ min \(puts and calls open\)\./);
    assert.equal(JSON.parse(readFileSync(state, "utf8")).capacity, null);
  });

  test("a health page that cannot be read: unknown after ALERT_AFTER_MIN, never open", async () => {
    capacity = "fail";
    hook.hits.length = 0;
    rmSync(state, { force: true });
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /capacity: unknown \(health unavailable \(HTTP 502\)\)/);
    assert.equal(hook.hits.length, 0);
    const st = JSON.parse(readFileSync(state, "utf8"));
    st.capacity.since -= 600;
    st.capacity.unknownSince -= 600;
    writeFileSync(state, JSON.stringify(st));
    r = await cli([], env());
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.content, /^Writ Earn capacity: whether new positions can open could not be read for 10 min: health unavailable \(HTTP 502\)\. Treat it as unknown, not as open\.$/);
    rmSync(state, { force: true });
  });

  test("early warning: puts low and falling, sent with the hours left; calls fine and quiet", async () => {
    rmSync(state, { force: true });
    hook.hits.length = 0;
    capacity = { ok: true, roomUsdc: "501200.00", roomBtc: "1.50000000", callRoomUsdc: "500000.00", put: { state: "open", maxBtcEveryCell: "0.3000" }, call: { state: "open", maxBtcEveryCell: "2.0000" } };
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /capacity warning: puts 1\.5000 BTC \(rate not known yet\), calls 500,000\.00 USDC \(rate not known yet\); low: put/);
    assert.equal(hook.hits.length, 0, "not yet ALERT_AFTER_MIN");
    // Six hours of history in which puts fell from 4.5 BTC, and ten minutes of low.
    const st = JSON.parse(readFileSync(state, "utf8"));
    const t = st.capacitySamples[0].at;
    st.capacitySamples = [{ at: t - 6 * 3600 + 60, putBtc: 4.5, callUsdc: 500000 }, ...st.capacitySamples.map((x: any) => ({ ...x, at: x.at - 1 }))];
    st.capacityLow.put.since -= 600;
    writeFileSync(state, JSON.stringify(st));
    r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.equal(hook.hits.length, 1);
    assert.match(hook.hits[0].body.content, /^Writ Earn capacity warning \(puts\): the BTC room for puts is 1\.5000 BTC, under the 2\.0000 BTC warning level\. Over the last (5 h 59|6 h 00) min it fell 0\.50\d\d BTC an hour: about (2 h 59 min|3 h 00 min) left at that rate\. Every Friday cell still takes up to 0\.3000 BTC\. Fund the maker \(depositMakerBtc\) before it closes\.$/);
    assert.ok(!(r.stdout + r.stderr).includes("CAP-TOKEN"));
    hook.hits.length = 0;
    r = await cli([], env());
    assert.equal(hook.hits.length, 0, "no repeat within ALERT_CAPACITY_WARN_REPEAT_MIN");
    rmSync(state, { force: true });
  });

  test("a desk without the capacity field: no message, and off by default reads no health", async () => {
    capacity = null;
    hook.hits.length = 0;
    let r = await cli([], env());
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /capacity: the desk does not report it/);
    assert.equal(hook.hits.length, 0);
    healthCalls = 0;
    r = await cli([], env({ ALERT_CAPACITY: "" }));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(healthCalls, 0);
  });
});
