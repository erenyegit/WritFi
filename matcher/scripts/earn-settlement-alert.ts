/**
 * Earn late-settlement alert. Read-only on chain: it never signs or sends a
 * transaction, and needs no key.
 *
 *   node matcher/scripts/earn-settlement-alert.ts [--once] [--dry-run] [--send-test] [--report <expiry>] [--telegram-chats]
 *
 * Each run is one check (--once is the default), for a scheduled task every
 * minute. It counts the Earn positions (WritOptions v2, the desk's core) that
 * are still Open at least ALERT_AFTER_MIN minutes after their expiry, grouped
 * by expiry, and tells the team through a webhook:
 *   - when settlement stands still: no position of the expiry has settled for
 *     ALERT_STALL_MIN minutes, counted from the expiry when none has settled
 *     at all; again about every ALERT_REPEAT_MIN, and once when it goes on;
 *   - while it is under way, as news and not as an alarm: how many are left, the
 *     pace and about when it will be done, from ALERT_AFTER_MIN after the expiry
 *     and then every ALERT_REPEAT_MIN; at once when that is later than
 *     ALERT_SLOW_MIN after the expiry;
 *   - once more ("resolved") when none of its positions is left Open;
 *   - for a weekly Friday 08:00 UTC fixing (ALERT_REPORT), once every one of
 *     its positions is settled, whether or not it was late: how many, who
 *     settled them (the keeper, their writer, another wallet) and one example
 *     transaction. This report replaces "resolved" for such a fixing;
 *   - when the chain cannot be read for ALERT_AFTER_MIN minutes in a row (then
 *     nothing is being watched), and once when it can be read again;
 *   - with ALERT_CAPACITY=on, when /api/health has said for ALERT_AFTER_MIN
 *     minutes that new puts or calls cannot open (the desk's room above its
 *     floors is used up), or that the capacity cannot be read; again about
 *     every ALERT_REPEAT_MIN, at once when the sides change, and once when new
 *     positions have been able to open for ALERT_AFTER_MIN again;
 *   - with ALERT_CAPACITY=on, early, before a side closes: puts and calls are
 *     watched apart, puts on the maker's BTC room and calls on its USDC room
 *     for calls. A side is low when its room is under ALERT_CAPACITY_WARN_BTC
 *     or ALERT_CAPACITY_WARN_USDC, or when at the rate it fell over the last
 *     ALERT_CAPACITY_RATE_HOURS it would be used up within
 *     ALERT_CAPACITY_WARN_HOURS. Said once it has lasted ALERT_AFTER_MIN, again
 *     every ALERT_CAPACITY_WARN_REPEAT_MIN, and once when it is over; a side
 *     that is already closed is left to the alert above.
 *
 * The count comes from the chain alone. https://writ.fi/api/health only adds
 * the keeper's ETH and the Pyth status to a message, when it answers; it is
 * not called on runs that send nothing, unless ALERT_CAPACITY=on, which reads
 * it on every run (one request a minute; each one reads the chain a few times).
 *
 * State (ALERT_STATE_FILE) remembers what was sent, so a minute schedule does
 * not repeat itself. A failed send exits 1 and leaves the state as it was, so
 * the next run sends it again. --dry-run reads the state but never writes it,
 * and prints the message instead of sending it. --send-test sends one example
 * message, to check the webhook, and touches no state. --report <expiry> (ISO
 * time or unix seconds) builds the settlement report of that expiry from the
 * chain and sends it (or prints it with --dry-run). It only reads the state (what
 * it already knows saves reading every position again), changes nothing in it,
 * takes no lock, and may take several minutes for a large fixing.
 * --telegram-chats lists the chats the bot has seen (getUpdates), to find
 * ALERT_TELEGRAM_CHAT_ID: it takes the token from ALERT_TELEGRAM_BOT_TOKEN or
 * asks for it without echoing it, and sends nothing.
 *
 * Env (see docs/orderbook/DEPLOY.md, "Earn late-settlement alert"):
 *   ALERT_WEBHOOK_KIND        discord | slack | telegram (not needed for --dry-run)
 *   ALERT_WEBHOOK_URL         discord and slack: the incoming webhook URL (a secret)
 *   ALERT_TELEGRAM_BOT_TOKEN  telegram: the bot token (a secret)
 *   ALERT_TELEGRAM_CHAT_ID    telegram: the chat to post to
 *   ALERT_AFTER_MIN           default 10
 *   ALERT_REPEAT_MIN          default 15
 *   ALERT_STALL_MIN           default 6: settlement stands still after this long without one (0: only the count, as before)
 *   ALERT_SLOW_MIN            default 120: a settlement that would end later than this after its expiry is slow
 *   ALERT_STATE_FILE          default /data/earn-alert-state.json
 *   ALERT_RPC_URL             default RPC_URL, else the public GIWA Sepolia RPC
 *   ALERT_HEALTH_URL          default https://writ.fi/api/health; "off" to skip it
 *   ALERT_CAPACITY            on | off (default off): watch checks.capacity on ALERT_HEALTH_URL
 *   ALERT_CAPACITY_WARN_BTC   default 2: warn when the BTC room for puts is below this (0: off)
 *   ALERT_CAPACITY_WARN_USDC  default 100000: warn when the USDC room for calls is below this (0: off)
 *   ALERT_CAPACITY_WARN_HOURS default 12: warn when a side would run out within this at its recent rate (0: off)
 *   ALERT_CAPACITY_RATE_HOURS default 6: the window the rate is measured over
 *   ALERT_CAPACITY_WARN_REPEAT_MIN default 180
 *   ALERT_REPORT              weekly (default: Friday 08:00 UTC fixings) | all | off
 *   ALERT_KEEPER_ADDRESSES    the keeper's sender(s), comma separated (default the desk keeper)
 *   ALERT_EXPLORER_URL        default https://sepolia-explorer.giwa.io
 *   EARN_CORE_ADDRESS         default the deployment's core (web/lib/deployments.ts)
 *
 * No webhook URL, token or chat id is ever printed: every line of output goes
 * through the same redaction, and a URL is printed as its origin only.
 */
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, decodeEventLog, decodeFunctionResult, encodeFunctionData, http, isAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";

import { isRetryableRead } from "../src/chain.ts";

// ------------------------------------------------------------------ constants

/** WritOptions v2 on GIWA Sepolia (web/lib/deployments.ts, giwaSepoliaDeployment.core). */
export const EARN_CORE: Address = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
export const PUBLIC_RPC = "https://sepolia-rpc.giwa.io";
export const HEALTH_URL = "https://writ.fi/api/health";
export const TELEGRAM_API = "https://api.telegram.org";
export const DEFAULT_STATE_FILE = "/data/earn-alert-state.json";
export const EXPLORER = "https://sepolia-explorer.giwa.io";
/** The desk keeper's sender (web/scripts/expiry-report.mjs): the quote signer's key, the keeper's fallback. */
export const DESK_KEEPER: Address = "0xFCCFf4324BE8cB6c42eC1a382942E715EdbeA788";

/** The reads this needs, as in web/lib/abi.generated.ts (a test keeps them equal). */
export const earnAbi = parseAbi([
  "struct Position { address writer; address maker; bool isPut; uint64 strike; uint64 qty; uint64 expiry; uint128 collateral; uint128 premium; uint64 settlementPrice; bool assigned; uint8 state; }",
  "function nextPositionId() view returns (uint256)",
  "function getPositions(uint256 fromId, uint256 count) view returns (Position[] page)",
  "function getPosition(uint256 id) view returns (Position)",
]);

/** Multicall3 at its usual address, deployed on GIWA Sepolia (web/lib/chain.ts). */
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const multicallAbi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);

/** Emitted once per position when it settles (web/lib/abi.generated.ts, coreAbi). */
export const settledEvent = parseAbi([
  "event OptionSettled(uint256 indexed id, address indexed writer, uint64 settlementPrice, bool assigned, uint128 intrinsicUsdc, bool viaFallback)",
]);

/** PositionState.Open in WritOptions. Settled (2) is final: a settled position never reopens. */
export const OPEN = 1;
/** Positions per getPositions call, as the keeper pages (web/lib/desk/keeper.ts). */
export const PAGE = 200n;
/**
 * Known Open positions read again per Multicall3 call, once their expiry has
 * passed. A call takes about as long for 400 as for 50 (0.3-2.6 s from a
 * server in December 2026), so a Friday fixing of 3,000 is about 6 calls.
 */
export const RECHECK_BATCH = 500;
/** A schedule fires about every minute; a repeat or a failure notice due within this many seconds counts as due. */
const SLACK_SEC = 30;
/** At most this many fixings get a line of their own in one message. */
const MAX_LINES = 8;
/** The public RPC answers at most 10,000 blocks per eth_getLogs. */
const LOG_CHUNK = 10_000n;
/**
 * A report's first eth_getLogs range. A Friday fixing settles thousands of
 * positions within minutes, and an answer can be refused for its size (viem
 * stops at 10 MiB, about 13,000 logs; an RPC may stop earlier): the range is
 * halved when that happens, and doubled while the answers are small.
 */
const LOG_START = 500n;
/** Under this many logs in an answer, the next range may be twice as wide. */
const LOG_FEW = 1_000;
/** Settlement transactions a report reads before it records how far it is: few enough for the shortest run left over by a slow check. */
const REPORT_TXS = 64;
/** Reads in flight at once: settlement transactions, and Multicall3 calls. */
const TX_PARALLEL = 8;
export const RECHECK_PARALLEL = 4;
/**
 * More due positions than this are followed by their OptionSettled logs. Reading
 * 81,000 of them again took 57 s from a server in December 2026, longer than a
 * run has; the logs of a minute are one or two calls. RECHECK_PARALLEL batches
 * spread over the due ones are still read on every check: they say whether the
 * logs can be trusted.
 */
export const LOG_DUE = RECHECK_BATCH * RECHECK_PARALLEL;
/** Logs of a longer time than this are not read for it: the positions are. */
const LOG_BACK = 20_000n;
/** A newest block older than this is not the chain's present: the node has stopped following it. */
export const STALE_BLOCK_SEC = 5 * 60;
/**
 * Chain reads of one run (the check and any reports) stop starting after this
 * long; one already started may take its 10 s timeout. With a send's three
 * tries the run stays under 2 minutes, well inside the 3-minute stale lock.
 */
export const RUN_READ_MS = 55_000;
/** A report whose reads fail waits for this many runs, then goes out saying so. */
export const REPORT_TRIES = 5;
/** --report is run by hand and holds no lock: each of its two parts may read this long. */
export const REPORT_READ_MS = 10 * 60_000;

/** A run's chain reads ran out of time (RUN_READ_MS). */
export class OutOfTime extends Error {
  constructor() {
    super("out of time for this run");
  }
}

/** The RPC node answers from an older chain than one already seen: nothing it says is about now. */
export class NodeBehind extends Error {
  constructor(detail: string) {
    super(`the RPC node is behind: ${detail}`);
  }
}

/** A weekly Friday 08:00 UTC fixing, as the desk lists them (web/lib/expiry.ts isGridExpiry). */
export const isWeeklyFixing = (expiry: number) => (expiry - 86_400 - 8 * 3600) % (7 * 86_400) === 0;

// ---------------------------------------------------------------------- types

export interface PositionRow {
  id: bigint;
  expiry: number;
  state: number;
}

export interface Group {
  expiry: number;
  count: number;
}

/** Every Open position of one expiry, due or not, and the lowest id among them. */
export interface OpenGroup extends Group {
  minId: bigint;
}

/** A fixing to report once all of it is settled; see decide. */
export interface WatchState {
  /** The lowest id seen Open for it. Positions settle only after their expiry, so every one of them is at or above it. */
  minId: string;
  open: number;
  /**
   * The ids seen Open for it, kept once its expiry has passed (openIds drops
   * each one as it settles). They tell the report which logs to look for; one
   * missing here (an older state, a late start) is found by its log.
   */
  ids?: number[];
  /** When a check first found all of it settled (unix seconds), while its report is still being read. */
  doneAt?: number;
  /** What the report has read so far; the next run goes on from there. */
  progress?: ReportProgress;
  /** Runs in a row whose report got no further. */
  reportTries?: number;
}

/** A settlement report part way: everything in blocks below `from` is counted. */
export interface ReportProgress {
  from: string;
  /** The last block to read, fixed when the report starts. */
  to: string;
  keeper: number;
  writer: number;
  other: number;
  fallback: number;
  /** The block of the last settlement counted. */
  last: string | null;
  /** The keeper's transaction that settled the most so far, else any that did. */
  example: { tx: string; n: number; keeper: boolean } | null;
  /** Ids known to belong to the fixing whose log has not been read yet. */
  missing: number[];
}

export type ReportScope = "weekly" | "all" | "off";

/** One expiry's settlement as the checks saw it, while any of it is Open. */
export interface DrainState {
  /** Its count on the checks of the last PACE_SEC, oldest first. */
  samples: { at: number; count: number }[];
  /** When a check last found fewer Open than the one before; null when none has. */
  fellAt: number | null;
  /** What the last message said of it; null before the first. */
  said: "stalled" | "running" | null;
  /** Said to be slow (ALERT_SLOW_MIN). */
  slow?: boolean;
  sentAt?: number;
}

/** Who settled the positions of one expiry, read from the chain when its report is due. */
export interface SettlementReport {
  total: number;
  open: number;
  keeper: number;
  writer: number;
  other: number;
  fallback: number;
  /** Settled, but its OptionSettled log was not found. */
  unknown: number;
  exampleTx: string | null;
  /** When the last of them settled (unix seconds), if its log was found. */
  lastAt: number | null;
}

export interface ExpiryState {
  /** When the first alert for this expiry was sent (unix seconds). */
  firstAt: number;
  firstCount: number;
  lastCount: number;
  lastSentAt: number;
  /** The count the last message gave (older state files: lastCount). */
  sentCount?: number;
}

export interface FailureState {
  since: number;
  checks: number;
  lastError: string;
  lastSentAt: number | null;
}

/** One side of /api/health's checks.capacity (web/lib/desk/capacity.ts). */
export type CapacitySide = "open" | "partial" | "closed" | "unknown";

