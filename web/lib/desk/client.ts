import { createPublicClient } from "viem";

import { giwaSepolia } from "../chain";
import { deskConfig } from "./config";
import { meteredPerMinFromEnv, ReadPool, readPoolUrls, readUrlsFromEnv } from "./readPool";

/**
 * Keeps JSON-RPC out of Next's fetch cache. Route handlers here are
 * force-dynamic, which in Next 14 still caches a fetch that names no cache
 * option, POSTs included, keyed by body. A restarted process numbers its
 * requests from the start again and would be answered from the last one's.
 */
export const rpcFetchOptions = { cache: "no-store" } as const;

/**
 * The server's read endpoints: RPC_READ_URL (for these reads only), then
 * RPC_URL and the keeper's fallbacks (RPC_FALLBACK_URL), a metered one only
 * within RPC_READ_METERED_PER_MIN. See readPool.ts.
 */
const dedicatedReads = readUrlsFromEnv();
export const readPool = new ReadPool(readPoolUrls(dedicatedReads, deskConfig.rpcUrl, process.env.RPC_FALLBACK_URL), {
  timeout: 8_000,
  fetchOptions: rpcFetchOptions,
  meteredPerMin: meteredPerMinFromEnv(),
  dedicated: dedicatedReads,
});

/** One read client per server instance. */
export const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: readPool.transport(),
});
