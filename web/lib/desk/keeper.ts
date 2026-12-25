/**
 * The keeper: settles every position whose expiry has passed.
 *
 * Settlement is permissionless and only ever uses the price Pyth published at
 * expiry, so it does not matter who runs this or when. It matters that someone
 * does, and soon: Hermes keeps about two months of history, and an update stops
 * verifying once the guardian set that signed it is rotated out. The first
 * deployment's only position sat unsettled long enough to lose its proof.
 *
 * Positions sharing an expiry settle in one settleMany call against one update.
 */

import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  WaitForTransactionReceiptTimeoutError,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { coreAbi, oracleErrorsAbi, PositionState, settleAbi } from "../abi";
import { giwaSepolia } from "../chain";
import { publicClient, rpcFetchOptions } from "./client";
import { deskConfig, resolveKeeperKey } from "./config";
import { fetchSettlementUpdate } from "./hermes";
import { failure, NoEndpointFree } from "./readPool";
import { errorLine, Nonces, rpcTransport, rpcUrls, sendNext } from "./rpcFallback";

/** Pyth publishes the expiry tick within a second or two; allow a little more. */
const GRACE_SEC = 60;
/** Positions per read, and what a node that refuses that many is asked for instead. */
const PAGE = 1_000n;
const SHORT_PAGE = 200n;
/** Pages read at the same time. Four at once ran into GIWA's public rate limit near the end of a full scan. */
const PAGES_AT_ONCE = 2;
/** A page an endpoint refuses (a rate limit, a timeout) is asked for again after each of these. */
let pageWaitsMs = [1_000, 2_000, 5_000];
/** The newest ids are read again by every scan (scanOpen). */
const REREAD_TAIL = 1_000n;
/** A scan from id 1 this often, whatever is known; the first scan of a process always is one. */
const FULL_SCAN_EVERY_MS = 6 * 3_600_000;
/** One that failed is tried again after this long; until then scans go on from what is known. */
const FULL_SCAN_RETRY_MS = 30 * 60_000;
/** A position seen settled is read once more, this much later, before it is dropped for good (Known.closing). */
const CONFIRM_MS = 60_000;
/** On its first read, a settled position whose expiry is no older than this may have settled just now. */
const JUST_EXPIRED_SEC = 3_600;
/** How long a run waits for the receipt of a transaction it sent. */
const RECEIPT_WAIT_MS = 30_000;
/**
 * Positions per settleMany: about 3M gas. One transaction may use 16.7M on
 * GIWA, which about 560 positions reach (simulated on the live core).
 */
export const BATCH = 100;

/** The keeper's endpoints: RPC_URL, then a fallback for when it refuses (rpcFallback.ts). */
const rpcEndpoints = rpcUrls(deskConfig.rpcUrl, process.env.RPC_FALLBACK_URL);
/** The keeper key's nonces across this process's sends (rpcFallback.ts Nonces). */
const keeperNonces = new Nonces();
const keeperClient = createPublicClient({
  chain: giwaSepolia,
  transport: rpcTransport(rpcEndpoints, { timeout: 8_000, fetchOptions: rpcFetchOptions }),
});

export interface DueGroup {
  expiry: number;
  ids: bigint[];
}

export interface KeeperReport {
  now: number;
  keeper: `0x${string}` | null;
  dryRun: boolean;
  scanned: number;
  due: { expiry: number; ids: string[] }[];
  settled: { expiry: number; ids: string[]; tx: `0x${string}` }[];
  failed: { expiry: number; ids: string[]; error: string }[];
  /** Set when another run was still going: this call sent nothing. */
  skipped?: string;
}

/** The last run that sent (or tried to send), for /api/health. */
export interface KeeperRun {
  at: number;
  finishedAt: number | null;
  settled: number;
  failed: number;
  error: string | null;
}

/**
 * One sending run at a time in this process. A scheduled call every few
 * minutes can overlap a slow run (or a manual call), and two runs would both
 * find the same positions due and send twice from one key. Simulating first
 * already stops a settle the chain has seen; this also covers the seconds
 * before it has.
 */
let running: Promise<KeeperReport> | null = null;
let lastRun: KeeperRun | null = null;

export const keeperLastRun = () => lastRun;

/**
 * Every open position as one scan of the chain found it: all of them, not only
 * those due when it ran, so a later reader can judge a later cutoff from it.
 */