/** What /api/health said about the desk's capacity on this run. */
export type CapacityView =
  | { known: true; put: CapacitySide; call: CapacitySide; roomUsdc: string; roomBtc: string; siteOk: boolean | null }
  | { known: false; reason: string }
  /** A desk too old to report capacity: nothing to watch, and nothing to say. */
  | { unsupported: true };

/** A capacity problem seen and not yet over. */
export interface CapacityState {
  problem: "closed" | "unknown";
  /** The sides that cannot open ("put", "call"), when problem is "closed". */
  closed: string[];
  /** When the problem was first seen (unix seconds), whatever its sides since. */
  since: number;
  lastSentAt: number | null;
  /** What the last message said ("closed:put,call" or "unknown"); null before one is sent. */
  sentKey: string | null;
  /** Since when every side has been fine again; the problem ends once that has lasted ALERT_AFTER_MIN. */
  okSince?: number | null;
  /** Since when the capacity could not be read; a closed desk is said to be unknown once that has lasted ALERT_AFTER_MIN. */
  unknownSince?: number | null;
  /**
   * Since when each side has been closed. `since` only times the first message;
   * a message states the age of what it names. Absent in older state files,
   * which only know `since`.
   */
  sides?: Partial<Record<"put" | "call", number>>;
  /**
   * A shorter reading said otherwise since then: "other" when it contradicted
   * the problem (open, or readable), "unread" when it could not be had.
   */
  gap?: CapacityGap;
}

export type CapacityGap = "other" | "unread";

/** The room each side draws on, from /api/health's checks.capacity. */
export interface CapacityLevels {
  /** BTC room above the floor, held quotes counted: what puts draw on. */
  putBtc: number;
  /** USDC room above the floor and the put reserve (callRoomUsdc): what calls draw on. */
  callUsdc: number;
  /** The largest size every listed Friday cell still takes, per side, when the desk says it. */
  putMaxBtc: number | null;
  callMaxBtc: number | null;
}

/** One reading of the rooms, kept to measure how fast they fall. */
export interface CapacitySample {
  at: number;
  putBtc: number;
  callUsdc: number;
}

/** How fast a side's room fell over the window, and how long it lasts at that rate. */
export interface CapacityRate {
  /** Units per hour it fell (negative: it grew); null until the window is half covered. */
  perHour: number | null;
  /** Hours left at that rate; null when it is not falling or the rate is not known. */
  hours: number | null;
  /** Seconds the rate was measured over. */
  span: number;
  /** What came in meanwhile (deposits, settlements) and is not netted against the fall. */
  added?: number;
}

/** A side under its warning level, seen and not yet over. */
export interface CapacityLowSide {
  since: number;
  lastSentAt: number | null;
  okSince?: number | null;
}

export type CapacityLowState = Partial<Record<"put" | "call", CapacityLowSide>>;

export interface AlertState {
  version: 1;
  /** Lowercased core address the state belongs to. */
  core: string;
  /**
   * The lowest position id that was still Open at the last check (or
   * nextPositionId when none was). Every id below it is Settled, which is
   * final. Kept for older versions of this script; this one reads from
   * scannedTo and openIds.
   */
  scanFrom: string | null;
  /**
   * Every id below this has been read at least once. Ids read in earlier runs
   * need not be read again: a position leaves Open only by settling, which
   * WritOptions allows once its expiry has passed, and Settled is final.
   */
  scannedTo?: string | null;
  /**
   * The ids below scannedTo last read Open, by expiry. Every other id below
   * scannedTo is Settled. A check reads again only the ones whose expiry has
   * passed, and the ids from scannedTo on; a check that runs out of time keeps
   * what it read, and the next one goes on from there.
   */
  openIds?: Record<string, number[]>;
  /**
   * A pass that ran out of time while reading positions again: those below
   * `to` whose expiry is at or before `asOf` were read after their expiry in
   * this pass, and are not read again until the pass is complete.
   */
  recheck?: { to: string; asOf: number } | null;
  /** Expiries alerted and not yet resolved, by unix seconds. */
  expiries: Record<string, ExpiryState>;
  /** Fixings in ALERT_REPORT's scope that still had Open positions at the last check. */
  watch: Record<string, WatchState>;
  failure: FailureState | null;
  /** ALERT_STALL_MIN: how each expiry's settlement goes on. */
  drain?: Record<string, DrainState>;
  /** The last block whose OptionSettled logs are in openIds, while a large fixing settles (LOG_DUE). */
  logsTo?: string | null;
  /** ALERT_CAPACITY: the capacity problem being watched, if any. */
  capacity?: CapacityState | null;
  /** ALERT_CAPACITY: the rooms every few minutes over the rate window, oldest first. */
  capacitySamples?: CapacitySample[];
  /** ALERT_CAPACITY: the sides under their warning level. */
  capacityLow?: CapacityLowState | null;
}

/** What a check knows of the positions so far: see AlertState.scannedTo and openIds. */
export interface ScanProgress {
  scannedTo: bigint;
  /** Open ids and their expiry (unix seconds). */
  open: Map<bigint, number>;
  /** See AlertState.recheck; null once a pass is complete. */
  recheck: { to: bigint; asOf: number } | null;
  /** See AlertState.logsTo. */
  logsTo?: bigint | null;
}

export type Observation =
  | {
      ok: true;
      core: string;
      groups: Group[];
      open?: OpenGroup[];
      scanFrom: bigint;
      block: bigint;
      next: bigint;
      /** The first id read new on this check; `next` when there was none. */
      from: bigint;
      /** Ids read new on this check. */
      scanned: number;
      /** Known Open positions whose expiry had passed, read again at this block. */
      rechecked?: number;
      /** Those were a sample: the rest was told by the settlement logs (LOG_DUE). */
      byLogs?: boolean;
      progress?: ScanProgress;
    }
  /**
   * Nothing to go by: the check failed, or ran out of time before it had read
   * every id. Whatever it did read is in progress, kept for the next check.
   */
  | { ok: false; core: string; error: string; progress?: ScanProgress };

export type AlertEvent =
  | { kind: "first"; expiry: number; count: number; age: number }
  | { kind: "changed"; expiry: number; count: number; was: number; age: number }
  | { kind: "repeat"; expiry: number; count: number; age: number }
  /** Nothing of it has settled for `idle` seconds; `started`: some of it did before. */
  | { kind: "stalled"; expiry: number; count: number; idle: number; started: boolean; age: number; repeat: boolean }
  /** It is settling: `perMin` and `left` (seconds) once the pace is known. */
  | { kind: "running"; expiry: number; count: number; perMin: number | null; left: number | null; slow: boolean; resumed: boolean; age: number }
  | { kind: "resolved"; expiry: number; firstCount: number; age: number }
  | {
      kind: "report";
      expiry: number;
      /** Seconds from the expiry to the check that found all of it settled. */
      age: number;
      /** The count of the first late alert, when there was one. */
      firstCount: number | null;
      /** Filled in by main before the message is written. */
      report?: SettlementReport | { error: string };
    }
  | { kind: "check_failing"; since: number; checks: number; error: string; age: number }
  | { kind: "check_restored"; since: number; checks: number; age: number }
  | { kind: "capacity_out"; closed: string[]; partial: string[]; unknown?: string[]; age: number; gap?: CapacityGap; repeat: boolean; roomUsdc: string; roomBtc: string; siteOk: boolean | null }
  | { kind: "capacity_unknown"; age: number; gap?: CapacityGap; repeat: boolean; reason: string }
  | { kind: "capacity_back"; was: "closed" | "unknown"; age: number; put: CapacitySide; call: CapacitySide; roomUsdc: string; roomBtc: string }
  | { kind: "capacity_low"; side: "put" | "call"; room: number; warnAt: number; rate: CapacityRate; maxBtc: number | null; age: number; repeat: boolean }
  | { kind: "capacity_low_over"; side: "put" | "call"; room: number; age: number };

export type Target =
  | { kind: "discord"; url: string }
  | { kind: "slack"; url: string }
  | { kind: "telegram"; token: string; chatId: string; api: string };

export interface Config {
  target: Target | null;
  afterSec: number;
  repeatSec: number;
  /** Seconds without a settlement after which it stands still; 0 or unset: the count alone is reported. */
  stallSec?: number;
  /** Seconds after its expiry past which a settlement is slow. */
  slowSec?: number;
  stateFile: string;
  rpcUrl: string;
  healthUrl: string | null;
  /** ALERT_CAPACITY=on: watch the desk's capacity on healthUrl. */
  capacity?: boolean;
  /** The early warning's levels (0 turns one off), its rate window and its repeat. */
  capacityWarn?: CapacityWarn;
  core: Address;
  /** Values never to print. */
  secrets: string[];
  /** Pinged after each check that read the chain; null when unset. */
  heartbeatUrl?: string | null;
  report: ReportScope;
  keepers: Address[];
  explorer: string;
}

export class ConfigError extends Error {}

// ----------------------------------------------------------------- pure logic

export const emptyState = (core: string): AlertState => ({ version: 1, core: core.toLowerCase(), scanFrom: null, expiries: {}, watch: {}, failure: null });

/** Open positions whose expiry is at least afterSec in the past, counted by expiry (oldest first). */
export function overdueGroups(rows: PositionRow[], now: number, afterSec: number): Group[] {
  const byExpiry = new Map<number, number>();
  for (const r of rows) {
    if (r.state === OPEN && r.expiry + afterSec <= now) byExpiry.set(r.expiry, (byExpiry.get(r.expiry) ?? 0) + 1);
  }
  return [...byExpiry.entries()].sort(([a], [b]) => a - b).map(([expiry, count]) => ({ expiry, count }));
}

/** Every Open position by expiry, due or not, with the lowest id of each (oldest expiry first). */
export function openGroups(rows: PositionRow[]): OpenGroup[] {
  const by = new Map<number, OpenGroup>();
  for (const r of rows) {
    if (r.state !== OPEN) continue;
    const g = by.get(r.expiry);
    if (!g) by.set(r.expiry, { expiry: r.expiry, count: 1, minId: r.id });
    else {
      g.count++;
      if (r.id < g.minId) g.minId = r.id;
    }
  }
  return [...by.values()].sort((a, b) => a.expiry - b.expiry);
}

/** Where the next check starts: the lowest Open id read, else `next` (nothing below it can be Open). */
export function nextScanFrom(rows: PositionRow[], next: bigint): bigint {
  let low = next;
  for (const r of rows) if (r.state === OPEN && r.id < low) low = r.id;
  return low;
}

/** The state's record of what has been read, from the check's own progress. */
export function progressState(p: ScanProgress): Pick<AlertState, "scanFrom" | "scannedTo" | "openIds" | "recheck" | "logsTo"> {
  const byExpiry = new Map<number, number[]>();
  let low = p.scannedTo;
  for (const [id, expiry] of [...p.open].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (id < low) low = id;
    const ids = byExpiry.get(expiry);
    if (ids) ids.push(Number(id));
    else byExpiry.set(expiry, [Number(id)]);
  }
  const openIds: Record<string, number[]> = {};
  for (const [expiry, ids] of [...byExpiry].sort(([a], [b]) => a - b)) openIds[String(expiry)] = ids;
  return { scanFrom: String(low), scannedTo: String(p.scannedTo), openIds, recheck: p.recheck ? { to: String(p.recheck.to), asOf: p.recheck.asOf } : null, ...(p.logsTo !== undefined ? { logsTo: p.logsTo === null ? null : String(p.logsTo) } : {}) };
}

/**
 * What the saved state says has been read: the ids from scannedTo on are
 * still to read, and openIds are the ones below it last read Open. A state
 * from before scannedTo (or one that does not fit) starts from its scanFrom
 * watermark, below which every id is Settled, with nothing known Open: the
 * check reads from there, over as many runs as it takes. A chain with fewer
 * positions than were already read is a node behind the one asked before, not
 * a reason to forget them: that throws, and the check fails with its state kept.
 */
export function knownProgress(state: AlertState, core: string, next: bigint): ScanProgress {
  const fallback = (): ScanProgress => ({ scannedTo: scanStart(state, core, next), open: new Map(), recheck: null });
  if (state.core !== core.toLowerCase() || state.scannedTo == null || typeof state.openIds !== "object" || state.openIds == null) return fallback();
  let scannedTo: bigint;
  try {
    scannedTo = BigInt(state.scannedTo);
  } catch {
    return fallback();
  }
  if (scannedTo < 1n) return fallback();
  if (scannedTo > next) throw new NodeBehind(`it has ${next - 1n} positions, and ${scannedTo - 1n} were read before`);
  const open = new Map<bigint, number>();
  for (const [key, ids] of Object.entries(state.openIds)) {
    const expiry = Number(key);
    if (!Number.isSafeInteger(expiry) || !Array.isArray(ids)) return fallback();
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id < 1 || BigInt(id) >= scannedTo) return fallback();
      open.set(BigInt(id), expiry);
    }
  }
  let recheck: ScanProgress["recheck"] = null;
  if (state.recheck != null) {
    try {
      const to = BigInt(state.recheck.to);
      if (Number.isSafeInteger(state.recheck.asOf) && to >= 1n && to <= scannedTo) recheck = { to, asOf: state.recheck.asOf };
    } catch {
      // Not trusted: every position past expiry is read again.
    }
  }
  const logsTo = typeof state.logsTo === "string" && /^\d+$/.test(state.logsTo) ? BigInt(state.logsTo) : null;
  return { scannedTo, open, recheck, ...(logsTo != null ? { logsTo } : {}) };
}

/** The id a check starts reading at, from the saved state; 1 when the state is for another core or does not fit. */
export function scanStart(state: AlertState, core: string, next: bigint): bigint {
  if (state.core !== core.toLowerCase() || state.scanFrom == null) return 1n;
  let from: bigint;
  try {
    from = BigInt(state.scanFrom);
  } catch {
    return 1n;
  }
  return from >= 1n && from <= next ? from : 1n;
}

/**
 * The ids known to belong to a fixing past its expiry: those kept so far (or,
 * the first time, those last read Open), and any read Open on this check.
 */
export function fixingIds(base: AlertState, key: string, progress?: ScanProgress): number[] {
  const known = base.watch?.[key]?.ids ?? base.openIds?.[key];
  const ids = new Set<number>(Array.isArray(known) ? known.filter((id) => Number.isSafeInteger(id) && id > 0) : []);
  const expiry = Number(key);
  for (const [id, e] of progress?.open ?? []) if (e === expiry) ids.add(Number(id));
  return [...ids].sort((a, b) => a - b);
}

