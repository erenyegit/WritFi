"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { BaseError, erc20Abi, parseAbi, type Abi, type TransactionReceipt } from "viem";
import {
  useAccount,
  useBalance,
  usePublicClient,
  useReadContracts,
  useSwitchChain,
  useWriteContract,
} from "wagmi";

import { coreAbi, oracleErrorsAbi } from "./abi";
import { BTC_ADDRESS, CORE_ADDRESS, USDC_ADDRESS } from "./addresses";
import { getMarket, type Market } from "./api";
import { giwaSepolia } from "./chain";
import { erc20ErrorsAbi, errorMessage, revertName } from "./errors";
import { finalReceipt } from "./receipt";

/** Unix seconds, ticking. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Market snapshot, refreshed every 15s. Keeps the last good one on failure. */
export function useMarket(intervalMs = 15_000) {
  const [market, setMarket] = useState<Market | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(() => {
    getMarket()
      .then((m) => {
        if (!alive.current) return;
        setMarket(m);
        setError(null);
      })
      .catch((e: Error) => alive.current && setError(e.message));
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    const t = setInterval(load, intervalMs);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [load, intervalMs]);

  return { market, error, refresh: load };
}

/** Multicall3 reports the block it runs in, so a batch of reads can say which block it is from. */
const blockNumberAbi = parseAbi(["function getBlockNumber() view returns (uint256)"]);

/** Wallet balances and allowances for both collateral tokens, plus gas. */
export function useWallet() {
  const { address, isConnected, chainId } = useAccount();
  const enabled = !!address;
  const { data, refetch } = useReadContracts({
    allowFailure: true,
    contracts: address
      ? [
          { abi: erc20Abi, address: USDC_ADDRESS, functionName: "balanceOf", args: [address] },
          { abi: erc20Abi, address: BTC_ADDRESS, functionName: "balanceOf", args: [address] },
          { abi: erc20Abi, address: USDC_ADDRESS, functionName: "allowance", args: [address, CORE_ADDRESS] },
          { abi: erc20Abi, address: BTC_ADDRESS, functionName: "allowance", args: [address, CORE_ADDRESS] },
          { abi: blockNumberAbi, address: giwaSepolia.contracts.multicall3.address, functionName: "getBlockNumber" },
        ]
      : [],
    query: { enabled, refetchInterval: 12_000 },
  });
  const { data: eth, refetch: refetchEth } = useBalance({
    address,
    chainId: giwaSepolia.id,
    query: { enabled, refetchInterval: 20_000 },
  });

  const pick = (i: number) => (data?.[i]?.status === "success" ? (data[i].result as bigint) : undefined);
  return {
    address,
    isConnected,
    wrongChain: isConnected && chainId !== giwaSepolia.id,
    usdc: pick(0),
    btc: pick(1),
    usdcAllowance: pick(2),
    btcAllowance: pick(3),
    /** The block the balances and allowances were read at. */
    readAt: pick(4),
    eth: eth?.value,
    // A read already in flight is left to finish. TanStack's refetch cancels it
    // by default, and when reads take longer than a caller's polling interval,
    // no read would ever land.
    refetch: () => {
      refetch({ cancelRefetch: false });
      refetchEth({ cancelRefetch: false });
    },
  };
}

/** Every revert a write can produce, so failures decode to a named reason. */
const writeErrors = [...coreAbi, ...oracleErrorsAbi, ...erc20ErrorsAbi].filter((i) => i.type === "error");

/** At most this long, a confirmed transaction waits for the reads to catch up. */
const SYNC_MS = 6_000;

/** `p`'s value, or null if it fails or takes longer than `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * Whether the RPC's latest block reaches `block` before `deadline` (ms since
 * the epoch). A slow or failing call counts against the same deadline, and
 * this never throws: a slow read is not a failed transaction.
 */
async function untilLatest(
  client: { getBlockNumber: (args: { cacheTime: number }) => Promise<bigint> },
  block: bigint,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const latest = await within(client.getBlockNumber({ cacheTime: 0 }), deadline - Date.now());
    if (latest !== null && latest >= block) return true;
    if (Date.now() + 250 >= deadline) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export type TxStatus = "idle" | "switching" | "checking" | "wallet" | "pending" | "done" | "error";

export interface TxState {
  status: TxStatus;
  label?: string;
  hash?: `0x${string}`;
  error?: string;
  /** The contract's error name when it refused (e.g. "QuoteExpired"), so a caller can offer the fix. */
  reason?: string;
  /** Sent, and nothing heard since: it may still land, so sending another in its place could do the thing twice. */
  unconfirmed?: boolean;
}

interface TxParams {
  abi: Abi;
  address: `0x${string}`;
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
  /** Looks at a successful receipt and throws when it is not what was asked for. */
  verify?: (receipt: TransactionReceipt) => void;
}

/** How a transaction went, for a caller that goes on from it at once: `state` only shows on the next render. */
export interface TxOutcome {
  receipt: TransactionReceipt | null;
  /** It reached the chain, so the wallet has asked and gas was spent, whatever came of it. */
  sent: boolean;
  /** The contract's error name when it refused. */
  reason?: string;
  /** The transaction sent whose receipt never came (see TxState.unconfirmed). */
  unconfirmed?: `0x${string}`;
}

/**
 * One path for every transaction: switch to GIWA if needed, simulate so a
 * revert is explained before the wallet opens, send, and wait for the receipt,
 * treating a mined-but-reverted transaction as the failure it is.
 */
export function useTx() {
  const { address, chainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const client = usePublicClient({ chainId: giwaSepolia.id });
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ status: "idle" });

  const attempt = useCallback(
    async (label: string, { verify, ...params }: TxParams): Promise<TxOutcome> => {
      if (!address || !client) {
        setState({ status: "error", label, error: "Connect a wallet first." });
        return { receipt: null, sent: false };
      }
      let sent = false;
      /** Its hash while nothing is known of how it went. */
      let waiting: `0x${string}` | undefined;
      try {
        if (chainId !== giwaSepolia.id) {
          setState({ status: "switching", label });
          await switchChainAsync({ chainId: giwaSepolia.id });
        }
        setState({ status: "checking", label });
        const abi = [...(params.abi as Abi), ...(writeErrors as unknown as Abi)];
        await client.simulateContract({ ...params, abi, account: address });

        setState({ status: "wallet", label });
        const hash = await writeContractAsync({ ...params, abi, chainId: giwaSepolia.id });

        sent = true;
        waiting = hash;
        setState({ status: "pending", label, hash });
        const receipt = await finalReceipt(client, hash);
        waiting = undefined;
        if (receipt.status !== "success") {
          // The receipt has no reason. Replaying the call at its own block gives
          // it (a quote past its deadline there, for one); anything else from
          // the replay, an RPC hiccup included, leaves the plain fact.
          const replay = await client
            .simulateContract({ ...params, abi, account: address, blockNumber: receipt.blockNumber })
            .then(
              () => null,
              (e: unknown) => e,
            );
          throw revertName(replay) ? replay : new Error("The transaction was mined but reverted.");
        }
        verify?.(receipt);

        // GIWA's Flashblocks RPC returns a receipt a block or two before that
        // block is "latest", and every read and simulation runs at latest. Wait
        // for it, then refresh the reads while still busy, all within SYNC_MS.
        // If the RPC has not caught up by then, the transaction has still
        // succeeded; the reads keep the block they are from (useWallet's
        // readAt), so a caller can tell they predate it and hold back from
        // offering the same transaction again.
        const deadline = Date.now() + SYNC_MS;
        if (await untilLatest(client, receipt.blockNumber, deadline)) {
          await within(queryClient.refetchQueries({ type: "active" }), deadline - Date.now());
        }

        // The receipt's hash: a sped-up transaction lands under a new one.
        setState({ status: "done", label, hash: receipt.transactionHash });
        return { receipt, sent };
      } catch (err) {
        const reason = revertName(err);
        // finalReceipt's own errors (cancelled or replaced in the wallet) say how it
        // ended. Anything else while waiting is the RPC: a timeout, a dropped call.
        const unconfirmed = err instanceof BaseError ? waiting : undefined;
        setState((s) => ({
          status: "error",
          label,
          hash: s.hash,
          error: errorMessage(err),
          reason,
          ...(unconfirmed ? { unconfirmed: true } : {}),
        }));
        return { receipt: null, sent, reason, ...(unconfirmed ? { unconfirmed } : {}) };
      }
    },
    [address, chainId, client, queryClient, switchChainAsync, writeContractAsync],
  );

  /** The receipt, or null when it failed; `state` then says why. */
  const send = useCallback(
    async (label: string, params: TxParams) => (await attempt(label, params)).receipt,
    [attempt],
  );

  const reset = useCallback(() => setState({ status: "idle" }), []);
  const busy = ["switching", "checking", "wallet", "pending"].includes(state.status);
  return { state, send, attempt, reset, busy };
}

/** Human line for a transaction in flight. */
export function txLine(s: TxState) {
  switch (s.status) {
    case "switching":
      return "Switching to GIWA Sepolia…";
    case "checking":
      return "Checking the transaction…";
    case "wallet":
      return "Confirm in your wallet…";
    case "pending":
      return "Waiting for GIWA to confirm…";
    default:
      return null;
  }
}