export interface OpenScan {
  /** Wall-clock ms, never later than the chain time of `block`. Age is measured from here. */
  startedAt: number;
  finishedAt: number;
  /** The head when the scan began; its pages are read over the following seconds. */
  block: bigint;
  blockTime: number;
  scanned: number;
  open: { id: bigint; expiry: number }[];
  /** A position written after the scan began expires at least this many seconds after that (minTenor, less a margin). */
  leadSec: number;
  /** Whose client read it: the keeper's endpoints, or the read pool (no metered endpoint at budget 0). */
  by: "keeper" | "reads";
}

let lastScan: OpenScan | null = null;
let lastScanError: { at: number; error: string } | null = null;
let inFlight: { startedAt: number; by: OpenScan["by"]; promise: Promise<OpenScan> } | null = null;

/**
 * What the scans so far have settled about the book, so that a scan reads what
 * can have changed and not every position ever written. Two facts of
 * WritOptions make that complete: ids only grow, and a position changes state
 * only by settling, which reverts before its expiry. So a position seen open
 * needs no second look until it expires, and one seen settled needs none ever.
 */
interface Known {
  /** Every id below this one has been read. */
  to: bigint;
  /** id -> expiry of the positions open at their last read. */
  open: Map<bigint, number>;
  /**
   * id -> when (ms) it was first seen settled. A block the Flashblocks endpoint
   * showed early can still be replaced, and the settlement in it with it: only a
   * second look, CONFIRM_MS later, settles the matter. Not open meanwhile.
   */
  closing: Map<bigint, number>;
  /** When the last scan from id 1 began (ms). */
  fullAt: number;
}
let known: Known | null = null;
/** When a scan from id 1 last failed although one from `known` was possible (ms). */
let fullFailedAt = -Infinity;

type Page = readonly { state: number; expiry: bigint }[];

/** The endpoint did not answer for now, rather than answering no. */
const busy = (err: unknown) =>
  failure(err) !== "final" || (err instanceof BaseError && !!err.walk((e) => e instanceof NoEndpointFree));

/**
 * One page. An endpoint that refuses for now is given a moment and asked again,
 * so one rate limit does not throw a whole scan away; a node that will not
 * answer a page this long gets it in shorter ones.
 */
async function readPage(client: PublicClient, from: bigint, count: bigint): Promise<Page> {
  const read = async (at: bigint, size: bigint): Promise<Page> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.readContract({
          abi: coreAbi,
          address: deskConfig.coreAddress,
          functionName: "getPositions",
          args: [at, size],
        });
      } catch (err) {
        if (!busy(err) || attempt >= pageWaitsMs.length) throw err;
        await new Promise((r) => setTimeout(r, pageWaitsMs[attempt]));
      }
    }
  };
  try {
    return await read(from, count);
  } catch (err) {
    if (count <= SHORT_PAGE || busy(err)) throw err;
    const rows: { state: number; expiry: bigint }[] = [];
    for (let at = from; at < from + count; at += SHORT_PAGE) {
      const left = from + count - at;
      const size = left < SHORT_PAGE ? left : SHORT_PAGE;
      const part = await read(at, size);
      rows.push(...part);
      if (BigInt(part.length) < size) break;
    }
    return rows;
  }
}

/** A scan from what is known, or from id 1 when nothing is or that is due again. */
async function scanOpen(client: PublicClient, by: OpenScan["by"]): Promise<OpenScan> {
  const now = Date.now();
  if (known && now - known.fullAt >= FULL_SCAN_EVERY_MS && now - fullFailedAt >= FULL_SCAN_RETRY_MS) {
    try {
      return await scanFrom(null, client, by);
    } catch (err) {
      // It asks for every page; what is due may need only a few of them.
      fullFailedAt = Date.now();
      console.error(`[keeper] the scan from id 1 failed, going on from what is known: ${errorLine(err)}`);
    }
  }
  return scanFrom(known, client, by);
}

/**
 * Seconds a scan's own start gives a later reader: minTenor, less two minutes
 * for a node that did not have the newest positions yet. No more than 18
 * minutes, whatever minTenor becomes, and none when it cannot be read.
 */
const leadOf = (minTenor: number) => Math.min(Math.max(minTenor - 120, 0), 18 * 60);