/** The pace of a settlement is taken over this long. */
export const PACE_SEC = 10 * 60;
/** Under this much time between the first and the last count, no pace is given. */
const PACE_MIN_SEC = 100;
/** Under way: one settled on this check or the one before. */
const MOVING_SEC = 100;
/** Slow is only said on a pace taken over this long. */
const SLOW_MIN_SEC = 5 * 60 - SLACK_SEC;

/**
 * How one expiry's settlement goes on. The keeper pays a large fixing in many
 * transactions, so positions still Open minutes after the expiry are no
 * trouble in themselves: that none of them settles is. So a count that falls
 * is told as news, and one that stands still for stallSec as an alarm.
 */
export function decideDrain(
  prev: DrainState | undefined,
  g: Group,
  now: number,
  cfg: { afterSec: number; repeatSec: number; stallSec: number; slowSec: number },
): { event: AlertEvent | null; next: DrainState } {
  const last = prev?.samples.at(-1);
  const fell = last != null && g.count < last.count;
  const fellAt = fell ? now : (prev?.fellAt ?? null);
  // After a stop the pace is taken anew: what settled before it, and the stop itself, say nothing about now.
  const kept = fell && prev?.said === "stalled" ? [last] : (prev?.samples ?? []);
  const samples = [...kept, { at: now, count: g.count }].filter((s) => now - s.at <= PACE_SEC && s.at >= g.expiry);
  const next: DrainState = { ...prev, samples, fellAt, said: prev?.said ?? null };
  const age = now - g.expiry;
  const idle = now - (fellAt ?? g.expiry);
  const repeatDue = next.sentAt == null || now - next.sentAt >= cfg.repeatSec - SLACK_SEC;
  const say = (said: "stalled" | "running", event: AlertEvent) => ({ event, next: { ...next, said, sentAt: now } });

  if (idle >= cfg.stallSec - SLACK_SEC) {
    const again = next.said === "stalled";
    if (again && !repeatDue) return { event: null, next };
    return say("stalled", { kind: "stalled", expiry: g.expiry, count: g.count, idle, started: fellAt != null, age, repeat: again });
  }
  // Not still for long enough to say, none has settled yet, or none for a moment too long to call it under way: wait.
  if (fellAt == null || (next.said === "stalled" && !fell) || idle > MOVING_SEC) return { event: null, next };

  // The minutes before the first payment, or of a stop, are not the pace: it starts at the last count before it fell.
  let start = 0;
  while (start + 1 < samples.length && samples[start + 1].count === samples[start].count) start++;
  const first = samples[start];
  const span = now - first.at;
  const gone = first.count - g.count;
  const perSec = span >= PACE_MIN_SEC && gone > 0 ? gone / span : null;
  const left = perSec == null ? null : Math.round(g.count / perSec);
  // Slow is said once a settlement; one that catches up and falls behind again is told by the repeats.
  const slow = left != null && span >= SLOW_MIN_SEC && age + left > cfg.slowSec;
  const resumed = next.said === "stalled";
  if (resumed || (slow && !next.slow) || (age >= cfg.afterSec && repeatDue)) {
    const r = say("running", { kind: "running", expiry: g.expiry, count: g.count, perMin: perSec == null ? null : perSec * 60, left, slow, resumed, age });
    if (slow) r.next.slow = true;
    return r;
  }
  return { event: null, next };
}

/**
 * What to send for one observation, and the state to keep once it is sent.
 * `next` is only written after a successful send (or when nothing is sent).
 */
export function decide(
  prev: AlertState,
  obs: Observation,
  now: number,
  cfg: { afterSec: number; repeatSec: number; report?: ReportScope; stallSec?: number; slowSec?: number },
): { events: AlertEvent[]; next: AlertState } {
  // A state kept for another contract says nothing about this one.
  const base = prev.core === obs.core.toLowerCase() ? prev : emptyState(obs.core);
  const scope = cfg.report ?? "off";
  const inScope = (expiry: number) => scope === "all" || (scope === "weekly" && isWeeklyFixing(expiry));
  const events: AlertEvent[] = [];

  if (!obs.ok) {
    // Nothing is known about the positions: keep their state, count the failure.
    const f: FailureState = base.failure
      ? { ...base.failure, checks: base.failure.checks + 1, lastError: obs.error }
      : { since: now, checks: 1, lastError: obs.error, lastSentAt: null };
    const long = now - f.since >= cfg.afterSec - SLACK_SEC;
    const due = f.lastSentAt == null || now - f.lastSentAt >= cfg.repeatSec - SLACK_SEC;
    if (long && due) {
      events.push({ kind: "check_failing", since: f.since, checks: f.checks, error: obs.error, age: now - f.since });
      f.lastSentAt = now;
    }
    // An incomplete check may have found some of a fixing settled already, which
    // drops their ids from openIds: they are kept for its report first.
    const watch: Record<string, WatchState> = {};
    for (const [key, w] of Object.entries(base.watch ?? {})) {
      const ids = now >= Number(key) && !w.progress ? fixingIds(base, key, obs.progress) : [];
      watch[key] = ids.length ? { ...w, ids } : w;
    }
    // What an incomplete check did read is kept: the next one goes on from there.
    return { events, next: { ...base, ...(obs.progress ? progressState(obs.progress) : {}), watch, failure: f } };
  }

  const expiries: Record<string, ExpiryState> = {};
  const drain: Record<string, DrainState> = {};
  const stallSec = cfg.stallSec ?? 0;
  if (stallSec > 0) {
    // Every expiry that has passed, from its first minute on: the count has to be followed to see it stand still.
    for (const g of obs.open ?? obs.groups) {
      if (g.expiry > now) continue;
      const key = String(g.expiry);
      const p = base.expiries[key];
      const d = decideDrain(base.drain?.[key], g, now, { afterSec: cfg.afterSec, repeatSec: cfg.repeatSec, stallSec, slowSec: cfg.slowSec ?? 120 * 60 });
      drain[key] = d.next;
      if (d.event) events.push(d.event);
      if (p) expiries[key] = { ...p, lastCount: g.count, ...(d.event ? { lastSentAt: now, sentCount: g.count } : {}) };
      else if (d.event) expiries[key] = { firstAt: now, firstCount: g.count, lastCount: g.count, lastSentAt: now, sentCount: g.count };
    }
  }
  for (const g of stallSec > 0 ? [] : obs.groups) {
    const key = String(g.expiry);
    const p = base.expiries[key];
    const age = now - g.expiry;
    const sent = p?.sentCount ?? p?.lastCount;
    // A count can only fall while the keeper works through it: say so at once only
    // when it rises or has fallen by a quarter since the last message, so a slow
    // drain does not post every minute; smaller falls go out with the repeat.
    const notable = p != null && sent != null && (g.count > sent || g.count <= sent * 0.75);
    const repeatDue = p != null && now - p.lastSentAt >= cfg.repeatSec - SLACK_SEC;
    if (!p) {
      events.push({ kind: "first", expiry: g.expiry, count: g.count, age });
      expiries[key] = { firstAt: now, firstCount: g.count, lastCount: g.count, lastSentAt: now, sentCount: g.count };
    } else if (g.count !== sent && (notable || repeatDue)) {
      events.push({ kind: "changed", expiry: g.expiry, count: g.count, was: sent!, age });
      expiries[key] = { ...p, lastCount: g.count, lastSentAt: now, sentCount: g.count };
    } else if (p.lastCount !== g.count) {
      expiries[key] = { ...p, lastCount: g.count };
    } else if (repeatDue) {
      events.push({ kind: "repeat", expiry: g.expiry, count: g.count, age });
      expiries[key] = { ...p, lastSentAt: now };
    } else {
      expiries[key] = p;
    }
  }
  // Fixings to report once all of them is settled: watched while any position
  // of them is Open, reported once none is and their expiry has passed.
  const watch: Record<string, WatchState> = {};
  const openNow = new Set<string>();
  for (const g of obs.open ?? []) {
    const key = String(g.expiry);
    openNow.add(key);
    if (!inScope(g.expiry)) continue;
    const w = base.watch?.[key];
    // First seen at or after its expiry (a late start, a lost state): some of it
    // may be settled already, below the lowest Open id. The report finds those by
    // their logs; minId is kept for an older version of this script.
    const minId = w ? (BigInt(w.minId) < g.minId ? BigInt(w.minId) : g.minId) : now >= g.expiry ? 1n : g.minId;
    const ids = now >= g.expiry ? fixingIds(base, key, obs.progress) : [];
    watch[key] = { minId: String(minId), open: g.count, ...(ids.length ? { ids } : {}) };
  }
  const reported = new Set<string>();
  for (const [key, w] of Object.entries(base.watch ?? {})) {
    const expiry = Number(key);
    // Still open, out of scope now, or gone before its expiry: nothing to report.
    if (openNow.has(key) || !inScope(expiry) || now < expiry) continue;
    reported.add(key);
    events.push({ kind: "report", expiry, age: (w.doneAt ?? now) - expiry, firstCount: base.expiries[key]?.firstCount ?? null });
  }
  // Alerted before and no longer in the list: every position of it is settled
  // (said by its report instead, when it has one).
  for (const [key, p] of Object.entries(base.expiries)) {
    if (!(key in expiries) && !reported.has(key)) events.push({ kind: "resolved", expiry: Number(key), firstCount: p.firstCount, age: now - Number(key) });
  }
  if (base.failure?.lastSentAt != null) {
    events.push({ kind: "check_restored", since: base.failure.since, checks: base.failure.checks, age: now - base.failure.since });
  }
  const order = (e: AlertEvent) => ("expiry" in e ? e.expiry : Number.MAX_SAFE_INTEGER);
  events.sort((a, b) => order(a) - order(b));
  return {
    events,
    next: { version: 1, core: obs.core.toLowerCase(), scanFrom: String(obs.scanFrom), ...(obs.progress ? progressState(obs.progress) : {}), expiries, watch, failure: null, ...(Object.keys(drain).length ? { drain } : {}) },
  };
}

const SIDES: CapacitySide[] = ["open", "partial", "closed", "unknown"];
const sideOf = (v: unknown): CapacitySide => (SIDES.includes(v as CapacitySide) ? (v as CapacitySide) : "unknown");

/**
 * The capacity part of /api/health's answer. An answer that cannot be had, or
 * a capacity the desk could not compute, is unknown: never open, never empty.
 */
export function capacityFromHealth(h: { json: any } | { error: string }): CapacityView {
  if ("error" in h) return { known: false, reason: `health unavailable (${h.error})` };
  const c = h.json?.checks?.capacity;
  if (c == null) return { unsupported: true };
  if (c.state === "unknown" || typeof c.put !== "object" || typeof c.call !== "object" || c.put == null || c.call == null) {
    return { known: false, reason: clip(hideUrls(String(c.reason ?? "the desk could not compute it")), 160) };
  }
  return {
    known: true,
    put: sideOf(c.put.state),
    call: sideOf(c.call.state),
    roomUsdc: String(c.roomUsdc ?? "?"),
    roomBtc: String(c.roomBtc ?? "?"),
    siteOk: typeof h.json.ok === "boolean" ? h.json.ok : null,
  };
}

/**
 * The capacity watch, like a late fixing: a problem (a side that cannot open,
 * or a capacity that cannot be read) is said once it has lasted afterSec,
 * again every repeatSec, and at once when what it is changes. It is over once
 * every side has been fine for afterSec too, and then said to be over if
 * anything was said about it. So a desk hovering at its floors, open one
 * minute and closed the next, is one problem with its repeats, not a message
 * a minute; and a health read that fails now and then while the desk is
 * closed changes nothing until the failures have lasted afterSec.
 */
export function decideCapacity(
  prev: CapacityState | null | undefined,
  view: CapacityView,
  now: number,
  cfg: { afterSec: number; repeatSec: number },
): { events: AlertEvent[]; next: CapacityState | null } {
  if ("unsupported" in view) return { events: [], next: prev ?? null };
  const noGap = (c: CapacityState): CapacityState => {
    const { gap: _, ...rest } = c;
    return rest;
  };
  const hold = cfg.afterSec - SLACK_SEC;
  const closed = view.known ? (["put", "call"] as const).filter((k) => view[k] === "closed") : [];
  const problem: CapacityState["problem"] | null = !view.known
    ? "unknown"
    : closed.length
      ? "closed"
      : view.put === "unknown" || view.call === "unknown"
        ? "unknown"
        : null;

  if (!problem) {
    // A read that failed now and then between good ones was never a problem that
    // lasted: only a said one waits below for its end.
    if (!prev || (prev.problem === "unknown" && prev.lastSentAt == null)) return { events: [], next: null };
    const okSince = prev.okSince ?? now;
    if (now - okSince < hold) return { events: [], next: { ...prev, okSince, unknownSince: prev.problem === "unknown" ? prev.unknownSince : null } };
    const events: AlertEvent[] =
      prev.lastSentAt != null && view.known
        ? [{ kind: "capacity_back", was: prev.problem, age: okSince - statedSince(prev), put: view.put, call: view.call, roomUsdc: view.roomUsdc, roomBtc: view.roomBtc }]
        : [];
    return { events, next: null };
  }

  // A closed desk whose capacity cannot be read now: still closed, as far as
  // anyone knows, until the reads have failed for afterSec.
  if (problem === "unknown" && prev?.problem === "closed") {
    const unknownSince = prev.unknownSince ?? now;
    if (now - unknownSince < hold) {
      const gap: CapacityGap | undefined = prev.okSince != null ? "other" : prev.gap;
      return { events: [], next: { ...noGap(prev), okSince: null, unknownSince, ...(gap ? { gap } : {}) } };
    }
  }

  const key = problem === "closed" ? `closed:${closed.join(",")}` : "unknown";
  const since = prev ? prev.since : now;
  const long = now - since >= hold;
  const changed = prev?.sentKey != null && prev.sentKey !== key;
  const due = prev?.lastSentAt == null || now - prev.lastSentAt >= cfg.repeatSec - SLACK_SEC;
  const same = prev?.problem === problem;
  const sides: NonNullable<CapacityState["sides"]> = {};
  // A side is closed since it was first read closed, across reads that failed
  // for less than afterSec; coming from "unknown", since now.
  for (const k of closed) sides[k] = (same ? (prev.sides ? prev.sides[k] : prev.closed.includes(k) ? prev.since : undefined) : undefined) ?? now;
  const gap: CapacityGap | undefined = !same ? undefined : prev.okSince != null ? "other" : prev.gap ?? (problem === "closed" && prev.unknownSince != null ? "unread" : undefined);
  const next: CapacityState = {
    problem,
    closed: [...closed],
    since,
    lastSentAt: prev?.lastSentAt ?? null,
    sentKey: prev?.sentKey ?? null,
    okSince: null,
    unknownSince: problem === "unknown" ? (prev?.unknownSince ?? (same ? prev.since : now)) : null,
    ...(closed.length ? { sides } : {}),
    // Nothing closed before this reading: nothing to say about gaps in it.
    ...(gap && (problem === "unknown" || Object.values(sides).some((t) => t < now)) ? { gap } : {}),
  };
  const age = now - statedSince(next);
  const events: AlertEvent[] = [];
  if (long && (changed || due)) {
    const repeat = prev?.sentKey === key;
    if (view.known && problem === "closed") {
      const partial = (["put", "call"] as const).filter((k) => view[k] === "partial");
      const unread = (["put", "call"] as const).filter((k) => view[k] === "unknown");
      events.push({ kind: "capacity_out", closed: [...closed], partial: [...partial], ...(unread.length ? { unknown: [...unread] } : {}), age, ...(next.gap ? { gap: next.gap } : {}), repeat, roomUsdc: view.roomUsdc, roomBtc: view.roomBtc, siteOk: view.siteOk });
    } else {
      const reason = view.known ? `the desk reports ${(["put", "call"] as const).filter((k) => view[k] === "unknown").map(sideName).join(" and ")} as unknown` : view.reason;
      events.push({ kind: "capacity_unknown", age, ...(next.gap ? { gap: next.gap } : {}), repeat, reason });
    }
    next.lastSentAt = now;
    next.sentKey = key;
  }
  return { events, next };
}

