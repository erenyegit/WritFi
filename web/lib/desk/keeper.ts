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

import { createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { coreAbi, PositionState } from "../abi";
import { giwaSepolia } from "../chain";
import { rpcFetchOptions } from "./client";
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

/** Every open position whose expiry is at least GRACE_SEC in the past, by expiry. */
export async function findDue(now = Math.floor(Date.now() / 1000)): Promise<{ scanned: number; groups: DueGroup[] }> {
  const next = await keeperClient.readContract({
    abi: coreAbi,
    address: deskConfig.coreAddress,
    functionName: "nextPositionId",
  });

  const byExpiry = new Map<number, bigint[]>();
  let scanned = 0;
  for (let from = 1n; from < next; from += PAGE) {
    const page = await keeperClient.readContract({
      abi: coreAbi,
      address: deskConfig.coreAddress,
      functionName: "getPositions",
      args: [from, PAGE],
    });
    page.forEach((p, i) => {
      scanned += 1;
      const expiry = Number(p.expiry);
      if (p.state === PositionState.Open && expiry + GRACE_SEC <= now) {
        const ids = byExpiry.get(expiry) ?? [];
        ids.push(from + BigInt(i));
        byExpiry.set(expiry, ids);
      }
    });
  }

  const groups = [...byExpiry.entries()]
    .sort(([a], [b]) => a - b)
    .map(([expiry, ids]) => ({ expiry, ids }));
  return { scanned, groups };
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

async function settleDue({ dryRun }: { dryRun: boolean }): Promise<KeeperReport> {
  const now = Math.floor(Date.now() / 1000);
  const key = resolveKeeperKey();
  const account = key ? privateKeyToAccount(key) : null;
  const { scanned, groups } = await findDue(now);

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
