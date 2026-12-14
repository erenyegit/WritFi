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

import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { coreAbi, PositionState } from "../abi";
import { giwaSepolia } from "../chain";
import { publicClient, rpcFetchOptions } from "./client";
import { deskConfig, resolveKeeperKey } from "./config";
import { fetchSettlementUpdate } from "./hermes";
import { errorLine, Nonces, rpcTransport, rpcUrls, sendNext } from "./rpcFallback";

/** Pyth publishes the expiry tick within a second or two; allow a little more. */
const GRACE_SEC = 60;
const PAGE = 200n;
/** Keeps a single settleMany comfortably inside a block. */
const BATCH = 40;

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
  /** Whose client read it: the keeper's endpoints, or the read pool (no metered endpoint at budget 0). */
  by: "keeper" | "reads";
}

let lastScan: OpenScan | null = null;
let lastScanError: { at: number; error: string } | null = null;
let inFlight: { startedAt: number; by: OpenScan["by"]; promise: Promise<OpenScan> } | null = null;

async function scanOpen(client: PublicClient, by: OpenScan["by"]): Promise<OpenScan> {
  const wallStart = Date.now();
  const [head, next] = await Promise.all([
    client.getBlock(),
    client.readContract({ abi: coreAbi, address: deskConfig.coreAddress, functionName: "nextPositionId" }),
  ]);
  const open: OpenScan["open"] = [];
  let scanned = 0;
  for (let from = 1n; from < next; from += PAGE) {
    const page = await client.readContract({
      abi: coreAbi,
      address: deskConfig.coreAddress,
      functionName: "getPositions",
      args: [from, PAGE],
    });
    page.forEach((p, i) => {
      scanned += 1;
      if (p.state === PositionState.Open) open.push({ id: from + BigInt(i), expiry: Number(p.expiry) });
    });
  }
  return {
    startedAt: Math.min(wallStart, Number(head.timestamp) * 1000),
    finishedAt: Date.now(),
    block: head.number,
    blockTime: Number(head.timestamp),
    scanned,
    open,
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
export async function findDue(now = Math.floor(Date.now() / 1000)): Promise<{ scanned: number; groups: DueGroup[] }> {
  const scan = await startScan(keeperClient as PublicClient, "keeper");
  return { scanned: scan.scanned, groups: dueAt(scan, now) };
}

/**
 * How old a scan may be and still answer "what is due at `cutoff`" without
 * missing a position. A position written after the scan began is not in it,
 * but its expiry is after its writing (WritOptions: expiry >= now + minTenor,
 * minTenor > 0), so after the scan began. It can be due at `cutoff` only if
 * the scan began more than (now - cutoff) + GRACE_SEC ago. Positions settled
 * since the scan still read as open, until the next scan.
 */
export const maxScanAgeMs = (nowMs: number, cutoff: number) => (nowMs / 1000 - cutoff + GRACE_SEC) * 1000;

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
 * that comes meanwhile. Readers never start a scan on the keeper's endpoints.
 */
export async function recentDue(cutoff: number): Promise<DueView> {
  const maxAgeSec = Math.round(maxScanAgeMs(Date.now(), cutoff) / 1000);
  const young = (s: OpenScan | null): s is OpenScan => !!s && Date.now() - s.startedAt <= maxScanAgeMs(Date.now(), cutoff);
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
    const scan = await (inFlight?.promise ?? startScan(publicClient, "reads"));
    if (young(scan)) return view(dueAt(scan, cutoff), source, null);
    return view(null, source, "newest scan is too old for this cutoff");
  } catch (err) {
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

/** Tests only: forget kept scans. */
export function _resetScans() {
  lastScan = null;
  lastScanError = null;
  inFlight = null;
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
  const { scanned, groups } = dryRun || !account ? await dryDue(now) : await findDue(now);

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
    let oracleData: `0x${string}`;
    try {
      const updates = await fetchSettlementUpdate(group.expiry);
      oracleData = encodeAbiParameters([{ type: "bytes[]" }], [updates]);
    } catch (err) {
      report.failed.push({
        expiry: group.expiry,
        ids: group.ids.map(String),
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (let i = 0; i < group.ids.length; i += BATCH) {
      const ids = group.ids.slice(i, i + BATCH);
      try {
        // Simulate first: a revert here costs nothing and says why.
        await keeperClient.simulateContract({
          account,
          abi: coreAbi,
          address: deskConfig.coreAddress,
          functionName: "settleMany",
          args: [ids, oracleData],
        });
        // Signed once: a lost answer and a resend through the fallback stay one
        // transaction. Its nonce follows the last one this process sent, even
        // when the node has not counted that one yet.
        const tx = await sendNext(wallet, keeperClient, keeperNonces, {
          to: deskConfig.coreAddress,
          data: encodeFunctionData({ abi: coreAbi, functionName: "settleMany", args: [ids, oracleData] }),
        });
        const receipt = await keeperClient.waitForTransactionReceipt({ hash: tx, timeout: 30_000 });
        if (receipt.status !== "success") throw new Error(`settleMany reverted in ${tx}`);
        report.settled.push({ expiry: group.expiry, ids: ids.map(String), tx });
      } catch (err) {
        report.failed.push({
          expiry: group.expiry,
          ids: ids.map(String),
          error: errorLine(err),
        });
      }
    }
  }
  return report;
}
