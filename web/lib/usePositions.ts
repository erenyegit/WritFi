"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicClient } from "viem";
import { usePublicClient } from "wagmi";

import { coreAbi, type OnchainPosition } from "@/lib/abi";
import { CORE_ADDRESS } from "@/lib/addresses";
import { giwaSepolia } from "@/lib/chain";
import { idsToRead, positionsKey, rowsFrom } from "@/lib/portfolioView";

export type Row = { id: bigint; pos: OnchainPosition };

/** Positions per read: one request each, far below what an endpoint lets a call cost. */
const READ_CHUNK = 250;
const EVERY_MS = 15_000;

/** One multicall, one request: split up, a wallet with many positions sends so many at once that some are refused. */
export async function readPositions(client: PublicClient, ids: readonly bigint[]): Promise<(OnchainPosition | null)[]> {
  const res = await client.multicall({
    allowFailure: true,
    batchSize: 0,
    contracts: ids.map((id) => ({
      abi: coreAbi,
      address: CORE_ADDRESS,
      functionName: "getPosition" as const,
      args: [id] as const,
    })),
  });
  return res.map((r) => (r.status === "success" ? (r.result as OnchainPosition) : null));
}

/** A wallet's position ids, every 15 seconds. */
export function usePositionIds(addr: `0x${string}`) {
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const [ids, setIds] = useState<readonly bigint[] | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setIds(undefined);
    if (!client) return;
    let live = true;
    const load = () =>
      client
        .readContract({ abi: coreAbi, address: CORE_ADDRESS, functionName: "getWriterPositionIds", args: [addr] })
        .then((v) => {
          if (!live) return;
          setIds(v);
          setFailed(false);
        })
        .catch(() => live && setFailed(true));
    load();
    const t = setInterval(load, EVERY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [client, addr]);
  return { ids, failed };
}

/** The details of these positions, every 15 seconds; what was read stays when a later read fails. */
export function usePositions(ids: readonly bigint[] | undefined) {
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const [rows, setRows] = useState<Row[] | null>(null);
  const [missing, setMissing] = useState(0);
  const [failed, setFailed] = useState(false);
  /** Every detail read so far; settled ones are final and are not read again. */
  const known = useRef(new Map<bigint, OnchainPosition>());
  const key = positionsKey(ids);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => setAsked((n) => n + 1), []);

  useEffect(() => {
    if (!client || !ids) return;
    let live = true;
    let reading = false;
    const load = async () => {
      if (reading) return;
      reading = true;
      let bad = false;
      const due = idsToRead(ids, known.current);
      for (let i = 0; i < due.length && live; i += READ_CHUNK) {
        const chunk = due.slice(i, i + READ_CHUNK);
        const read = await readPositions(client, chunk).catch(() => []);
        chunk.forEach((id, j) => {
          const pos = read[j];
          if (pos) known.current.set(id, pos);
          else bad = true;
        });
      }
      reading = false;
      if (!live) return;
      setFailed(bad);
      const next = rowsFrom(ids, known.current);
      // Nothing read at all: the page says so instead of showing an empty list.
      if (next.rows.length === 0 && ids.length > 0) return;
      setRows(next.rows);
      setMissing(next.missing);
    };
    load();
    const t = setInterval(load, EVERY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, asked]);

  return { rows, missing, failed, reload };
}