async function scanFrom(base: Known | null, client: PublicClient, by: OpenScan["by"]): Promise<OpenScan> {
  const wallStart = Date.now();
  const core = { abi: coreAbi, address: deskConfig.coreAddress } as const;
  const [head, next, minTenor] = await Promise.all([
    client.getBlock(),
    client.readContract({ ...core, functionName: "nextPositionId" }),
    client.readContract({ ...core, functionName: "minTenor" }).then(Number, () => 0),
  ]);
  const headTime = Number(head.timestamp);
  /** Open when this scan began, whether it builds on that or not; a run may settle some of them meanwhile. */
  const wasOpen = new Set(known?.open.keys());

  // Page starts, on a fixed grid. From id 1 without a base; else every page
  // from the last REREAD_TAIL ids on (a block the Flashblocks endpoint showed
  // early can still be replaced, and its ids given out again), the pages of
  // known open positions that have expired since, and those of positions seen
  // settled long enough ago for the second look.
  const pageOf = (id: bigint) => ((id - 1n) / PAGE) * PAGE + 1n;
  const tail = base && base.to > REREAD_TAIL ? base.to - REREAD_TAIL : 1n;
  const starts = new Set<bigint>();
  if (base) for (const [id, expiry] of base.open) if (expiry <= headTime) starts.add(pageOf(id));
  const confirmable = (seen: number) => wallStart - seen >= CONFIRM_MS;
  if (base) for (const [id, seen] of base.closing) if (confirmable(seen)) starts.add(pageOf(id));
  for (let from = pageOf(tail); from < next; from += PAGE) starts.add(from);

  const open = new Map(base?.open);
  const closing = new Map(known?.closing);
  /** Where the read book ends. A node behind the one that answered nextPositionId ends its page early. */
  let to = next;
  const queue = [...starts].sort((a, b) => (a < b ? -1 : 1));
  const worker = async () => {
    for (let from = queue.shift(); from !== undefined; from = queue.shift()) {
      const count = next - from < PAGE ? next - from : PAGE;
      const page = await readPage(client, from, count).catch((err: unknown) => {
        queue.length = 0; // the scan has failed: the other reader stops too
        throw err;
      });
      for (let i = 0; i < page.length; i++) {
        const id = from + BigInt(i);
        const expiry = Number(page[i].expiry);
        if (page[i].state === PositionState.Open) {
          open.set(id, expiry);
          closing.delete(id);
          continue;
        }
        open.delete(id);
        const seen = closing.get(id);
        const firstRead = !base || id >= base.to;
        if (seen !== undefined) {
          if (confirmable(seen)) closing.delete(id);
        } else if (wasOpen.has(id) || (firstRead && expiry > headTime - JUST_EXPIRED_SEC)) closing.set(id, Date.now());
      }
      const end = from + BigInt(page.length);
      if (end < from + count && end < to) to = end;
    }
  };
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, worker));
  // Ids from there on are not known: the next scan reads them again.
  if (to < next) for (const m of [open, closing]) for (const id of [...m.keys()]) if (id >= to) m.delete(id);

  const finished: Known = { to, open, closing, fullAt: base ? base.fullAt : wallStart };
  // Two scans can overlap; the one that read further is the better base.
  if (!known || finished.to >= known.to) known = finished;
  return {
    startedAt: Math.min(wallStart, headTime * 1000),
    finishedAt: Date.now(),
    block: head.number,
    blockTime: headTime,
    scanned: Number(to - 1n),
    open: [...open].map(([id, expiry]) => ({ id, expiry })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    leadSec: leadOf(minTenor),
    by,
  };
}

/** Starts a scan that later callers can join; whichever finishes with the newest start is kept. */
function startScan(client: PublicClient, by: OpenScan["by"]): Promise<OpenScan> {
  const promise: Promise<OpenScan> = scanOpen(client, by)
    .then(
      (scan) => {
        if (!lastScan || scan.startedAt >= lastScan.startedAt) lastScan = scan;
        return scan;
      },
      (err: unknown) => {
        lastScanError = { at: Date.now(), error: errorLine(err) };
        throw err;
      },
    )
    .finally(() => {
      if (inFlight?.promise === promise) inFlight = null;
    });
  inFlight = { startedAt: Date.now(), by, promise };
  return promise;
}

