import { createPublicClient, http } from "viem";

import { giwaSepolia } from "../chain";
import { deskConfig } from "./config";

/**
 * Keeps JSON-RPC out of Next's fetch cache. Route handlers here are
 * force-dynamic, which in Next 14 still caches a fetch that names no cache
 * option, POSTs included, keyed by body. A restarted process numbers its
 * requests from the start again and would be answered from the last one's.
 */
export const rpcFetchOptions = { cache: "no-store" } as const;

/** One read client per server instance. */
export const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http(deskConfig.rpcUrl, { timeout: 8_000, fetchOptions: rpcFetchOptions }),
});
