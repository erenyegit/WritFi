/**
 * What the Earn gate checks a quote or a wallet-room poll against (gate.ts),
 * read from the chain: the maker's free book, the writer's used slot nonces
 * and open positions, at one block. Every held quote and every wallet-room
 * poll needs one, so its cost in requests is the gate's cost to the RPC.
 *
 * Measured against a counting fake endpoint (PR notes): one read used to be
 * three requests (the block, then the positions ids with the maker beside the
 * used nonces, then the positions), four once the writer had a quote held;
 * 400 writers at once sent 400 block reads. Now the block is shared for
 * HEAD_MS, and the ids, the maker and the nonces are one multicall: two
 * requests per read, and one block read per HEAD_MS for every writer.
 *
 * A read can be up to HEAD_MS + VIEW_CACHE_MS old. What is checked about
 * that, and only that: every value in one read is at one block, and admit
 * judges held quotes at that block (admission.ts liveAt), so a quote whose
 * nonce was used after it is counted as held and not yet as a position, i.e.
 * once. Other effects of an older read (positions settled since, the room a
 * wallet is shown) are not claimed here.
 */

import type { ContractFunctionParameters } from "viem";

import { coreAbi, PositionState } from "../abi";
import { noncesOf, type View } from "./admission";
import { publicClient } from "./client";
import { deskConfig } from "./config";
import { notionalUsdc } from "./quote";
import { errorLine } from "./rpcFallback";

/** The chain could not be read to check the beta's limits, or not yet. */
export class LimitsUnavailable extends Error {}

const core = { abi: coreAbi, address: deskConfig.coreAddress } as const;

/** GIWA makes a block a second; one head read serves every check in that time. */
export const HEAD_MS = 1_000;
let head: { at: number; value: Promise<{ number: bigint; timestamp: bigint }> } | null = null;

/** The latest block's number and time, shared by every read for HEAD_MS. */
export function headBlock(nowMs = Date.now()) {
  if (head && nowMs - head.at < HEAD_MS) return head.value;
  const value = publicClient.getBlock().then((b) => ({ number: b.number, timestamp: b.timestamp }));
  const entry = { at: nowMs, value };
  head = entry;
  value.catch(() => {
    if (head === entry) head = null;
  });
  return value;
}

/**
 * Two tickets on one page ask at the same moment, and one read serves both.
 * A cached read is older; for held quotes that is covered as above (liveAt
 * judges them at the read's block), not in general.
 */
const VIEW_CACHE_MS = 3_000;
const viewCache = new Map<string, { at: number; value: Promise<View> }>();

export function viewFor(writer: `0x${string}`, withPositions = true) {
  const key = `${writer}|${withPositions}`;
  const hit = viewCache.get(key);
  if (hit && Date.now() - hit.at < VIEW_CACHE_MS) return hit.value;
  if (viewCache.size > 5_000) viewCache.clear();
  const value = readView(writer, withPositions);
  viewCache.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (viewCache.get(key)?.value === value) viewCache.delete(key);
  });
  return value;
}

/** Forget what was read for this wallet, and the head, so the next check reads the chain as it is now. */
export function forgetView(writer: string) {
  head = null;
  for (const withPositions of [true, false]) viewCache.delete(`${writer.toLowerCase()}|${withPositions}`);
}

/**
 * Settled positions stay settled, so each is read once and then left out. A
 * wallet's history only grows, and every quote used to read all of it again.
 */
const settled = new Set<bigint>();
const MAX_SETTLED = 500_000;

type MakerRow = readonly [`0x${string}`, bigint, bigint, bigint, bigint, boolean, bigint];

/**
 * What a check needs, all read at one block: its timestamp, the maker's free
 * book, which of the writer's slot nonces are used, and the writer's open
 * positions, their count (the cohort's wallet limit) and their notional (the
 * wallet cap, everyone's). Positions already seen settled are not read again. A team call has no
 * wallet limit or cap, so its read (withPositions false) skips the positions.
 */
async function readView(writer: `0x${string}`, withPositions = true): Promise<View> {
  const slots = noncesOf(writer);
  try {
    const block = await headBlock();
    const blockNumber = block.number;
    const calls: ContractFunctionParameters<typeof coreAbi, "view">[] = [
      { ...core, functionName: "getWriterPositionIds", args: [writer] },
      { ...core, functionName: "makers", args: [deskConfig.makerAddress] },
      { ...core, functionName: "totalOpenNotional" },
      ...slots.map((s) => ({
        ...core,
        functionName: "usedNonces" as const,
        args: [s.maker as `0x${string}`, s.nonce] as const,
      })),
    ];
    const first = (await publicClient.multicall({ allowFailure: false, blockNumber, contracts: calls })) as unknown[];
    const ids = (first[0] as readonly bigint[]).filter((id) => !settled.has(id));
    const maker = first[1] as MakerRow;
    const totalOpenNotional = first[2] as bigint;
    const used = first.slice(3) as boolean[];
    const positions = withPositions && ids.length
      ? await publicClient.multicall({
          allowFailure: false,
          blockNumber,
          // viem's default of 1 kB splits this into a request per 28 positions.
          batchSize: 16_384,
          contracts: ids.map((id) => ({ ...core, functionName: "getPosition" as const, args: [id] as const })),
        })
      : [];
    if (settled.size > MAX_SETTLED) settled.clear();
    positions.forEach((p, i) => {
      if (p.state === PositionState.Settled) settled.add(ids[i]);
    });
    const open = positions.filter((p) => p.state === PositionState.Open);
    return {
      at: Number(block.timestamp),
      makerUsdcFree: maker[1],
      makerBtcFree: maker[3],
      writerOpen: open.length,
      writerOpenNotional: open.reduce((sum, p) => sum + notionalUsdc(p.strike, p.qty), 0n),
      totalOpenNotional,
      used: new Set(slots.filter((_, i) => used[i]).map((s) => s.nonce)),
    };
  } catch (err) {
    // errorLine keeps what the endpoint said ("over rate limit"), without URLs.
    throw new LimitsUnavailable(errorLine(err));
  }
}