/** The open positions due at `cutoff` (unix s): expiry at least GRACE_SEC before it, by expiry. */
function dueAt(scan: OpenScan, cutoff: number): DueGroup[] {
  const byExpiry = new Map<number, bigint[]>();
  for (const p of scan.open) {
    if (p.expiry + GRACE_SEC > cutoff) continue;
    const ids = byExpiry.get(p.expiry) ?? [];
    ids.push(p.id);
    byExpiry.set(p.expiry, ids);
  }
  return [...byExpiry.entries()].sort(([a], [b]) => a - b).map(([expiry, ids]) => ({ expiry, ids }));
}

/**
 * For the keeper's sending run: always a new scan, on the keeper's endpoints,
 * never a kept or joined one. Readers that come while it runs join it.
 */
export async function findDue(now?: number): Promise<{ scanned: number; groups: DueGroup[] }> {
  const scan = await startScan(keeperClient as PublicClient, "keeper");
  // Judged when the scan is done, not when it began: what expired meanwhile is due too.
  return { scanned: scan.scanned, groups: dueAt(scan, now ?? Math.floor(Date.now() / 1000)) };
}

/**
 * How old a scan may be and still answer "what is due at `cutoff`" without
 * missing a position. A position written after the scan began is not in it,
 * but its expiry is at least minTenor after its writing (WritOptions), so
 * more than `leadSec` after the scan began. It can be due at `cutoff` only if
 * the scan began more than (now - cutoff) + GRACE_SEC + leadSec ago. Positions
 * someone else settled since the scan still read as open, until the next one.
 */
export const maxScanAgeMs = (nowMs: number, cutoff: number, leadSec = 0) => (nowMs / 1000 - cutoff + GRACE_SEC + leadSec) * 1000;

/**
 * Past the age it could have without `leadSec`, a scan is still used for this
 * many times as long as it took. One that takes a minute (after a restart, or
 * while thousands of positions wait) would be too old for "due now" as soon as
 * it is done, and the next reader would start the same one again.
 */
const REUSE_FACTOR = 5;

/** How long a reader waits for a scan. */
const READER_WAIT_MS = 10_000;

/** `p`'s value, or null when it takes longer than `ms`; `p` itself goes on. */
function inTime<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export interface DueView {
  /** Null when unknown: no scan young enough, and a new one failed. Never an empty answer then. */
  groups: DueGroup[] | null;
  /** Where the answer came from: a kept scan, one already running, or one started for this call. */
  source: "kept" | "joined" | "started" | null;
  /** The oldest scan this cutoff can use (maxScanAgeMs). */
  maxAgeSec: number;
  error: string | null;
  scan: ReturnType<typeof scanStatus>;
}

/**
 * Due positions for readers (/api/health, /api/beta/status, keeper dry runs).
 * Uses the newest scan when it is young enough for `cutoff`; otherwise joins
 * the one running, or starts one on the read pool, shared by every caller
 * that comes meanwhile. Readers never start a scan on the keeper's endpoints,
 * and never wait for one longer than `waitMs`: after a restart the first scan
 * reads the whole book, and until it is done the answer is unknown.
 */
export async function recentDue(cutoff: number, waitMs = READER_WAIT_MS): Promise<DueView> {
  const age = (s: OpenScan) => Date.now() - s.startedAt;
  /** Misses no position due at the cutoff. */
  const complete = (s: OpenScan | null): s is OpenScan => !!s && age(s) <= maxScanAgeMs(Date.now(), cutoff, s.leadSec);
  /** And no new scan is worth waiting for. */
  const young = (s: OpenScan | null): s is OpenScan =>
    complete(s) && age(s) <= Math.max(maxScanAgeMs(Date.now(), cutoff), REUSE_FACTOR * (s.finishedAt - s.startedAt));
  const maxAgeSec = Math.round(maxScanAgeMs(Date.now(), cutoff, lastScan?.leadSec) / 1000);
  const view = (groups: DueGroup[] | null, source: DueView["source"], error: string | null): DueView => ({
    groups,
    source,
    maxAgeSec,
    error,
    scan: scanStatus(),
  });
  if (young(lastScan)) return view(dueAt(lastScan, cutoff), "kept", null);
  const source = inFlight ? "joined" : "started";
  try {
    const scan = await inTime(inFlight?.promise ?? startScan(publicClient, "reads"), waitMs);
    if (scan && complete(scan)) return view(dueAt(scan, cutoff), source, null);
    if (complete(lastScan)) return view(dueAt(lastScan, cutoff), "kept", null);
    return view(null, source, scan ? "newest scan is too old for this cutoff" : "the first scan of the positions is still running");
  } catch (err) {
    // The one before it still names every position due by then; the failure shows in scanStatus.
    if (complete(lastScan)) return view(dueAt(lastScan, cutoff), "kept", null);
    return view(null, source, errorLine(err));
  }
}

