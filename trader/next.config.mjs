import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { privateKeyToAccount } from "viem/accounts";

// Local runs read the anvil deployment written by matcher/scripts/local-deploy.ts.
// Only public values reach the browser: addresses and URLs, never a key.
const depFile = resolve(process.cwd(), "../matcher/.local/deployment.json");
const dep = existsSync(depFile) ? JSON.parse(readFileSync(depFile, "utf8")) : null;
const local = process.env.NEXT_PUBLIC_LOCAL ?? (dep ? "1" : "0");

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  experimental: { externalDir: true },
  env: {
    NEXT_PUBLIC_LOCAL: local,
    NEXT_PUBLIC_MATCHER_URL: process.env.NEXT_PUBLIC_MATCHER_URL ?? "http://127.0.0.1:8790",
    NEXT_PUBLIC_RPC_URL: process.env.NEXT_PUBLIC_RPC_URL ?? dep?.rpcUrl ?? "http://127.0.0.1:8545",
    NEXT_PUBLIC_CLEARING: process.env.NEXT_PUBLIC_CLEARING ?? dep?.clearing ?? "",
    NEXT_PUBLIC_TOKEN: process.env.NEXT_PUBLIC_TOKEN ?? dep?.token ?? "",
    NEXT_PUBLIC_TEAM_MAKER:
      process.env.NEXT_PUBLIC_TEAM_MAKER ?? (dep?.makerKey ? privateKeyToAccount(dep.makerKey).address : ""),
    NEXT_PUBLIC_EXPLORER: process.env.NEXT_PUBLIC_EXPLORER ?? "https://sepolia-explorer.giwa.io",
  },
};
export default config;
