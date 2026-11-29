import type { Address } from "../../matcher/shared/orders.ts";

export const cfg = {
  local: process.env.NEXT_PUBLIC_LOCAL === "1",
  matcherUrl: process.env.NEXT_PUBLIC_MATCHER_URL ?? "http://127.0.0.1:8790",
  rpcUrl: process.env.NEXT_PUBLIC_RPC_URL ?? "http://127.0.0.1:8545",
  clearing: (process.env.NEXT_PUBLIC_CLEARING ?? "") as Address,
  token: (process.env.NEXT_PUBLIC_TOKEN ?? "") as Address,
  teamMaker: (process.env.NEXT_PUBLIC_TEAM_MAKER ?? "").toLowerCase(),
  explorer: process.env.NEXT_PUBLIC_EXPLORER ?? "https://sepolia-explorer.giwa.io",
};

export const wsUrl = () => cfg.matcherUrl.replace(/^http/, "ws") + "/ws";