/** The newest scan, the one running and the last failure, for /api/health. */
export function scanStatus() {
  const now = Date.now();
  return {
    last: lastScan
      ? {
          block: lastScan.block.toString(),
          blockTime: new Date(lastScan.blockTime * 1000).toISOString(),
          startedAt: new Date(lastScan.startedAt).toISOString(),
          finishedAt: new Date(lastScan.finishedAt).toISOString(),
          ageSec: Math.round((now - lastScan.startedAt) / 1000),
          tookSec: Math.round((lastScan.finishedAt - lastScan.startedAt) / 1000),
          scanned: lastScan.scanned,
          open: lastScan.open.length,
          by: lastScan.by,
        }
      : null,
    running: inFlight ? { since: new Date(inFlight.startedAt).toISOString(), by: inFlight.by } : null,
    lastError: lastScanError ? { at: new Date(lastScanError.at).toISOString(), error: lastScanError.error } : null,
  };
}

/** Positions a run has just settled, or found settled: none is overdue now, and a later scan makes sure of it. */
function forget(ids: readonly bigint[]) {
  const gone = new Set(ids);
  for (const id of ids) if (known?.open.delete(id)) known.closing.set(id, Date.now());
  if (lastScan) lastScan = { ...lastScan, open: lastScan.open.filter((p) => !gone.has(p.id)) };
}

/** Tests only: forget kept scans, and wait this long before asking for a refused page again. */
export function _resetScans(waitsMs = pageWaitsMs) {
  pageWaitsMs = waitsMs;
  lastScan = null;
  lastScanError = null;
  inFlight = null;
  known = null;
  fullFailedAt = -Infinity;
}

export async function runKeeper({ dryRun = false } = {}): Promise<KeeperReport> {
  const sending = !dryRun && !!resolveKeeperKey();
  if (!sending) return settleDue({ dryRun });
  if (running) {
    return {
      now: Math.floor(Date.now() / 1000),
      keeper: null,
      dryRun: false,
      scanned: 0,
      due: [],
      settled: [],
      failed: [],
      skipped: "another keeper run is still in progress",
    };
  }
  const run: KeeperRun = { at: Date.now(), finishedAt: null, settled: 0, failed: 0, error: null };
  lastRun = run;
  running = settleDue({ dryRun: false });
  try {
    const report = await running;
    run.settled = report.settled.reduce((n, s) => n + s.ids.length, 0);
    run.failed = report.failed.reduce((n, f) => n + f.ids.length, 0);
    return report;
  } catch (err) {
    run.error = errorLine(err);
    throw err;
  } finally {
    run.finishedAt = Date.now();
    running = null;
  }
}

/** A dry run's due list from recentDue; unknown is an error, never an empty list. */
async function dryDue(now: number): Promise<{ scanned: number; groups: DueGroup[] }> {
  const view = await recentDue(now);
  if (!view.groups) throw new Error(`no positions scan: ${view.error}`);
  return { scanned: view.scan.last?.scanned ?? 0, groups: view.groups };
}

