/**
 * Two ways a maker run used to lose its way, against local stand-ins for the
 * matcher and the chain: a matcher that accepts a call and never answers, and
 * a gasless join whose outcome the run does not learn.
 *
 *   cd maker && pnpm test        (node --test "test/*.test.ts")
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { decodeFunctionData, encodeFunctionResult, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { clearingAbi } from "../../matcher/shared/abi.ts";
import { USDC, type Address } from "../../matcher/shared/orders.ts";
import { connect } from "../examples/independent-maker.ts";

const maker = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLEARING = "0x00000000000000000000000000000000000000c1" as Address;
const TOKEN = "0x00000000000000000000000000000000000000c2" as Address;
const servers: Server[] = [];
after(() => servers.forEach((s) => (s.closeAllConnections?.(), s.close())));

/** An HTTP server that answers each JSON-RPC call with `answer`; a call it gives undefined for is left hanging. */
async function serve(answer: (method: string, params: any, url: string) => unknown): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const msg = raw ? JSON.parse(raw) : { id: 0, method: "GET", params: {} };
      const out = answer(msg.method, msg.params, req.url ?? "/") as any;
      if (out === undefined) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(msg.method === "GET" ? out : { jsonrpc: "2.0", id: msg.id, ...(out?.error?.code ? out : { result: out }) }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** The chain's eth_call answers for the clearing, from `state`. */
const chainOf = (state: { balance: bigint; sessions: Map<string, { exp: bigint; revoked: boolean }> }) => (method: string, params: any) => {
  if (method !== "eth_call") return { error: { code: -32601, message: `${method} is not served here` } };
  const { functionName, args } = decodeFunctionData({ abi: clearingAbi, data: params[0].data }) as { functionName: string; args: any[] };
  if (functionName === "balance") return encodeFunctionResult({ abi: clearingAbi, functionName, result: state.balance } as any);
  const s = state.sessions.get(String(args[1]).toLowerCase()) ?? { exp: 0n, revoked: false };
  return encodeFunctionResult({ abi: clearingAbi, functionName: "sessions", result: [s.exp, s.revoked] } as any);
};

test("the team maker gives up on a call that gets no answer and starts the next round", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writ-maker-"));
  let calls = 0;
  const matcher = await serve(() => void calls++);
  const rpc = await serve(chainOf({ balance: 1_000_000n * USDC, sessions: new Map() }));
  const out: string[] = [];
  const p = spawn("node", ["src/maker.ts"], {
    cwd: maker,
    env: {
      ...process.env,
      RPC_URL: rpc,
      MATCHER_URL: matcher,
      CLEARING_ADDRESS: CLEARING,
      TOKEN_ADDRESS: TOKEN,
      MAKER_PRIVATE_KEY: generatePrivateKey(),
      DEPLOYMENT_FILE: join(dir, "none.json"),
      MAKER_SESSION_FILE: join(dir, "session.json"),
      MAKER_INTERVAL_MS: "100",
      MAKER_RPC_TIMEOUT_MS: "300",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stdout.on("data", (d) => out.push(String(d)));
  p.stderr.on("data", (d) => out.push(String(d)));
  try {
    for (let i = 0; i < 100 && calls < 3; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(calls >= 3, `a new round after each unanswered call: ${calls}\n${out.join("")}`);
    assert.match(out.join(""), /timeout/i);
    assert.equal(p.exitCode, null);
  } finally {
    p.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the example maker keeps its key when a join is not confirmed, joins with the same one next time, and never reuses a revoked key", async () => {
  const mainKey = generatePrivateKey();
  const file = resolve(maker, `.local/example-session-${privateKeyToAccount(mainKey).address.toLowerCase()}.json`);
  const saved = () => (existsSync(file) ? privateKeyToAccount(JSON.parse(readFileSync(file, "utf8")).key).address : null);
  const state = { balance: 5_000n * USDC, sessions: new Map<string, { exp: bigint; revoked: boolean }>() };
  const joined: { key: string; savedThen: string | null }[] = [];
  let outcome = "reverted";
  const matcher = await serve((method, params) => {
    if (method === "GET") return { clearing: CLEARING, token: TOKEN };
    if (method === "public/relay_info") return { enabled: true, max_session_ttl_s: 86_400, max_deadline_s: 3_600, account: { faucet_ready: false } };
    if (method === "public/relay_session_grant") {
      joined.push({ key: getAddress(params.grant.sessionKey), savedThen: saved() });
      return { request_id: "0x0123456789abcdef" };
    }
    if (method === "public/relay_status") return { status: outcome, tx_hash: "0x1", error: "stand-in" };
    if (method === "private/login") return { token: "t", expires_at: Date.now() + 60_000 };
  });
  const rpcUrl = await serve(chainOf(state));
  const run = () => connect({ matcher, rpcUrl, mainKey });
  const { log } = console;
  console.log = () => {};
  try {
    await assert.rejects(run(), /gasless join reverted/);
    assert.equal(joined[0].savedThen, joined[0].key, "saved before the join was sent");
    // The join did not land: the same key is used for the next one.
    outcome = "confirmed";
    assert.equal((await run()).session.address, joined[0].key);
    assert.equal(joined.length, 2);
    assert.equal(joined[1].key, joined[0].key, "no second session slot is taken");
    // It landed after all: no join at all.
    state.sessions.set(joined[0].key.toLowerCase(), { exp: BigInt(Math.floor(Date.now() / 1000) + 80_000), revoked: false });
    assert.equal((await run()).session.address, joined[0].key);
    assert.equal(joined.length, 2);
    // Revoked: a new key.
    state.sessions.get(joined[0].key.toLowerCase())!.revoked = true;
    const fresh = (await run()).session.address;
    assert.notEqual(fresh, joined[0].key);
    assert.equal(saved(), fresh);
  } finally {
    console.log = log;
    rmSync(file, { force: true });
  }
});
