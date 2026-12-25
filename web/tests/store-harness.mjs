// Runs lib/early's own store and routes under node --test: "@/" paths, bare
// relative imports and TypeScript, a throwaway database,
// and the chain replaced by globalThis.__positions (wallet -> position ids).
// X answers that everyone did everything asked, on the account `x:<wallet>`.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
globalThis.__positions = new Map();
const CHAIN = `export const publicClient = {
  readContract: async ({ args }) => (globalThis.__positions.get(args[0].toLowerCase()) ?? []).map(BigInt),
  getTransactionReceipt: async () => null,
};`;

const X = {
  xfollow: `export const followCheckReady = () => globalThis.__x; export const followsUs = async () => "yes";`,
  xoauth: `export const xConnectReady = () => true; export const likeFromCode = async () => "yes";`,
  xpost: `export const postCheckReady = () => true;
    export const postIdFrom = (u) => /status\\/(\\d+)/.exec(u)?.[1] ?? null;
    export const postedAt = () => Date.now();
    export const postFacts = async () => globalThis.__post;
    export const replyFacts = async () => globalThis.__reply;
    export const repostedBy = async () => true;
    export const repliedBy = async () => "yes";`,
};
globalThis.__x = false;

const file = (base) => [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((f) => existsSync(f) && /\.[a-z]+$/.test(f));

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/desk/client") return { url: `data:text/javascript,${encodeURIComponent(CHAIN)}`, shortCircuit: true };
    const x = X[specifier.replace(/^\.\//, "")];
    if (x && context.parentURL?.endsWith("/lib/early/store.ts")) return { url: `data:text/javascript,${encodeURIComponent(x)}`, shortCircuit: true };
    if (specifier === "next/server") return next("next/server.js", context);
    const from = context.parentURL?.startsWith("file:") ? path.dirname(fileURLToPath(context.parentURL)) : WEB;
    const base = specifier.startsWith("@/") ? path.join(WEB, specifier.slice(2)) : specifier.startsWith(".") ? path.resolve(from, specifier) : null;
    const hit = base && !from.includes("node_modules") && file(base);
    return hit ? { url: pathToFileURL(hit).href, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (!/\.ts$/.test(url)) return url.endsWith(".json") ? next(url, { ...context, importAttributes: { type: "json" } }) : next(url, context);
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
    return { format: "module", source, shortCircuit: true };
  },
});

// PGlite's data goes under the working directory (db.ts); WRIT_TEST_PG runs the same on a real server.
delete process.env.POSTGRES_URL;
if (process.env.WRIT_TEST_PG) process.env.DATABASE_URL = process.env.WRIT_TEST_PG;
else {
  delete process.env.DATABASE_URL;
  process.chdir(mkdtempSync(path.join(tmpdir(), "writ-store-")));
}
for (const k of Object.keys(process.env)) if (/^(X_|EARLY_)/.test(k)) delete process.env[k];
process.env.EARLY_TESTNET_QUEST = "on";
process.env.EARLY_FINAL_WAVE_POST = "2100000000000000001";
process.env.EARLY_FRIDAY_SETTLEMENT_POST = "2100000000000000002";
process.env.EARLY_DECEMBER_SETTLEMENTS_POST = "2100000000000000003";