/**
 * Since when what a message names has been so: since when nothing could be
 * read, or since when every side it calls closed has been closed.
 */
function statedSince(c: CapacityState): number {
  if (c.problem === "unknown") return c.unknownSince ?? c.since;
  const at = c.closed.map((k) => c.sides?.[k as "put" | "call"] ?? c.since);
  return at.length ? Math.max(...at) : c.since;
}

/**
 * The capacity part for one run. A desk that has reported its capacity and no
 * longer does is not an old desk: that is unknown, not "nothing to watch".
 */
export function capacityView(h: { json: any } | { error: string }, reportedBefore: boolean): CapacityView {
  const view = capacityFromHealth(h);
  return "unsupported" in view && reportedBefore ? { known: false, reason: "/api/health no longer reports it" } : view;
}

export interface CapacityWarn {
  putBtc: number;
  callUsdc: number;
  hours: number;
  rateSec: number;
  repeatSec: number;
}

export const DEFAULT_CAPACITY_WARN: CapacityWarn = { putBtc: 2, callUsdc: 100_000, hours: 12, rateSec: 6 * 3600, repeatSec: 180 * 60 };

/** A sample at most this often: a minute schedule keeps about 80 over a 6 h window. */
export const SAMPLE_SEC = 5 * 60;

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The rooms each side draws on, or null when the desk did not say them (then nothing is sampled). */
export function capacityLevels(h: { json: any } | { error: string } | null): CapacityLevels | null {
  if (!h || "error" in h) return null;
  const c = h.json?.checks?.capacity;
  if (c == null || c.state === "unknown") return null;
  const putBtc = num(c.roomBtc);
  const callUsdc = num(c.callRoomUsdc ?? c.roomUsdc);
  if (putBtc == null || callUsdc == null) return null;
  return { putBtc, callUsdc, putMaxBtc: num(c.put?.maxBtcEveryCell), callMaxBtc: num(c.call?.maxBtcEveryCell) };
}

/** The samples with this run's added (at most one per SAMPLE_SEC), and only as far back as the window needs. */
export function nextSamples(prev: CapacitySample[] | undefined, levels: CapacityLevels | null, now: number, rateSec: number): CapacitySample[] {
  const kept = (prev ?? []).filter((s) => s.at <= now && s.at >= now - rateSec - SAMPLE_SEC);
  const last = kept[kept.length - 1];
  if (levels && (!last || now - last.at >= SAMPLE_SEC)) kept.push({ at: now, putBtc: levels.putBtc, callUsdc: levels.callUsdc });
  return kept;
}

/** A rise of this share of the window's highest room is money coming in, not quotes being let go. */
export const ADDED_SHARE = 0.1;

/**
 * How fast a side's room fell, from the oldest sample in the window to now. A
 * deposit or a settlement in the window is left out (`added`): netted, it
 * would hide how fast the room is being used, and the warning would come far
 * too late. Small rises are netted, as is a dip of one sample: a held quote
 * takes from the room and gives it back within minutes. A burst of new
 * positions shows as a faster fall. Not known until the samples cover half the
 * window.
 */
export function capacityRate(samples: CapacitySample[], side: "put" | "call", now: number, room: number, rateSec: number): CapacityRate {
  const kept = samples.filter((s) => s.at >= now - rateSec && s.at < now);
  const span = kept.length ? now - kept[0].at : 0;
  if (!kept.length || span < rateSec / 2) return { perHour: null, hours: null, span };
  const raw = [...kept.map((s) => (side === "put" ? s.putBtc : s.callUsdc)), room];
  const large = Math.max(...raw) * ADDED_SHARE;
  const rooms = raw.map((v, i) => {
    const beside = i > 0 && i < raw.length - 1 ? Math.min(raw[i - 1], raw[i + 1]) : v;
    return beside - v >= large ? beside : v;
  });
  let added = 0;
  let low = rooms[0];
  let high: number | null = null; // the top of a large rise under way from `low`
  for (const v of rooms) {
    if (high == null) {
      if (v < low) low = v;
      else if (v - low >= large && v > low) high = v;
    } else if (v > high) high = v;
    else if (high - v >= large) {
      added += high - low;
      low = v;
      high = null;
    }
  }
  if (high != null) added += high - low;
  const perHour = (rooms[0] + added - room) / (span / 3600);
  return { perHour, hours: perHour > 0 ? Math.max(0, room) / perHour : null, span, ...(added > 0 ? { added } : {}) };
}

/**
 * The early warning, per side and apart: low when the room is under its level
 * or would run out within cfg.hours at its recent rate. Said once it has
 * lasted afterSec, again every repeatSec, and over once it has been fine for
 * afterSec (said only if it was said). A side the desk reports closed is the
 * capacity_out alert's: nothing is said here meanwhile, and its state is kept.
 * Without levels (health unreadable) nothing changes, except that "fine again"
 * starts over: time nobody could read is not time it was fine.
 */
export function decideCapacityLow(
  prev: CapacityLowState | null | undefined,
  levels: CapacityLevels | null,
  rates: Record<"put" | "call", CapacityRate> | null,
  view: CapacityView,
  now: number,
  cfg: CapacityWarn & { afterSec: number },
): { events: AlertEvent[]; next: CapacityLowState | null } {
  const state: CapacityLowState = { ...(prev ?? {}) };
  if (!levels || !rates) {
    for (const side of ["put", "call"] as const) if (state[side]) state[side] = { ...state[side]!, okSince: null };
    return { events: [], next: Object.keys(state).length ? state : null };
  }
  const hold = cfg.afterSec - SLACK_SEC;
  const events: AlertEvent[] = [];
  for (const side of ["put", "call"] as const) {
    const room = side === "put" ? levels.putBtc : levels.callUsdc;
    const warnAt = side === "put" ? cfg.putBtc : cfg.callUsdc;
    const rate = rates[side];
    const low = (warnAt > 0 && room < warnAt) || (cfg.hours > 0 && rate.hours != null && rate.hours < cfg.hours);
    const was = state[side];
    if (!low) {
      if (!was) continue;
      const okSince = was.okSince ?? now;
      if (now - okSince < hold) {
        state[side] = { ...was, okSince };
        continue;
      }
      if (was.lastSentAt != null) events.push({ kind: "capacity_low_over", side, room, age: okSince - was.since });
      delete state[side];
      continue;
    }
    const cur: CapacityLowSide = { since: was?.since ?? now, lastSentAt: was?.lastSentAt ?? null, okSince: null };
    state[side] = cur;
    if ("known" in view && view.known && view[side] === "closed") continue;
    if (now - cur.since < hold) continue;
    if (cur.lastSentAt != null && now - cur.lastSentAt < cfg.repeatSec - SLACK_SEC) continue;
    events.push({ kind: "capacity_low", side, room, warnAt, rate, maxBtc: side === "put" ? levels.putMaxBtc : levels.callMaxBtc, age: now - cur.since, repeat: cur.lastSentAt != null });
    cur.lastSentAt = now;
  }
  return { events, next: Object.keys(state).length ? state : null };
}

