import { createPublicClient, getAbiItem } from "viem";

import { coreAbi } from "./abi";
import { giwaSepolia } from "./chain";
import { deployment } from "./deployments";
import { rpcFetchOptions } from "./desk/client";
import { deskConfig } from "./desk/config";
import { ReadPool, readPoolUrls, readUrlsFromEnv } from "./desk/readPool";
import type { Chain } from "./settlementBook";

const dedicated = readUrlsFromEnv();
/**
 * The same endpoints as the desk's reads, in a pool of its own: an endpoint
 * that refuses a wide event query is rested here, and quotes go on using it.
 * Metered endpoints are left out.
 */
const pool = new ReadPool(readPoolUrls(dedicated, deskConfig.rpcUrl, process.env.RPC_FALLBACK_URL), {
  timeout: 15_000,
  fetchOptions: rpcFetchOptions,
  dedicated,
});
const client = createPublicClient({ chain: giwaSepolia, transport: pool.transport() });

const events = [getAbiItem({ abi: coreAbi, name: "OptionWritten" }), getAbiItem({ abi: coreAbi, name: "OptionSettled" })] as const;

export const settlementChain: Chain = {
  async head() {
    const b = await client.getBlock();
    return { block: Number(b.number), time: Number(b.timestamp) };
  },
  async timeOf(block) {
    return Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp);
  },
  async events(from, to) {
    const logs = await client.getLogs({ address: deployment.core, events, fromBlock: BigInt(from), toBlock: BigInt(to), strict: true });
    const out: Awaited<ReturnType<Chain["events"]>> = { written: [], settled: [] };
    for (const l of logs) {
      if (l.eventName === "OptionWritten") out.written.push({ id: Number(l.args.id), expiry: Number(l.args.expiry) });
      else out.settled.push({ id: Number(l.args.id), price: l.args.settlementPrice, block: Number(l.blockNumber), log: l.logIndex, tx: l.transactionHash });
    }
    return out;
  },
};