async function settleDue({ dryRun }: { dryRun: boolean }): Promise<KeeperReport> {
  const now = Math.floor(Date.now() / 1000);
  const key = resolveKeeperKey();
  const account = key ? privateKeyToAccount(key) : null;
  // Only a sending run scans on the keeper's endpoints; a dry run sends nothing and reads as readers do.
  const { scanned, groups } = dryRun || !account ? await dryDue(now) : await findDue();

  const report: KeeperReport = {
    now,
    keeper: account?.address ?? null,
    dryRun: dryRun || !account,
    scanned,
    due: groups.map((g) => ({ expiry: g.expiry, ids: g.ids.map(String) })),
    settled: [],
    failed: [],
  };
  if (report.dryRun || !account) return report;

  const wallet = createWalletClient({
    account,
    chain: giwaSepolia,
    transport: rpcTransport(rpcEndpoints, { timeout: 15_000, fetchOptions: rpcFetchOptions }),
  });

  for (const group of groups) {
    const fail = (ids: readonly bigint[], err: unknown) =>
      report.failed.push({ expiry: group.expiry, ids: ids.map(String), error: [revertName(err), errorLine(err)].filter(Boolean).join(": ") });
    let oracleData: `0x${string}`;
    try {
      const updates = await fetchSettlementUpdate(group.expiry);
      oracleData = encodeAbiParameters([{ type: "bytes[]" }], [updates]);
    } catch (err) {
      fail(group.ids, err);
      continue;
    }

    for (let i = 0; i < group.ids.length; i += BATCH) {
      const listed = group.ids.slice(i, i + BATCH);
      // One settled position reverts the whole batch, anyone may settle, and
      // the scan can be minutes old by the time its last batch goes out.
      const ids = await stillOpen(listed, group.expiry);
      if (ids.length < listed.length) forget(listed.filter((id) => !ids.includes(id)));
      if (ids.length === 0) continue;
      try {
        // Simulate first: a revert here costs nothing and says why.
        await keeperClient.simulateContract({
          account,
          abi: settleAbi,
          address: deskConfig.coreAddress,
          functionName: "settleMany",
          args: [ids, oracleData],
        });
      } catch (err) {
        // The oracle refused this expiry's price: it refuses it for every batch.
        if (oracleRefusal(err)) {
          fail(group.ids.slice(i), err);
          break;
        }
        fail(ids, err);
        continue;
      }
      try {
        // Signed once: a lost answer and a resend through the fallback stay one
        // transaction. Its nonce follows the last one this process sent, even
        // when the node has not counted that one yet.
        const tx = await sendNext(wallet, keeperClient, keeperNonces, {
          to: deskConfig.coreAddress,
          data: encodeFunctionData({ abi: coreAbi, functionName: "settleMany", args: [ids, oracleData] }),
        });
        const receipt = await receiptOf(tx);
        if (receipt.status !== "success") throw new Error(`settleMany reverted in ${tx}`);
        report.settled.push({ expiry: group.expiry, ids: ids.map(String), tx });
        forget(ids);
      } catch (err) {
        fail(ids, err);
        // No receipt, on a chain with a block a second: the transaction was
        // most likely dropped, and everything sent after it would wait behind
        // its nonce. End the run; the next one takes its nonce from the node
        // again and starts from what is still open.
        if (err instanceof NoReceipt) {
          keeperNonces.forget();
          return report;
        }
      }
    }
  }
  return report;
}

/** The errors of the oracle adapter, which speak about the price and not about a position. */
const ORACLE_ERRORS = new Set<string>(oracleErrorsAbi.filter((e) => e.type === "error").map((e) => e.name));
const oracleRefusal = (err: unknown) => ORACLE_ERRORS.has(revertName(err));

/** The contract error a simulation reverted with; empty when it was something else. */
function revertName(err: unknown): string {
  const revert = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
  return (revert as ContractFunctionRevertedError | null)?.data?.errorName ?? "";
}

/** A transaction was sent and its receipt never came. */
class NoReceipt extends Error {}

/**
 * The receipt of a transaction this run sent. An endpoint that refuses the
 * question says nothing about the transaction: it is asked again until
 * RECEIPT_WAIT_MS are over, and only then is the transaction taken for lost.
 */
async function receiptOf(hash: `0x${string}`) {
  const until = Date.now() + RECEIPT_WAIT_MS;
  for (;;) {
    try {
      // Nothing replaces this transaction. Looking for a replacement first asks for the transaction
      // itself, and waits longer and longer while a node behind the load balancer does not have it.
      return await keeperClient.waitForTransactionReceipt({ hash, timeout: Math.max(until - Date.now(), 1), checkReplacement: false });
    } catch (err) {
      if (err instanceof WaitForTransactionReceiptTimeoutError || Date.now() >= until) throw new NoReceipt(errorLine(err));
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

/** Which of `ids` are still open at that expiry. All of them when it cannot be read: the simulation decides then. */
async function stillOpen(ids: readonly bigint[], expiry: number): Promise<bigint[]> {
  try {
    const rows = await keeperClient.multicall({
      allowFailure: false,
      // One request for the batch; viem would split it at 1 kB of calldata.
      batchSize: 0,
      contracts: ids.map((id) => ({
        abi: coreAbi,
        address: deskConfig.coreAddress,
        functionName: "getPosition" as const,
        args: [id] as const,
      })),
    });
    return ids.filter((_, i) => rows[i].state === PositionState.Open && Number(rows[i].expiry) === expiry);
  } catch {
    return [...ids];
  }
}