// ----------------------------------------------------------------- formatting

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-12-04 08:00 UTC" */
export function fmtExpiry(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "12 min", "1 h 05 min", "3 d 4 h" (rounded down). */
export function fmtAge(sec: number): string {
  const min = Math.max(0, Math.floor(sec / 60));
  if (min < 120) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${pad(min % 60)} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const positions = (n: number) => `${n} position${n === 1 ? "" : "s"}`;
const are = (n: number) => (n === 1 ? "is" : "are");

/** The settlement report of one fixing, as one line. */
export function reportLine(e: Extract<AlertEvent, { kind: "report" }>, explorer: string): string {
  const fix = `the ${fmtExpiry(e.expiry)} fixing`;
  const late = e.firstCount != null ? ` ${e.firstCount} ${e.firstCount === 1 ? "was" : "were"} still unsettled at the first late alert.` : "";
  const r = e.report;
  if (!r || "error" in r) {
    const why = r && "error" in r ? `: ${clip(r.error, 120)}` : "";
    return `Writ Earn: every position of ${fix} is settled, ${fmtAge(e.age)} after expiry. Who settled them could not be read${why}.${late}`;
  }
  if (r.total === 0) return `Writ Earn: ${fix} has no positions left to settle.${late}`;
  const all = r.open === 0 ? `all ${positions(r.total)}` : `${r.total - r.open} of ${positions(r.total)}`;
  const when = r.lastAt != null ? `, the last one ${r.unknown ? "with a log " : ""}${fmtAge(r.lastAt - e.expiry)} after expiry` : "";
  const by = [`by the keeper ${r.keeper}`, `by their writer ${r.writer}`, `by another wallet ${r.other}`];
  if (r.fallback) by.push(`at the owner's fallback price ${r.fallback}`);
  if (r.unknown) by.push(`log not found ${r.unknown}`);
  const open = r.open ? ` ${positions(r.open)} still open.` : "";
  const example = r.exampleTx ? ` Example: ${explorer.replace(/\/$/, "")}/tx/${r.exampleTx}` : "";
  return `Writ Earn: ${all} of ${fix} ${r.open === 0 ? (r.total === 1 ? "is" : "are") : "are"} settled${when}. Settled ${by.join(", ")}.${open}${late}${example}`;
}

const amount = (v: string, digits: number) => (Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : "?");
const sideName = (k: string) => (k === "put" ? "puts" : "calls");

const roomText = (side: "put" | "call", v: number) =>
  side === "put"
    ? `${v.toFixed(4)} BTC`
    : `${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;

/** One early-warning event as a line. */
export function capacityLowLine(e: Extract<AlertEvent, { kind: "capacity_low" | "capacity_low_over" }>): string {
  const what = e.side === "put" ? "BTC room for puts" : "USDC room for calls";
  if (e.kind === "capacity_low_over") {
    return `Writ Earn capacity (${sideName(e.side)}): the ${what} is no longer low after ${fmtAge(e.age)}: ${roomText(e.side, e.room)} left.`;
  }
  const level = e.warnAt > 0 && e.room < e.warnAt ? `, under the ${roomText(e.side, e.warnAt)} warning level` : "";
  const r = e.rate;
  const pace =
    r.perHour == null
      ? " How fast it falls is not known yet."
      : r.hours != null
        ? ` Over the last ${fmtAge(r.span)} it fell ${roomText(e.side, r.perHour)} an hour${r.added ? ` (leaving out ${roomText(e.side, r.added)} that came in)` : ""}: about ${fmtAge(Math.round(r.hours * 3600))} left at that rate.`
        : ` It has not fallen over the last ${fmtAge(r.span)}.`;
  const cell = e.maxBtc != null ? ` Every Friday cell still takes up to ${e.maxBtc.toFixed(4)} BTC.` : "";
  const fund = e.side === "put" ? "depositMakerBtc" : "depositMakerUsdc";
  return `Writ Earn capacity warning (${sideName(e.side)}): the ${what} is ${roomText(e.side, e.room)}${level}${e.repeat ? " (still low)" : ""}.${pace}${cell} Fund the maker (${fund}) before it closes.`;
}

/** How long a capacity problem has lasted, and whether it was read as such throughout. */
const lasted = (age: number, gap?: CapacityGap) =>
  age < 60 ? "as of this check" : `${gap === "other" ? "on and off " : ""}for ${fmtAge(age)}${gap === "unread" ? ", with some checks unreadable" : ""}`;

/** One capacity event as a line. */
export function capacityLine(e: Extract<AlertEvent, { kind: "capacity_out" | "capacity_unknown" | "capacity_back" }>): string {
  if (e.kind === "capacity_unknown") {
    return `Writ Earn capacity: whether new positions can open could not be read ${lasted(e.age, e.gap)}${e.repeat ? " (unchanged)" : ""}: ${clip(e.reason, 160)}. Treat it as unknown, not as open.`;
  }
  const room = `Room above the floors: ${amount(e.roomBtc, 4)} BTC and ${amount(e.roomUsdc, 2)} USDC, held quotes counted.`;
  if (e.kind === "capacity_back") {
    const how = e.put === e.call ? `puts and calls ${e.put}` : `puts ${e.put}, calls ${e.call}`;
    const what = e.was === "unknown" ? "capacity can be read again" : "new positions can open again";
    return `Writ Earn capacity: ${what} after ${fmtAge(e.age)} (${how}). ${room}`;
  }
  const both = e.closed.length === 2;
  const what = both ? "puts or calls" : sideName(e.closed[0]);
  const rest = sideName(e.closed[0] === "put" ? "call" : "put");
  const other = both ? "" : e.partial.length ? ` (${rest} only at some strikes)` : e.unknown?.length ? ` (whether ${rest} can is unknown)` : ` (${rest} still can)`;
  const site = e.siteOk === true ? " The site is otherwise healthy." : e.siteOk === false ? " /api/health also reports a fault." : "";
  return `Writ Earn capacity: no new ${what} can open${other}, ${lasted(e.age, e.gap)}${e.repeat ? " (unchanged)" : ""}.${site} ${room} Fund the maker (depositMakerUsdc, depositMakerBtc).`;
}

export function eventLine(e: AlertEvent): string {
  switch (e.kind) {
    case "capacity_out":
    case "capacity_unknown":
    case "capacity_back":
      return capacityLine(e);
    case "capacity_low":
    case "capacity_low_over":
      return capacityLowLine(e);
    case "first":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry.`;
    case "changed":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry (was ${e.was}).`;
    case "repeat":
      return `Writ Earn: ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} still unsettled ${fmtAge(e.age)} after expiry (unchanged).`;
    case "stalled": {
      const still = e.started ? `none has settled for ${fmtAge(e.idle)}` : "none of them has settled";
      return `Writ Earn: SETTLEMENT ${e.started ? "HAS STOPPED" : "HAS NOT STARTED"}${e.repeat ? " (still)" : ""}. ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing ${are(e.count)} unsettled ${fmtAge(e.age)} after expiry, and ${still}. Check the keeper's ETH and Pyth first, then the runbook's fallback.`;
    }
    case "running": {
      const pace = e.perMin != null && e.left != null ? ` About ${Math.max(1, Math.round(e.perMin)).toLocaleString("en-US")} a minute, about ${fmtAge(Math.max(60, e.left))} to go.` : "";
      const how = e.resumed ? "settlement goes on again" : e.slow ? "settlement is under way but SLOWER THAN PLANNED" : "settlement is under way, nothing to do";
      return `Writ Earn: ${how}. ${positions(e.count)} of the ${fmtExpiry(e.expiry)} fixing left ${fmtAge(e.age)} after expiry.${pace}`;
    }
    case "resolved":
      return `Writ Earn: resolved. Every position of the ${fmtExpiry(e.expiry)} fixing is settled, ${fmtAge(e.age)} after expiry (${e.firstCount} were unsettled at the first alert).`;
    case "report":
      return reportLine(e, EXPLORER);
    case "check_failing":
      return `Writ Earn alert: the Earn positions on GIWA Sepolia could not be read for ${fmtAge(e.age)} (${e.checks} failed checks; last error: ${clip(e.error, 120)}). Late settlement is not being watched.`;
    case "check_restored":
      return `Writ Earn alert: the chain can be read again after ${fmtAge(e.age)}; late settlement is watched again.`;
  }
}

/** Events that need the keeper and Pyth context next to them. */
const wantsContext = (e: AlertEvent) => e.kind === "stalled" || e.kind === "running" || e.kind === "first" || e.kind === "changed" || e.kind === "repeat" || e.kind === "check_failing";

/**
 * One message for every event of a run. One event is one line, context
 * appended; several get a line each and the context on a line of its own.
 */
export function formatMessage(events: AlertEvent[], context: string | null, explorer = EXPLORER): string {
  // A report, every line about a weekly fixing and whether anything is watched
  // at all are always shown, first; only short test expiries beyond MAX_LINES
  // fold into the "more" line.
  const key = (e: AlertEvent) => (e.kind === "report" || e.kind.startsWith("capacity_") || e.kind.startsWith("check_") || ("expiry" in e && isWeeklyFixing(e.expiry)) ? 0 : 1);
  const must = events.filter((e) => key(e) === 0);
  const others = events.filter((e) => key(e) === 1);
  const room = Math.max(0, MAX_LINES - must.length);
  const shown = [...must, ...others.slice(0, room)].map((e) => (e.kind === "report" ? reportLine(e, explorer) : eventLine(e)));
  const rest = others.slice(room);
  if (rest.length) {
    const left = rest.reduce((n, e) => n + ("count" in e ? e.count : 0), 0);
    shown.push(`Writ Earn: and ${rest.length} more fixing${rest.length === 1 ? "" : "s"}${left ? ` with ${positions(left)} unsettled` : ""}.`);
  }
  const ctx = context && events.some(wantsContext) ? context : null;
  if (!ctx) return shown.join("\n");
  return shown.length === 1 ? `${shown[0]} ${ctx}` : `${shown.join("\n")}\n${ctx}`;
}

export function clip(s: string, n = 80): string {
  const one = String(s).split("\n")[0].trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Every URL in a text becomes its origin: no path, query or credentials. */
export function hideUrls(t: string): string {
  return t.replace(/\b(https?|wss?):\/\/[^\s"'<>)\]]+/g, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return "(url)";
    }
  });
}

/**
 * Reduces every URL in a text to its origin, unless `keepUrls` (for a message
 * body, whose only URL is the health page's), then removes every secret value
 * and its URL-encoded form.
 */
export function redact(text: string, secrets: string[], opts: { keepUrls?: boolean } = {}): string {
  // URLs first: a secret replaced inside a URL would cut the URL short.
  let out = opts.keepUrls ? String(text) : hideUrls(String(text));
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (!s || s.length < 4) continue;
    for (const v of new Set([s, encodeURIComponent(s)])) out = out.split(v).join("[redacted]");
  }
  return out;
}

/** The keeper and Pyth part of a message, from /api/health's JSON; null when it says nothing usable. */
export function healthContext(json: any, opts: { withOverdue?: boolean } = {}): string | null {
  const s = json?.checks?.settlement;
  const p = json?.checks?.pyth;
  if (!s && !p) return null;
  const parts: string[] = [];
  if (s) {
    if (s.keeper) {
      const eth = s.keeperEth != null && Number.isFinite(Number(s.keeperEth)) ? `${Number(s.keeperEth).toFixed(4)} ETH` : "balance unknown";
      parts.push(`Keeper ${String(s.keeper).slice(0, 6)}… ${eth}${s.lowEth ? " (low)" : ""}`);
    } else parts.push("No keeper on the desk");
    if (s.lastRun?.error) parts.push(`last keeper error: ${clip(hideUrls(String(s.lastRun.error)))}`);
    else if (Number(s.lastRun?.failed) > 0) parts.push(`last keeper run: ${s.lastRun.failed} failed`);
    if (opts.withOverdue && typeof s.overdue === "number") parts.push(`the desk sees ${s.overdue} overdue (after ${s.overdueAfterMin ?? "?"} min)`);
  }
  if (p) parts.push(p.ok === true ? "Pyth ok" : `Pyth error: ${clip(hideUrls(String(p.error ?? "unknown")))}`);
  return parts.join(" · ");
}

// -------------------------------------------------------------------- config

const number = (env: Record<string, string | undefined>, name: string, def: number, min: number, max: number) => {
  const raw = env[name];
  if (raw == null || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new ConfigError(`${name} must be a number from ${min} to ${max}`);
  return n;
};

const httpUrl = (name: string, raw: string) => {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError(`${name} must be an http(s) URL`);
  return raw;
};

/**
 * Every value that must never be printed: the webhook URL, its path and the
 * path parts that identify or authorize it (a webhook's id and token, Slack's
 * team and channel ids), the bot token and its secret half, and the chat id.
 * A server can echo a request path in its error, so the URL alone is not enough.
 */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  const url = env.ALERT_WEBHOOK_URL;
  if (url) {
    out.push(url);
    try {
      const u = new URL(url);
      out.push(u.pathname + u.search, u.pathname);
      for (const part of u.pathname.split("/")) if ((part.length >= 6 && /\d/.test(part)) || part.length >= 16) out.push(part);
      for (const v of u.searchParams.values()) out.push(v);
    } catch {
      /* not a URL: refused by readConfig */
    }
  }
  const token = env.ALERT_TELEGRAM_BOT_TOKEN;
  if (token) out.push(token, ...token.split(":").filter((x) => x.length >= 6));
  if (env.ALERT_TELEGRAM_CHAT_ID) out.push(env.ALERT_TELEGRAM_CHAT_ID);
  if (env.ALERT_HEARTBEAT_URL) {
    out.push(env.ALERT_HEARTBEAT_URL);
    try {
      out.push(new URL(env.ALERT_HEARTBEAT_URL).pathname);
    } catch {
      /* refused by readConfig */
    }
  }
  // Longest first, so a part never leaves a piece of a longer value behind.
  return [...new Set(out.filter((v) => v && v.length >= 4))].sort((a, b) => b.length - a.length);
}

export function readConfig(env: Record<string, string | undefined>, opts: { needTarget: boolean }): Config {
  const secrets = secretValues(env);
  const kind = (env.ALERT_WEBHOOK_KIND ?? "").trim().toLowerCase();
  let target: Target | null = null;
  if (kind === "discord" || kind === "slack") {
    if (!env.ALERT_WEBHOOK_URL) throw new ConfigError(`ALERT_WEBHOOK_URL is required for ALERT_WEBHOOK_KIND=${kind}`);
    target = { kind, url: httpUrl("ALERT_WEBHOOK_URL", env.ALERT_WEBHOOK_URL) };
  } else if (kind === "telegram") {
    if (!env.ALERT_TELEGRAM_BOT_TOKEN || !env.ALERT_TELEGRAM_CHAT_ID)
      throw new ConfigError("ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID are required for ALERT_WEBHOOK_KIND=telegram");
    // ALERT_TELEGRAM_API_URL is for tests against a local stand-in.
    const api = httpUrl("ALERT_TELEGRAM_API_URL", env.ALERT_TELEGRAM_API_URL || TELEGRAM_API).replace(/\/$/, "");
    target = { kind, token: env.ALERT_TELEGRAM_BOT_TOKEN, chatId: env.ALERT_TELEGRAM_CHAT_ID, api };
  } else if (kind) {
    throw new ConfigError("ALERT_WEBHOOK_KIND must be discord, slack or telegram");
  } else if (opts.needTarget) {
    throw new ConfigError("ALERT_WEBHOOK_KIND is not set (discord, slack or telegram); --dry-run works without it");
  }

  const core = (env.EARN_CORE_ADDRESS || EARN_CORE) as Address;
  if (!isAddress(core, { strict: false })) throw new ConfigError("EARN_CORE_ADDRESS is not an address");
  const health = env.ALERT_HEALTH_URL ?? HEALTH_URL;
  const report = (env.ALERT_REPORT || "weekly").trim().toLowerCase();
  if (report !== "weekly" && report !== "all" && report !== "off") throw new ConfigError("ALERT_REPORT must be weekly, all or off");
  const capacityRaw = (env.ALERT_CAPACITY || "off").trim().toLowerCase();
  if (capacityRaw !== "on" && capacityRaw !== "off") throw new ConfigError("ALERT_CAPACITY must be on or off");
  const healthUrl = health === "" || health.toLowerCase() === "off" ? null : httpUrl("ALERT_HEALTH_URL", health);
  if (capacityRaw === "on" && !healthUrl) throw new ConfigError("ALERT_CAPACITY=on reads ALERT_HEALTH_URL, which is off");
  const keepers = (env.ALERT_KEEPER_ADDRESSES || DESK_KEEPER).split(",").map((a) => a.trim()).filter(Boolean);
  for (const k of keepers) if (!isAddress(k, { strict: false })) throw new ConfigError("ALERT_KEEPER_ADDRESSES must be 0x addresses, comma separated");
  return {
    target,
    afterSec: number(env, "ALERT_AFTER_MIN", 10, 1, 24 * 60) * 60,
    repeatSec: number(env, "ALERT_REPEAT_MIN", 15, 1, 7 * 24 * 60) * 60,
    stallSec: number(env, "ALERT_STALL_MIN", 6, 0, 24 * 60) * 60,
    slowSec: number(env, "ALERT_SLOW_MIN", 120, 1, 7 * 24 * 60) * 60,
    stateFile: resolve(env.ALERT_STATE_FILE || DEFAULT_STATE_FILE),
    rpcUrl: httpUrl("ALERT_RPC_URL", env.ALERT_RPC_URL || env.RPC_URL || PUBLIC_RPC),
    healthUrl,
    capacity: capacityRaw === "on",
    capacityWarn: {
      putBtc: number(env, "ALERT_CAPACITY_WARN_BTC", DEFAULT_CAPACITY_WARN.putBtc, 0, 1_000_000),
      callUsdc: number(env, "ALERT_CAPACITY_WARN_USDC", DEFAULT_CAPACITY_WARN.callUsdc, 0, 1e12),
      hours: number(env, "ALERT_CAPACITY_WARN_HOURS", DEFAULT_CAPACITY_WARN.hours, 0, 24 * 30),
      rateSec: number(env, "ALERT_CAPACITY_RATE_HOURS", DEFAULT_CAPACITY_WARN.rateSec / 3600, 1, 7 * 24) * 3600,
      repeatSec: number(env, "ALERT_CAPACITY_WARN_REPEAT_MIN", DEFAULT_CAPACITY_WARN.repeatSec / 60, 1, 7 * 24 * 60) * 60,
    },
    core,
    secrets,
    heartbeatUrl: env.ALERT_HEARTBEAT_URL ? httpUrl("ALERT_HEARTBEAT_URL", env.ALERT_HEARTBEAT_URL) : null,
    report,
    keepers: keepers as Address[],
    explorer: httpUrl("ALERT_EXPLORER_URL", env.ALERT_EXPLORER_URL || EXPLORER).replace(/\/$/, ""),
  };
}

/**
 * Dead-man switch: after every check that read the chain, ping ALERT_HEARTBEAT_URL
 * (healthchecks.io or similar pages the team when the pings stop, e.g. if this
 * scheduler or the server is down). Best effort: a failed ping is only logged.
 */
async function heartbeat(cfg: Config) {
  if (!cfg.heartbeatUrl) return;
  try {
    const r = await fetch(cfg.heartbeatUrl, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) console.error(`earn-alert: heartbeat answered HTTP ${r.status}`);
  } catch (err) {
    console.error(`earn-alert: heartbeat failed: ${redact(why(err), cfg.secrets)}`);
  }
}

// --------------------------------------------------------------------- state

export function readState(file: string, core: string): { state: AlertState; warning: string | null } {
  if (!existsSync(file)) return { state: emptyState(core), warning: null };
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    if (s?.version !== 1 || typeof s.core !== "string" || typeof s.expiries !== "object" || s.expiries == null) throw new Error("unknown shape");
    const watch = typeof s.watch === "object" && s.watch != null ? s.watch : {};
    const capacity = typeof s.capacity === "object" && s.capacity != null && typeof s.capacity.since === "number" ? s.capacity : null;
    const samples = Array.isArray(s.capacitySamples)
      ? s.capacitySamples.filter((x: any) => typeof x?.at === "number" && typeof x.putBtc === "number" && typeof x.callUsdc === "number")
      : [];
    const drain: Record<string, DrainState> = {};
    for (const [key, d] of Object.entries<any>(typeof s.drain === "object" && s.drain != null ? s.drain : {})) {
      const good = Array.isArray(d?.samples) && d.samples.every((x: any) => typeof x?.at === "number" && typeof x.count === "number");
      if (good && (d.fellAt === null || typeof d.fellAt === "number")) drain[key] = d;
    }
    const low = typeof s.capacityLow === "object" && s.capacityLow != null ? s.capacityLow : null;
    const progress =
      typeof s.scannedTo === "string" && typeof s.openIds === "object" && s.openIds != null
        ? { scannedTo: s.scannedTo, openIds: s.openIds, recheck: typeof s.recheck === "object" && s.recheck != null ? s.recheck : null, ...(typeof s.logsTo === "string" ? { logsTo: s.logsTo } : {}) }
        : {};
    return { state: { version: 1, core: s.core, scanFrom: s.scanFrom ?? null, ...progress, expiries: s.expiries, watch, failure: s.failure ?? null, ...(Object.keys(drain).length ? { drain } : {}), ...(capacity ? { capacity } : {}), ...(samples.length ? { capacitySamples: samples } : {}), ...(low ? { capacityLow: low } : {}) }, warning: null };
  } catch (err) {
    return { state: emptyState(core), warning: `state file unreadable (${(err as Error).message}); starting from an empty state` };
  }
}

/** Written whole or not at all: a temporary file renamed over the old one. */
export function writeState(file: string, state: AlertState) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file);
}

/**
 * One sending run at a time: a slow run (RPC retries) must not overlap the
 * next minute's and send twice. Taking the lock is also the check that the
 * state's directory exists and is writable, before anything is sent.
 * Returns null when another run holds a fresh lock.
 */
export function takeLock(stateFile: string, staleMs = 3 * 60_000): (() => void) | null {
  const lock = `${stateFile}.lock`;
  if (!existsSync(dirname(stateFile))) {
    throw new ConfigError(`the state directory ${dirname(stateFile)} does not exist: mount the volume or set ALERT_STATE_FILE`);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return () => rmSync(lock, { force: true });
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw new ConfigError(`cannot write next to the state file (${err?.code ?? "error"}): ${dirname(stateFile)}`);
      let age = Infinity;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {
        /* removed meanwhile: try again */
      }
      if (age < staleMs) return null;
      rmSync(lock, { force: true }); // left by a run that was killed
    }
  }
  return null;
}

// ---------------------------------------------------------------------- chain

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A read, retried with backoff while the RPC rate-limits (-32016) or the transport fails, within a time budget. */
export async function withRetry<T>(fn: () => Promise<T>, opts: { deadline: number; tries?: number; baseMs?: number; retryable?: (err: unknown) => boolean }): Promise<T> {
  const retryable = opts.retryable ?? isRetryableRead;
  const tries = opts.tries ?? 6;
  const base = opts.baseMs ?? 500;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const wait = Math.min(8_000, base * 2 ** (i - 1)) + Math.floor(Math.random() * 100);
      if (i >= tries || !retryable(err) || Date.now() + wait > opts.deadline) throw err;
      await sleep(wait);
    }
  }
}

/** A short reason, with an RPC error code when there is one; URLs reduced to their origin. */
export function why(err: unknown): string {
  const e = err as any;
  for (let c = e, i = 0; c && i < 8; c = c.cause, i++) {
    // viem's HTTP error message carries the URL and the request body: only its status is shown.
    if (c?.name === "HttpRequestError") return c.status ? `HTTP ${c.status}` : "HTTP request failed";
    const code = Number(c?.code);
    if (Number.isFinite(code) && code < 0 && code !== -1) {
      const detail = c?.details ?? c?.shortMessage ?? c?.message ?? "";
      return hideUrls(`RPC error ${code}${detail ? `: ${clip(detail, 120)}` : ""}`);
    }
  }
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError") return "timed out";
  if (typeof code === "string" && code) return `network error ${code}`;
  return hideUrls(clip(String(e?.shortMessage ?? e?.message ?? e), 160));
}

/** Runs fn over the items, at most `limit` at a time; the results in the items' order. The first failure stops the rest. */
async function inParallel<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let at = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && at < items.length) {
      const i = at++;
      try {
        out[i] = await fn(items[i]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const batches = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/**
 * Whether asking for a smaller block range may help: the answer was too large
 * or too slow, or the RPC refused the query. Providers word and number a "too
 * many results" differently, so any RPC error but the rate limit counts.
 */
export function mayBeTooMuch(err: unknown): boolean {
  for (let c = err as any, i = 0; c && i < 8; c = c.cause, i++) {
    if (c.name === "ResponseBodyTooLargeError" || c.name === "TimeoutError" || c.status === 413) return true;
    const code = Number(c.code);
    if (Number.isFinite(code) && code < -1) return code !== -32016 && !/rate limit|too many requests/i.test(String(c.details ?? c.message ?? ""));
  }
  return false;
}

/** Positions by id at one block, in one Multicall3 call. */
export async function positionsAt(client: PublicClient, core: Address, ids: bigint[], blockNumber: bigint) {
  const data = encodeFunctionData({
    abi: multicallAbi,
    functionName: "aggregate3",
    args: [ids.map((id) => ({ target: core, allowFailure: false, callData: encodeFunctionData({ abi: earnAbi, functionName: "getPosition", args: [id] }) }))],
  });
  const { data: out } = await client.call({ to: MULTICALL3, data, blockNumber });
  if (!out) throw new Error("Multicall3 answered nothing");
  const results = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: out });
  if (results.length !== ids.length) throw new Error(`Multicall3 answered ${results.length} of ${ids.length} positions`);
  return results.map((r) => decodeFunctionResult({ abi: earnAbi, functionName: "getPosition", data: r.returnData }));
}

/**
 * A large fixing while it settles (more than LOG_DUE due): drops every known
 * Open position with an OptionSettled log up to this check's block. A position
 * leaves Open only by settling, which emits that log, and only after its
 * expiry, so the logs since the oldest due expiry's block are all there is.
 * Then reads LOG_DUE of the ones left, spread over all of them: one that is
 * settled without its log means the node's logs are not whole, and the
 * positions themselves are read, all of them, before the logs are tried again.
 * Answers how many it read, or null when the positions have to be read again.
 */
async function followLogs(
  client: PublicClient,
  core: Address,
  p: ScanProgress,
  at: { number: bigint; asOf: number },
  read: <T>(fn: () => Promise<T>, retryable?: (err: unknown) => boolean, tries?: number) => Promise<T>,
  stage: (s: string) => void,
): Promise<number | null> {
  const dueNow = () => [...p.open].filter(([, expiry]) => expiry <= at.asOf);
  const due = dueNow();
  if (due.length <= LOG_DUE) {
    p.logsTo = null;
    return null;
  }
  // The logs were not whole or could not be had, and the positions are being read: that pass is finished first.
  if (p.recheck) return null;
  const oldest = due.reduce((a, [, expiry]) => Math.min(a, expiry), at.asOf);
  // A block is at least a second, so the expiry's block is no earlier than this.
  const back = BigInt(at.asOf - oldest + 120);
  const start = at.number > back ? at.number - back : 0n;
  let from = p.logsTo != null && p.logsTo >= start && p.logsTo <= at.number ? p.logsTo + 1n : start;
  if (at.number - from > LOG_BACK) {
    p.logsTo = null;
    return null;
  }
  let range = LOG_START;
  while (from <= at.number) {
    stage(`read the settlements up to block ${from - 1n} of ${at.number}`);
    const end = from + range - 1n < at.number ? from + range - 1n : at.number;
    let logs;
    try {
      logs = await read(
        () => client.getLogs({ address: core, event: settledEvent[0], fromBlock: from, toBlock: end }),
        (err) => isRetryableRead(err) && (end === from || !mayBeTooMuch(err)),
        3, // without the logs the positions are read, and that needs the time
      );
    } catch (err) {
      if (err instanceof OutOfTime || end === from || !mayBeTooMuch(err)) throw err;
      range = (end - from + 1n) / 2n;
      continue;
    }
    for (const l of logs) p.open.delete(BigInt(decodeEventLog({ abi: settledEvent, data: l.data, topics: l.topics }).args.id));
    p.logsTo = end;
    from = end + 1n;
    if (logs.length < LOG_FEW) range = range * 2n < LOG_CHUNK ? range * 2n : LOG_CHUNK;
  }
  const left = dueNow().map(([id]) => id).sort((a, b) => (a < b ? -1 : 1));
  // Few left: they are all read, as for a small fixing.
  if (left.length <= LOG_DUE) return null;
  const step = left.length / LOG_DUE;
  const sample = Array.from({ length: LOG_DUE }, (_, i) => left[Math.floor(i * step)]);
  stage("checked the settlement logs against the positions");
  const states = await inParallel(batches(sample, RECHECK_BATCH), RECHECK_PARALLEL, (ids) => read(() => positionsAt(client, core, ids, at.number)));
  if (states.flat().some((pos) => Number(pos.state) !== OPEN)) {
    p.logsTo = null;
    // A pass over the positions starts, with none of them read yet; the next runs go on with it.
    p.recheck = { to: 1n, asOf: at.asOf };
    return null;
  }
  return sample.length;
}

/**
 * One check, at one block: the known Open positions whose expiry has passed
 * are read again (they are the only ones that can have settled), then every
 * id not read before. Both keep their progress as they go, so a check that
 * runs out of time or fails part way loses nothing it read: the next one
 * starts where it stopped. Only a check that read everything says ok; one
 * that did not is a failed check, never a count of zero.
 */
export async function observe(cfg: Config, prev: AlertState, now: number, budgetMs = 40_000): Promise<Observation> {
  const core = cfg.core.toLowerCase();
  const deadline = Date.now() + budgetMs;
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  // Async, so that running out of time rejects this one read and not the ones already sent with it.
  const read = async <T>(fn: () => Promise<T>, retryable?: (err: unknown) => boolean, tries?: number) => {
    if (Date.now() >= deadline) throw new OutOfTime();
    return withRetry(fn, { deadline, retryable, tries });
  };
  let progress: ScanProgress | undefined;
  let next = 0n;
  let stage = "";
  try {
    const block = await read(() => client.getBlock({ blockTag: "latest" }));
    const old = now - Number(block.timestamp);
    if (old > STALE_BLOCK_SEC) throw new NodeBehind(`its newest block is ${fmtAge(old)} old`);
    const at = { address: cfg.core, abi: earnAbi, blockNumber: block.number! } as const;
    next = await read(() => client.readContract({ ...at, functionName: "nextPositionId" }));
    const p = knownProgress(prev, core, next);
    progress = p;
    const from = p.scannedTo;

    const asOf = Number(block.timestamp);
    const followed = await followLogs(client as PublicClient, cfg.core, p, { number: block.number!, asOf }, read, (s) => (stage = s)).catch((err) => {
      if (err instanceof OutOfTime) throw err;
      // The logs cannot be had: the positions themselves are read, over as many runs as it takes.
      p.recheck ??= { to: 1n, asOf };
      return null;
    });

    // Positions read Open before whose expiry has passed since: only these can
    // have settled. Those this pass already read after their expiry are not
    // read again until it is complete. None when the logs told it.
    const done = p.recheck;
    const due = followed != null ? [] : [...p.open]
      .filter(([id, expiry]) => expiry <= asOf && !(done && id < done.to && expiry <= done.asOf))
      .map(([id]) => id)
      .sort((a, b) => (a < b ? -1 : 1));
    // A few batches at a time: a fixing of 40,000 is 80 calls, too many one by
    // one for a run. They are recorded in order, up to the first that failed,
    // so that the mark below never passes a position that was not read.
    let reread = 0;
    for (const group of batches(batches(due, RECHECK_BATCH), RECHECK_PARALLEL)) {
      stage = `read ${reread} of ${due.length} positions past expiry again`;
      if (Date.now() >= deadline) throw new OutOfTime();
      const answers = await Promise.allSettled(group.map((ids) => read(() => positionsAt(client as PublicClient, cfg.core, ids, block.number!))));
      for (const [k, got] of answers.entries()) {
        if (got.status === "rejected") throw got.reason;
        const ids = group[k];
        got.value.forEach((pos, j) => {
          if (Number(pos.state) !== OPEN) p.open.delete(ids[j]);
        });
        // Every position past expiry below the last one read has now been read in this pass.
        const to = ids[ids.length - 1] + 1n;
        if (!p.recheck || to >= p.recheck.to) p.recheck = { to, asOf };
        reread += ids.length;
        stage = `read ${reread} of ${due.length} positions past expiry again`;
      }
    }

    let scanned = 0;
    while (p.scannedTo < next) {
      stage = `read up to id ${p.scannedTo - 1n} of ${next - 1n}`;
      const id = p.scannedTo;
      const want = next - id < PAGE ? next - id : PAGE;
      const page = await read(() => client.readContract({ ...at, functionName: "getPositions", args: [id, PAGE] }));
      if (BigInt(page.length) !== want) throw new Error(`getPositions(${id}) answered ${page.length} positions, not ${want}`);
      page.forEach((pos, i) => {
        if (Number(pos.state) === OPEN) p.open.set(id + BigInt(i), Number(pos.expiry));
      });
      p.scannedTo = id + want;
      scanned += page.length;
    }

    // The pass is complete: the next one reads every position past expiry again.
    p.recheck = null;
    const rows: PositionRow[] = [...p.open].map(([id, expiry]) => ({ id, expiry, state: OPEN }));
    return {
      ok: true,
      core,
      groups: overdueGroups(rows, now, cfg.afterSec),
      open: openGroups(rows),
      scanFrom: nextScanFrom(rows, next),
      block: block.number!,
      next,
      from,
      scanned,
      rechecked: followed ?? due.length,
      ...(followed != null ? { byLogs: true } : {}),
      progress: p,
    };
  } catch (err) {
    const where = progress && stage ? ` (incomplete: ${stage}; the next check goes on from there)` : "";
    return { ok: false, core, error: why(err) + where, ...(progress ? { progress } : {}) };
  }
}

/** What a settlement report starts from, and where it leaves what it read. */
export interface ReportHold {
  /** Ids known to belong to the fixing and to be settled. May be incomplete, or empty: the logs tell the rest. */
  known: number[];
  /** How many of it are still Open (only --report asks before all are settled). */
  open?: number;
  /** A block at which the positions were seen settled: a node behind it cannot have every log. */
  seenAt?: bigint;
  /** Where an earlier run stopped; set again when this one ends, finished or not. */
  progress?: ReportProgress;
  /** Set when this run got further than the one before. */
  moved?: boolean;
}

/**
 * Who settled the positions of one expiry. A position settles after its
 * expiry and emits one OptionSettled log, so the logs from the expiry's block
 * on are all there is to read: a log of an id that is not known to belong to
 * the fixing has its expiry read. The sender of a log's transaction says who
 * settled it (as web/scripts/expiry-report.mjs reads it): the keeper, the
 * position's writer, or another wallet; a log that says viaFallback was
 * settled at the owner's fallback price.
 *
 * What is counted is kept in hold.progress as it goes, whole blocks at a time,
 * so that a fixing too large for one run is read over several.
 */
export async function settlementReport(cfg: Config, expiry: number, hold: ReportHold, budgetMs = 60_000): Promise<SettlementReport> {
  const deadline = Date.now() + budgetMs;
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  // Async, so that running out of time rejects this one read and not the ones already sent with it.
  const read = async <T>(fn: () => Promise<T>, retryable?: (err: unknown) => boolean) => {
    if (Date.now() >= deadline) throw new OutOfTime();
    return withRetry(fn, { deadline, retryable });
  };
  const head = await read(() => client.getBlock({ blockTag: "latest" }));
  // A block is at least a second, so the expiry's block is no earlier than this.
  const since = BigInt(Math.max(0, Number(head.timestamp) - expiry + 120));
  const p: ReportProgress = hold.progress
    ? { ...hold.progress }
    : {
        from: String(head.number! > since ? head.number! - since : 0n),
        to: String(head.number!),
        keeper: 0,
        writer: 0,
        other: 0,
        fallback: 0,
        last: null,
        example: null,
        missing: [],
      };
  const start = p.from;
  const to = BigInt(p.to);
  const need = hold.seenAt != null && hold.seenAt > to && !hold.progress ? hold.seenAt : to;
  if (head.number! < need) throw new NodeBehind(`its newest block is ${head.number}, and ${need} was read before`);
  const missing = new Set(hold.progress ? hold.progress.missing : hold.known);
  const keepers = new Set(cfg.keepers.map((k) => k.toLowerCase()));

  /** Counts the logs of whole blocks: which are this fixing's, and who sent them. */
  const count = async (logs: { id: number; writer: string; viaFallback: boolean; tx: Hex; block: bigint }[]) => {
    const others = logs.filter((l) => !missing.has(l.id)).map((l) => BigInt(l.id));
    const answers = await inParallel(batches(others, RECHECK_BATCH), RECHECK_PARALLEL, (ids) => read(() => positionsAt(client as PublicClient, cfg.core, ids, head.number!)));
    const found = new Set(others.filter((_, i) => Number(answers[Math.floor(i / RECHECK_BATCH)][i % RECHECK_BATCH].expiry) === expiry).map(Number));
    const mine = logs.filter((l) => missing.has(l.id) || found.has(l.id));
    const txs = [...new Set(mine.map((l) => l.tx))];
    const sent = await inParallel(txs, TX_PARALLEL, (hash) => read(() => client.getTransaction({ hash })));
    const from = new Map(txs.map((tx, i) => [tx, sent[i].from.toLowerCase()]));
    // Nothing below can fail: a group is counted whole or not at all.
    const perTx = new Map<Hex, number>();
    for (const l of mine) {
      const sender = from.get(l.tx)!;
      if (l.viaFallback) p.fallback++;
      else if (keepers.has(sender)) p.keeper++;
      else if (sender === l.writer) p.writer++;
      else p.other++;
      missing.delete(l.id);
      perTx.set(l.tx, (perTx.get(l.tx) ?? 0) + 1);
      p.last = String(l.block);
    }
    for (const [tx, n] of perTx) {
      const keeper = keepers.has(from.get(tx)!);
      if (!p.example || Number(keeper) - Number(p.example.keeper) > 0 || (keeper === p.example.keeper && n > p.example.n)) p.example = { tx, n, keeper };
    }
  };

  try {
    let range = LOG_START;
    while (BigInt(p.from) <= to) {
      const from = BigInt(p.from);
      const end = from + range - 1n < to ? from + range - 1n : to;
      let raw;
      try {
        raw = await read(
          () => client.getLogs({ address: cfg.core, event: settledEvent[0], fromBlock: from, toBlock: end }),
          (err) => isRetryableRead(err) && (end === from || !mayBeTooMuch(err)),
        );
      } catch (err) {
        if (err instanceof OutOfTime || end === from || !mayBeTooMuch(err)) throw err;
        range = (end - from + 1n) / 2n;
        continue;
      }
      const seen = new Set<number>();
      const logs = raw
        .map((l) => {
          const a = decodeEventLog({ abi: settledEvent, data: l.data, topics: l.topics }).args;
          return { id: Number(a.id), writer: a.writer.toLowerCase(), viaFallback: a.viaFallback, tx: l.transactionHash!, block: l.blockNumber! };
        })
        .filter((l) => !seen.has(l.id) && seen.add(l.id))
        .sort((x, y) => Number(x.block - y.block));
      for (let i = 0; i < logs.length; ) {
        let j = i;
        const txs = new Set<Hex>();
        while (j < logs.length && (txs.size < REPORT_TXS || logs[j].block === logs[j - 1].block)) txs.add(logs[j++].tx);
        await count(logs.slice(i, j));
        p.from = String(logs[j - 1].block + 1n);
        i = j;
      }
      p.from = String(end + 1n);
      if (raw.length < LOG_FEW) range = range * 2n < LOG_CHUNK ? range * 2n : LOG_CHUNK;
    }
    const lastAt = p.last != null ? Number((await read(() => client.getBlock({ blockNumber: BigInt(p.last!) }))).timestamp) : null;
    const open = hold.open ?? 0;
    const { keeper, writer, other, fallback } = p;
    return { total: keeper + writer + other + fallback + missing.size + open, open, keeper, writer, other, fallback, unknown: missing.size, exampleTx: p.example?.tx ?? null, lastAt };
  } finally {
    p.missing = [...missing];
    hold.progress = p;
    hold.moved = p.from !== start;
  }
}

/** /api/health's JSON, which it also sends with a 503; a short reason when it cannot be had. */
export async function fetchHealth(url: string): Promise<{ json: any } | { error: string }> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" } });
    if (r.status === 429) return { error: "rate limited" };
    const json = await r.json().catch(() => null);
    if (!json?.checks) return { error: `HTTP ${r.status}` };
    return { json };
  } catch (err) {
    return { error: why(err) };
  }
}

// ------------------------------------------------------------------ delivery

export class DeliveryError extends Error {}

/** Discord's content limit; Slack and Telegram allow more. */
const DISCORD_MAX = 2000;
const TELEGRAM_MAX = 4096;

/** The values of a target never to print, as secretValues finds them in the env. */
export function targetSecrets(target: Target): string[] {
  return target.kind === "telegram"
    ? secretValues({ ALERT_TELEGRAM_BOT_TOKEN: target.token, ALERT_TELEGRAM_CHAT_ID: target.chatId })
    : secretValues({ ALERT_WEBHOOK_URL: target.url });
}

export function deliveryRequest(target: Target, text: string): { url: string; body: unknown } {
  switch (target.kind) {
    case "discord":
      // No @everyone or role pings from a text, whatever it holds.
      return { url: target.url, body: { content: text.slice(0, DISCORD_MAX), allowed_mentions: { parse: [] } } };
    case "slack":
      return { url: target.url, body: { text } };
    case "telegram":
      return {
        url: `${target.api}/bot${target.token}/sendMessage`,
        body: { chat_id: target.chatId, text: text.slice(0, TELEGRAM_MAX), disable_web_page_preview: true },
      };
  }
}

/**
 * Posts one message. A network error, a 429 or a 5xx is tried again (3 tries
 * in all, honouring a short Retry-After); any other answer fails at once. The
 * error says the kind and the HTTP status, never the URL or the token.
 */
export async function deliver(target: Target, text: string, opts: { tries?: number; timeoutMs?: number; secrets?: string[] } = {}): Promise<void> {
  const { url, body } = deliveryRequest(target, text);
  const tries = opts.tries ?? 3;
  const secrets = [...(opts.secrets ?? []), ...targetSecrets(target)];
  let last = "";
  for (let i = 1; i <= tries; i++) {
    let retryAfterMs = 1_000 * i;
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      const raw = await r.text().catch(() => "");
      if (r.ok) {
        if (target.kind !== "telegram") return;
        let ok = false;
        try {
          ok = JSON.parse(raw)?.ok === true;
        } catch {
          /* not JSON */
        }
        if (ok) return;
        throw new DeliveryError(`${target.kind} answered HTTP ${r.status} without ok: ${redact(clip(raw, 200), secrets)}`);
      }
      last = `${target.kind} answered HTTP ${r.status}${raw ? `: ${redact(clip(raw, 200), secrets)}` : ""}`;
      if (r.status !== 429 && r.status < 500) throw new DeliveryError(last);
      const ra = Number(r.headers.get("retry-after"));
      if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(10_000, ra * 1000);
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
      last = `${target.kind} not reached: ${redact(why(err), secrets)}`;
    }
    if (i < tries) await sleep(retryAfterMs);
  }
  throw new DeliveryError(last);
}

// ---------------------------------------------------------------------- main

export const TEST_MESSAGE =
  "Writ Earn alert test: Earn settlement messages will be posted here. The figures below are examples, not real.\n" +
  "If settlement stands still: Writ Earn: SETTLEMENT HAS NOT STARTED. 37 positions of the 2026-12-04 08:00 UTC fixing are unsettled 6 min after expiry, and none of them has settled. Keeper 0xFCCF… 0.0094 ETH · Pyth ok.\n" +
  "Once every position of a Friday fixing is settled: Writ Earn: all 226 positions of the 2026-12-04 08:00 UTC fixing are settled, the last one 6 min after expiry. Settled by the keeper 226, by their writer 0, by another wallet 0. Example: (a link to one settlement transaction)";

function summary(obs: Observation, prev: AlertState, now: number): string {
  if (!obs.ok) {
    const f = prev.failure;
    const streak = f ? ` · failing for ${fmtAge(now - f.since)} (${f.checks + 1} checks)` : "";
    return `chain read failed: ${obs.error}${streak}`;
  }
  const overdue = obs.groups.length ? obs.groups.map((g) => `${fmtExpiry(g.expiry)} ${g.count} (${fmtAge(now - g.expiry)})`).join("; ") : "none";
  const fresh = obs.scanned ? `${obs.scanned} new read (ids ${obs.from}-${obs.next - 1n})` : "no new ids";
  const open = (obs.open ?? []).reduce((n, g) => n + g.count, 0);
  return `block ${obs.block} · ${fresh} · ${obs.rechecked ?? 0} past expiry read again${obs.byLogs ? " (a sample; the rest by their logs)" : ""} · ${open} open of ${obs.next - 1n} · overdue: ${overdue}`;
}

function describe(events: AlertEvent[]): string {
  return events.map((e) => ("expiry" in e ? `${e.kind} ${fmtExpiry(e.expiry)}` : e.kind)).join(", ");
}

/** "2026-12-04T08:00Z" or unix seconds; null when it is neither. */
export function parseExpiry(raw: string | undefined): number | null {
  if (!raw) return null;
  // Unix seconds (not milliseconds), or an ISO time that names its zone: a
  // time without one would be read in the machine's own zone.
  if (/^\d+$/.test(raw)) {
    const t = Number(raw);
    return t > 0 && t < 1e11 ? t : null;
  }
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(raw)) return null;
  const t = Date.parse(raw) / 1000;
  return Number.isInteger(t) && t > 0 ? t : null;
}

const USAGE = "usage: node matcher/scripts/earn-settlement-alert.ts [--once] [--dry-run] [--send-test] [--report <expiry>] [--telegram-chats]";

export async function main(argv: string[], env: Record<string, string | undefined>, io: { askSecret?: (prompt: string) => Promise<string> } = {}): Promise<number> {
  const known = new Set(["--once", "--dry-run", "--send-test", "--help", "--report", "--telegram-chats"]);
  const flags = new Set<string>();
  let reportArg: string | undefined;
  let bad = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!known.has(a)) bad = true;
    flags.add(a);
    if (a === "--report") reportArg = argv[++i];
  }
  const secrets = secretValues(env);
  const out = (s: string) => console.log(redact(`earn-alert: ${s}`, secrets));
  const fail = (s: string) => console.error(redact(`earn-alert: ${s}`, secrets));

  if (flags.has("--help") || bad || (flags.has("--report") && parseExpiry(reportArg) == null)) {
    (flags.has("--help") ? console.log : console.error)(USAGE);
    return flags.has("--help") ? 0 : 2;
  }
  const dryRun = flags.has("--dry-run");

  if (flags.has("--telegram-chats")) return telegramChats(env, io.askSecret ?? askHidden);

  let cfg: Config;
  try {
    cfg = readConfig(env, { needTarget: !dryRun || flags.has("--send-test") });
  } catch (err) {
    fail(err instanceof ConfigError ? err.message : why(err));
    return 2;
  }

  // One expiry's report on demand. The state is only read: what the checks know
  // of the positions saves reading all of them; without it every one is read.
  if (flags.has("--report")) {
    const expiry = parseExpiry(reportArg)!;
    const now = Math.floor(Date.now() / 1000);
    const e: Extract<AlertEvent, { kind: "report" }> = { kind: "report", expiry, age: now - expiry, firstCount: null };
    out("reading the positions and their settlements; a large fixing takes several minutes");
    const { state } = readState(cfg.stateFile, cfg.core);
    const base = state.core === cfg.core.toLowerCase() ? state : emptyState(cfg.core);
    const known = fixingIds(base, String(expiry));
    const obs = await observe(cfg, base, now, REPORT_READ_MS);
    if (!obs.ok) {
      fail(`report NOT built: ${obs.error}`);
      return 1;
    }
    try {
      const open = new Set([...(obs.progress?.open ?? [])].filter(([, at]) => at === expiry).map(([id]) => Number(id)));
      e.report = await settlementReport(cfg, expiry, { known: known.filter((id) => !open.has(id)), open: open.size, seenAt: obs.block }, REPORT_READ_MS);
    } catch (err) {
      fail(`report NOT built: ${why(err)}`);
      return 1;
    }
    if (e.report.total === 0) {
      fail(`no position has the expiry ${fmtExpiry(expiry)}; nothing was sent`);
      return 1;
    }
    const text = reportLine(e, cfg.explorer);
    if (dryRun) {
      out(`--dry-run: would send via ${cfg.target?.kind ?? "(no ALERT_WEBHOOK_KIND set)"}:`);
      console.log(redact(text, secrets, { keepUrls: true }));
      return 0;
    }
    try {
      await deliver(cfg.target!, text, { secrets });
      out(`sent the ${fmtExpiry(expiry)} report via ${cfg.target!.kind}`);
      return 0;
    } catch (err) {
      fail(`report NOT sent: ${err instanceof DeliveryError ? err.message : why(err)}`);
      return 1;
    }
  }

  if (flags.has("--send-test")) {
    if (dryRun) {
      out(`--dry-run: would send a test message via ${cfg.target!.kind}:`);
      console.log(TEST_MESSAGE);
      return 0;
    }
    try {
      await deliver(cfg.target!, TEST_MESSAGE, { secrets });
      out(`sent a test message via ${cfg.target!.kind}`);
      return 0;
    } catch (err) {
      fail(`test message NOT sent: ${err instanceof DeliveryError ? err.message : why(err)}`);
      return 1;
    }
  }

  let release: (() => void) | null = null;
  if (!dryRun) {
    try {
      release = takeLock(cfg.stateFile);
    } catch (err) {
      fail(err instanceof ConfigError ? err.message : why(err));
      return 2;
    }
    if (!release) {
      out("another run is still in progress; this one does nothing");
      return 0;
    }
  }

  try {
    const runEnds = Date.now() + RUN_READ_MS;
    const now = Math.floor(Date.now() / 1000);
    const { state: prev, warning } = readState(cfg.stateFile, cfg.core);
    if (warning) fail(warning);
    const obs = await observe(cfg, prev, now, Math.min(40_000, RUN_READ_MS));
    const decided = decide(prev, obs, now, { afterSec: cfg.afterSec, repeatSec: cfg.repeatSec, report: cfg.report, stallSec: cfg.stallSec, slowSec: cfg.slowSec });
    const next = decided.next;
    let events = decided.events;
    (obs.ok ? out : fail)(summary(obs, prev.core === cfg.core.toLowerCase() ? prev : emptyState(cfg.core), now));

    // The capacity watch reads /api/health on every run; the answer also serves
    // as the message's keeper and Pyth context below.
    let health: { json: any } | { error: string } | null = null;
    if (cfg.capacity && cfg.healthUrl) {
      health = await fetchHealth(cfg.healthUrl);
      const prevCap = prev.core === cfg.core.toLowerCase() ? prev.capacity : null;
      const view = capacityView(health, prevCap != null || (prev.core === cfg.core.toLowerCase() && !!prev.capacitySamples?.length));
      const cap = decideCapacity(prevCap, view, now, { afterSec: cfg.afterSec, repeatSec: cfg.repeatSec });
      events = [...events, ...cap.events];
      next.capacity = cap.next;
      // The early warning: each side's room, how fast it fell, and when it runs out at that rate.
      const warn = cfg.capacityWarn ?? DEFAULT_CAPACITY_WARN;
      const levels = capacityLevels(health);
      const samples = nextSamples(prev.core === cfg.core.toLowerCase() ? prev.capacitySamples : [], levels, now, warn.rateSec);
      const rates = levels
        ? { put: capacityRate(samples, "put", now, levels.putBtc, warn.rateSec), call: capacityRate(samples, "call", now, levels.callUsdc, warn.rateSec) }
        : null;
      const low = decideCapacityLow(prev.core === cfg.core.toLowerCase() ? prev.capacityLow : null, levels, rates, view, now, { ...warn, afterSec: cfg.afterSec });
      events = [...events, ...low.events];
      next.capacitySamples = samples;
      next.capacityLow = low.next;
      const left = (side: "put" | "call") => {
        const r = rates?.[side];
        return !r || r.perHour == null ? "rate not known yet" : r.hours != null ? `~${fmtAge(Math.round(r.hours * 3600))} left` : "not falling";
      };
      if (levels) out(`capacity warning: puts ${roomText("put", levels.putBtc)} (${left("put")}), calls ${roomText("call", levels.callUsdc)} (${left("call")})${low.next ? `; low: ${Object.keys(low.next).join(", ")}` : ""}`);
      const said =
        "unsupported" in view
          ? "the desk does not report it"
          : view.known
            ? `put ${view.put}, call ${view.call}; room ${amount(view.roomBtc, 4)} BTC, ${amount(view.roomUsdc, 2)} USDC`
            : `unknown (${view.reason})`;
      out(`capacity: ${said}`);
    }

    // A fixing that is all settled: who settled it, read now. A read that fails
    // or runs out of time leaves the rest of the report to the next run (its
    // watch and late alert are kept, with what was counted); after REPORT_TRIES
    // runs in a row that got no further it goes out saying the details could
    // not be read. --dry-run only shows what it would send.
    const base = prev.core === cfg.core.toLowerCase() ? prev : emptyState(cfg.core);
    const postponed = new Set<AlertEvent>();
    for (const e of events) {
      if (e.kind !== "report") continue;
      const key = String(e.expiry);
      const w = base.watch?.[key];
      const hold: ReportHold = { known: w?.progress ? [] : fixingIds(base, key), progress: w?.progress, ...(obs.ok ? { seenAt: obs.block } : {}) };
      try {
        e.report = await settlementReport(cfg, e.expiry, hold, Math.max(0, runEnds - Date.now()));
      } catch (err) {
        const tries = hold.moved ? 0 : (w?.reportTries ?? 0) + 1;
        if (!dryRun && tries < REPORT_TRIES) {
          postponed.add(e);
          next.watch[key] = {
            minId: w?.minId ?? "1",
            open: 0,
            doneAt: w?.doneAt ?? now,
            ...(hold.progress ? { progress: hold.progress } : hold.known.length ? { ids: hold.known } : {}),
            ...(tries ? { reportTries: tries } : {}),
          };
          if (base.expiries[key]) next.expiries[key] = base.expiries[key];
          const p = hold.progress;
          fail(`the ${fmtExpiry(e.expiry)} report ${tries ? `waits for the next run (${tries} of ${REPORT_TRIES})` : `goes on with the next run (read below block ${p!.from}, up to ${p!.to})`}: ${why(err)}`);
        } else {
          e.report = { error: why(err) };
          fail(`the ${fmtExpiry(e.expiry)} report could not read who settled it: ${why(err)}`);
        }
      }
    }
    if (postponed.size) events = events.filter((e) => !postponed.has(e));

    if (!events.length) {
      if (dryRun) out("--dry-run: nothing to send" + (obs.ok && obs.groups.length ? " (already alerted, no change and no repeat due)" : ""));
      else writeState(cfg.stateFile, next);
      if (!dryRun && obs.ok) await heartbeat(cfg);
      // A failed read is recorded and becomes its own notice after ALERT_AFTER_MIN;
      // exiting 0 meanwhile keeps a scheduler's failure notice for real failures.
      return dryRun && !obs.ok ? 1 : 0;
    }

    let context: string | null = null;
    if (cfg.healthUrl && events.some(wantsContext)) {
      const h = health ?? (await fetchHealth(cfg.healthUrl));
      const u = new URL(cfg.healthUrl);
      const shown = u.origin + u.pathname.replace(/^\/$/, "");
      const part = "json" in h ? healthContext(h.json, { withOverdue: !obs.ok }) : `health unavailable (${h.error})`;
      context = `${part ?? "health says nothing on settlement"}. ${shown}`;
    }
    const text = formatMessage(events, context, cfg.explorer);

    if (dryRun) {
      out(`--dry-run: would send via ${cfg.target?.kind ?? "(no ALERT_WEBHOOK_KIND set)"} (${describe(events)}):`);
      console.log(redact(text, secrets, { keepUrls: true }));
      return obs.ok ? 0 : 1;
    }
    try {
      await deliver(cfg.target!, text, { secrets });
    } catch (err) {
      fail(`alert NOT sent (${describe(events)}): ${err instanceof DeliveryError ? err.message : why(err)}; the state is unchanged, so the next run tries again`);
      return 1;
    }
    out(`sent via ${cfg.target!.kind} (${describe(events)})`);
    try {
      writeState(cfg.stateFile, next);
    } catch (err) {
      fail(`sent, but the state could not be saved (${why(err)}): the next run may send it again`);
      return 1;
    }
    if (obs.ok) await heartbeat(cfg);
    return 0;
  } finally {
    release?.();
  }
}

/** Reads one line from the terminal without echoing it. */
async function askHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new ConfigError("no terminal to ask in: set ALERT_TELEGRAM_BOT_TOKEN instead");
  const { createInterface } = await import("node:readline");
  const { Writable } = await import("node:stream");
  let muted = false;
  const output = new Writable({
    write(chunk, enc, cb) {
      if (!muted) process.stdout.write(chunk, enc as BufferEncoding);
      cb();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((done) => {
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      done(answer.trim());
    });
    muted = true;
  });
}

/**
 * The bot token inside a pasted or copied text: digits, a colon, then the
 * secret part. Invisible formatting characters that chat apps add on copy are
 * dropped first, so a whole copied message line works too. null when none.
 */
export function findToken(raw: string): string | null {
  const clean = String(raw).replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "");
  const m = clean.match(/(?<!\d)\d{5,}:[A-Za-z0-9_-]{30,}/);
  return m ? m[0] : null;
}

/**
 * The chats the bot has seen lately (Telegram keeps updates for 24 h), to find
 * ALERT_TELEGRAM_CHAT_ID. Sends nothing; prints the chat ids, never the token.
 */
export async function telegramChats(env: Record<string, string | undefined>, ask: (prompt: string) => Promise<string>): Promise<number> {
  let raw = env.ALERT_TELEGRAM_BOT_TOKEN ?? "";
  try {
    if (!raw.trim()) raw = await ask("Telegram bot token (not shown as you type or paste): ");
  } catch (err) {
    console.error(`earn-alert: ${err instanceof ConfigError ? err.message : why(err)}`);
    return 2;
  }
  const token = findToken(raw);
  if (!token) {
    console.error(
      raw.trim()
        ? `earn-alert: no bot token in what arrived (${raw.trim().length} characters). A token is digits, a colon, then about 35 letters, digits, - or _.`
        : "earn-alert: nothing arrived: paste the token (Cmd+V), then press Enter",
    );
    return 2;
  }
  const secrets = secretValues({ ALERT_TELEGRAM_BOT_TOKEN: token });
  const say = (s: string) => console.log(redact(s, secrets));
  const api = (env.ALERT_TELEGRAM_API_URL || TELEGRAM_API).replace(/\/$/, "");
  const call = async (method: string) => {
    const r = await fetch(`${api}/bot${token}/${method}`, { signal: AbortSignal.timeout(10_000) });
    const body = (await r.json().catch(() => null)) as any;
    if (!r.ok || body?.ok !== true) throw new Error(`${method} answered HTTP ${r.status}${body?.description ? `: ${clip(String(body.description), 160)}` : ""}`);
    return body.result;
  };
  try {
    const me = await call("getMe");
    say(`bot @${me.username}`);
    const updates = (await call("getUpdates")) as any[];
    const chats = new Map<string, { type: string; title: string }>();
    const dead = new Set<string>();
    for (const u of updates) {
      for (const k of ["message", "edited_message", "channel_post", "my_chat_member", "chat_member"]) {
        const c = u?.[k]?.chat;
        if (c?.id != null && !dead.has(String(c.id))) chats.set(String(c.id), { type: String(c.type ?? "?"), title: String(c.title ?? c.username ?? c.first_name ?? "") });
        // A group upgraded to a supergroup gets a new id; the old one stops working.
        const moved = u?.[k]?.migrate_to_chat_id;
        if (moved != null && c?.id != null) {
          dead.add(String(c.id));
          chats.delete(String(c.id));
          chats.set(String(moved), { type: "supergroup", title: String(c.title ?? "") });
        }
      }
    }
    if (!chats.size) {
      say(`no chats yet. In the group, send /start@${me.username} (or any message that mentions the bot), then run this again within 24 h.`);
      return 1;
    }
    say("chats the bot has seen (use the group's id as ALERT_TELEGRAM_CHAT_ID):");
    for (const [id, c] of chats) say(`  ${id}  ${c.type}  ${c.title}`);
    return 0;
  } catch (err) {
    console.error(redact(`earn-alert: ${err instanceof Error ? err.message : why(err)}`, secrets));
    return 1;
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      // Not expected; never print the raw error, which could carry a URL.
      console.error(`earn-alert: unexpected error: ${redact(why(err), secretValues(process.env))}`);
      process.exitCode = 1;
    },
  );
}
