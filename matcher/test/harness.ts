/**
 * Test stack: a throwaway anvil (chain id 91342), freshly deployed contracts,
 * and the matcher as a child process with manual (pinned) feeds, so it can be
 * killed with SIGKILL and restarted on the same database.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { createPublicClient, createWalletClient, encodeAbiParameters, http, parseEventLogs, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { clearingAbi, tokenAbi } from "../shared/abi.ts";
import { CHAIN_ID, ORDER_TYPES, TIF, USDC, eip712Domain, instrumentName, loginMessage, orderToJson, type Address, type Hex, type Order } from "../shared/orders.ts";
import { MATCHER_ROOT } from "../src/config.ts";

/** Anvil's public, well-known development keys (never real funds). */
export const KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
  "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
  "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
  "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const artifact = (path: string) => JSON.parse(readFileSync(resolve(MATCHER_ROOT, "../contracts/out", path), "utf8"));

export interface Actor {
  key: Hex;
  address: Address;
  wallet: ReturnType<typeof createWalletClient>;
  session?: PrivateKeyAccount;
  token?: string;
}

export class Stack {
  anvil!: ChildProcess;
  matcher!: ChildProcess;
  rpcUrl!: string;
  matcherUrl!: string;
  pub!: PublicClient;
  clearing!: Address;
  token!: Address;
  oracle!: Address;
  owner!: Actor;
  dir!: string;
  port!: number;
  logs: string[] = [];
  /** Optional lossy RPC proxy between the matcher and anvil. */
  proxy: Server | null = null;
  proxyMode: "pass" | "lose_send" | "down" | "receipt_error" | "call_error" = "pass";
  proxied = { sends: 0, lost: 0, dropped: 0 };
  matcherEnv: Record<string, string> = {};

  static async start(name: string, opts: { proxy?: boolean; env?: Record<string, string> } = {}): Promise<Stack> {
    const s = new Stack();
    s.matcherEnv = opts.env ?? {};
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    s.dir = resolve(MATCHER_ROOT, ".data/test", `${name}-${base}`);
    mkdirSync(s.dir, { recursive: true });
    s.rpcUrl = `http://127.0.0.1:${base}`;
    s.port = base + 1;
    s.matcherUrl = `http://127.0.0.1:${s.port}`;
    // FIFO ordering: when two transactions wait in the mempool, the one sent first lands first.
    s.anvil = spawn("anvil", ["--chain-id", String(CHAIN_ID), "--port", String(base), "--order", "fifo", "--silent"], { stdio: "ignore" });
    s.pub = createPublicClient({ transport: http(s.rpcUrl) }) as PublicClient;
    for (let i = 0; i < 60; i++) {
      try {
        await s.pub.getChainId();
        break;
      } catch {
        await sleep(150);
      }
    }
    s.owner = s.actor(0);
    const matcherRpc = opts.proxy ? await s.startProxy(base + 2) : s.rpcUrl;
    await s.deploy(matcherRpc);
    await s.startMatcher();
    return s;
  }

  /**
   * Forwards JSON-RPC to anvil. "lose_send": eth_sendRawTransaction reaches
   * anvil, but the matcher never gets the answer (socket destroyed). "down":
   * nothing is forwarded and every request fails.
   */
  private async startProxy(port: number): Promise<string> {
    this.proxy = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      if (this.proxyMode === "down") {
        this.proxied.dropped++;
        res.destroy();
        return;
      }
      // Node-side errors (HTTP 200 with a JSON-RPC error), not transport failures.
      const failWith =
        (this.proxyMode === "receipt_error" && body.includes("eth_getTransactionReceipt")) ||
        (this.proxyMode === "call_error" && /"eth_call"|"eth_estimateGas"/.test(body));
      if (failWith) {
        const reqs = JSON.parse(body);
        const err = (r: any) => ({ jsonrpc: "2.0", id: r.id, error: { code: -32603, message: "internal error" } });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(reqs) ? reqs.map(err) : err(reqs)));
        return;
      }
      const isSend = body.includes("eth_sendRawTransaction");
      const upstream = await fetch(this.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
      const text = await upstream.text();
      if (isSend) this.proxied.sends++;
      if (isSend && this.proxyMode === "lose_send") {
        this.proxied.lost++;
        res.destroy();
        return;
      }
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(text);
    });
    await new Promise<void>((r) => this.proxy!.listen(port, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${port}`;
  }

  actor(i?: number): Actor {
    const key = i !== undefined ? KEYS[i] : generatePrivateKey();
    const account = privateKeyToAccount(key);
    const chain = { id: CHAIN_ID, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [this.rpcUrl] } } } as const;
    return { key, address: account.address, wallet: createWalletClient({ account, chain, transport: http(this.rpcUrl) }) };
  }

  async write(a: Actor, address: Address, abi: any, functionName: string, args: unknown[] = [], fees?: { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint }) {
    const hash = await a.wallet.writeContract({ address, abi, functionName, args, chain: undefined, account: a.wallet.account!, ...(fees ?? {}) } as any);
    return hash;
  }

  async mined(hash: Hex) {
    return this.pub.waitForTransactionReceipt({ hash, pollingInterval: 100 });
  }

  private async deployRaw(a: Actor, art: any, args: { types: any[]; values: unknown[] }) {
    const data = (art.bytecode.object + encodeAbiParameters(args.types, args.values as any).slice(2)) as Hex;
    const hash = await a.wallet.sendTransaction({ data, account: a.wallet.account!, chain: undefined } as any);
    const r = await this.mined(hash);
    return r.contractAddress as Address;
  }

  private async deploy(matcherRpc: string) {
    const filler = this.actor(1).address;
    this.token = await this.deployRaw(this.owner, artifact("WritTestUSDC.sol/WritTestUSDC.json"), { types: [{ type: "address" }], values: [this.owner.address] });
    this.oracle = await this.deployRaw(this.owner, artifact("OrderbookBase.t.sol/MockTickAdapter.json"), { types: [], values: [] });
    this.clearing = await this.deployRaw(this.owner, artifact("WritClearing.sol/WritClearing.json"), {
      types: [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }],
      values: [this.token, this.oracle, this.owner.address, filler],
    });
    await this.mined(await this.write(this.owner, this.token, [{ type: "function", name: "bindClearing", inputs: [{ type: "address" }], outputs: [], stateMutability: "nonpayable" }], "bindClearing", [this.clearing]));
    writeFileSync(
      resolve(this.dir, "deployment.json"),
      JSON.stringify({ rpcUrl: matcherRpc, clearing: this.clearing, token: this.token, adapter: this.oracle, deployBlock: 1, ownerKey: KEYS[0], fillerKey: KEYS[1], makerKey: KEYS[2], keeperKey: KEYS[9] }),
    );
  }

  async startMatcher(extraEnv: Record<string, string> = this.matcherEnv) {
    this.matcher = spawn("node", ["src/main.ts"], {
      cwd: MATCHER_ROOT,
      env: {
        ...process.env,
        MATCHER_FAULT: "",
        TEAM_MAKER_ADDRESS: "",
        // Every actor of a test shares 127.0.0.1; the tests of these limits set their own.
        MATCHER_ORDERS_PER_IP_S: "0",
        MATCHER_LOGINS_PER_IP_MIN: "0",
        MATCHER_RELAY_PER_IP_MIN: "0",
        ...extraEnv,
        DEPLOYMENT_FILE: resolve(this.dir, "deployment.json"),
        DATA_DIR: resolve(this.dir, "db"),
        PORT: String(this.port),
        INDEX_SOURCE: "manual",
        IV_SOURCE: "manual",
        PYTH_API_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.matcher.stdout!.on("data", (d) => this.logs.push(String(d)));
    this.matcher.stderr!.on("data", (d) => this.logs.push(String(d)));
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${this.matcherUrl}/health`);
        if (r.ok) return;
      } catch {
        /* starting */
      }
      await sleep(150);
    }
    throw new Error(`matcher did not start:\n${this.logs.join("")}`);
  }

  /** SIGKILL the matcher (no shutdown hooks) and start it again on the same database. */
  async kill9AndRestart(env: Record<string, string> = {}) {
    if (this.matcher.exitCode === null && this.matcher.signalCode === null) {
      this.matcher.kill("SIGKILL");
      await new Promise((r) => this.matcher.once("exit", r));
    }
    this.matcherEnv = env;
    await this.startMatcher(env);
    for (const a of this.sessionActors) await this.login(a).catch(() => undefined);
  }

  /** Wait for the matcher to die on its own (fault injection). */
  async matcherExited(ms = 20_000) {
    if (this.matcher.exitCode !== null || this.matcher.signalCode !== null) return this.matcher.signalCode ?? this.matcher.exitCode;
    return Promise.race([
      new Promise((r) => this.matcher.once("exit", (code, sig) => r(sig ?? code))),
      sleep(ms).then(() => {
        throw new Error("matcher did not exit");
      }),
    ]);
  }

  async fillerNonce() {
    return this.pub.getTransactionCount({ address: this.actor(1).address });
  }

  private sessionActors: Actor[] = [];

  async stop() {
    this.proxy?.close();
    this.matcher?.kill("SIGKILL");
    this.anvil?.kill("SIGKILL");
    await sleep(200);
    rmSync(this.dir, { recursive: true, force: true });
  }

  async rpc(method: string, params: unknown = {}, token?: string) {
    const r = await fetch(this.matcherUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await r.json()) as any;
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }

  // ------------------------------------------------------------ accounts

  async fund(a: Actor, usdc: bigint) {
    await this.anvilRpc("anvil_setBalance", [a.address, "0x56BC75E2D63100000"]);
    await this.mined(await this.write(this.owner, this.token, tokenAbi, "transfer", [a.address, usdc * USDC]));
    await this.mined(await this.write(a, this.token, tokenAbi, "approve", [this.clearing, usdc * USDC]));
    await this.mined(await this.write(a, this.clearing, clearingAbi, "deposit", [usdc * USDC]));
  }

  async withSession(a: Actor, ttl = 24 * 3600) {
    a.session = privateKeyToAccount(generatePrivateKey());
    const base = Math.max(Math.floor(Date.now() / 1000), Number((await this.pub.getBlock({ blockTag: "latest" })).timestamp));
    const expiry = BigInt(base + ttl);
    await this.mined(await this.write(a, this.clearing, clearingAbi, "authorizeSession", [a.session.address, expiry]));
    await this.login(a);
    this.sessionActors.push(a);
    return a;
  }

  async login(a: Actor) {
    const signer = a.session ?? privateKeyToAccount(a.key);
    const ts = Date.now();
    const signature = await signer.signMessage({ message: loginMessage(a.address, signer.address, ts) });
    const r = await this.rpc("private/login", { account: a.address, signer: signer.address, timestamp: ts, signature });
    a.token = r.token;
  }

  /**
   * Log in with the account's main key, keeping its session key for signing.
   * A revoked session key's own tokens are refused, so tests read such an
   * account this way.
   */
  async loginMain(a: Actor) {
    const main = privateKeyToAccount(a.key);
    const ts = Date.now();
    const signature = await main.signMessage({ message: loginMessage(a.address, main.address, ts) });
    a.token = (await this.rpc("private/login", { account: a.address, signer: main.address, timestamp: ts, signature })).token;
  }

  async trader(usdc: bigint) {
    const a = this.actor();
    await this.fund(a, usdc);
    return this.withSession(a);
  }

  // ------------------------------------------------------------- series

  async list(expiry: number, strike: number, isCall: boolean) {
    const r = await this.mined(await this.write(this.owner, this.clearing, clearingAbi, "listSeries", [BigInt(expiry), BigInt(strike), isCall]));
    const ev = parseEventLogs({ abi: clearingAbi, logs: r.logs, eventName: "SeriesListed" })[0] as any;
    const id = Number(ev.args.seriesId);
    const name = instrumentName(expiry, strike, isCall);
    for (let i = 0; i < 60; i++) {
      const all = (await this.rpc("public/get_all_instruments")) as any[];
      if (all.some((x) => x.instrument_name === name)) break;
      await sleep(150);
    }
    return { id, name, expiry, strike, isCall };
  }

  /** Pin a fresh index and marks (status ok) for the given instruments. */
  async feed(marks: { name: string; mark: number }[], index = 60_000, opts: { indexAge?: number; ivAge?: number; ivSource?: string } = {}) {
    const now = Math.floor(Date.now() / 1000);
    await this.rpc("dev/set_feed", {
      index,
      index_time: now - (opts.indexAge ?? 0),
      iv_source: opts.ivSource ?? "local_fixture_exact",
      iv_time: now - (opts.ivAge ?? 0),
      marks: marks.map((m) => ({ instrument_name: m.name, mark: m.mark })),
    });
  }

  // -------------------------------------------------------------- orders

  private nonce = BigInt(Date.now()) * 1000n;

  async order(
    a: Actor,
    s: { id: number; expiry: number },
    o: { isBuy: boolean; lots: number; price: number; tif?: "gtc" | "ioc"; reduceOnly?: boolean; main?: boolean; nonce?: bigint; expiry?: number },
  ) {
    const signer = o.main || !a.session ? privateKeyToAccount(a.key) : a.session;
    const epoch = (await this.pub.readContract({ address: this.clearing, abi: clearingAbi, functionName: "epoch", args: [a.address] })) as bigint;
    const order: Order = {
      account: a.address,
      signer: signer.address,
      seriesId: BigInt(s.id),
      isBuy: o.isBuy,
      lots: BigInt(o.lots),
      limitPrice: BigInt(o.price),
      tif: o.tif === "ioc" ? TIF.IOC : TIF.GTC,
      reduceOnly: !!o.reduceOnly,
      nonce: o.nonce ?? this.nonce++,
      epoch,
      // Later of wall clock and chain time: tests that warp the chain still sign live orders.
      expiry: BigInt(o.expiry ?? Math.min(s.expiry - 60, Math.max(Math.floor(Date.now() / 1000), Number((await this.pub.getBlock({ blockTag: "latest" })).timestamp)) + 3600)),
    };
    const signature = await signer.signTypedData({ domain: eip712Domain(this.clearing), types: ORDER_TYPES, primaryType: "Order", message: order });
    const r = await this.rpc("private/order", { order: orderToJson(order), signature }, a.token);
    return { ...r, nonce: order.nonce, signed: order, signature };
  }

  async balance(a: Actor) {
    return this.rpc("private/get_balance", {}, a.token);
  }

  async book(name: string) {
    return this.rpc("public/get_order_book", { instrument_name: name });
  }

  async orders(a: Actor) {
    return (await this.rpc("private/get_orders", { limit: 200 }, a.token)) as any[];
  }

  async orderStatus(a: Actor, nonce: bigint) {
    return (await this.orders(a)).find((o) => o.nonce === nonce.toString());
  }

  /** Wait until every matched fill reached the chain. */
  async settled(ms = 15_000) {
    const t0 = Date.now();
    for (;;) {
      const st = await this.rpc("dev/status");
      if (st.queue === 0 && !st.in_flight && !st.recovering) return st;
      if (Date.now() - t0 > ms) throw new Error("fills did not settle");
      await sleep(150);
    }
  }

  async position(a: Actor, seriesId: number): Promise<bigint> {
    return (await this.pub.readContract({ address: this.clearing, abi: clearingAbi, functionName: "position", args: [BigInt(seriesId), a.address] })) as bigint;
  }

  async chainBalance(a: Actor): Promise<{ balance: bigint; locked: bigint }> {
    const [b, l] = await Promise.all([
      this.pub.readContract({ address: this.clearing, abi: clearingAbi, functionName: "balance", args: [a.address] }),
      this.pub.readContract({ address: this.clearing, abi: clearingAbi, functionName: "locked", args: [a.address] }),
    ]);
    return { balance: b as bigint, locked: l as bigint };
  }

  async anvilRpc(method: string, params: unknown[] = []) {
    return this.pub.request({ method, params } as any);
  }
}

export const later = (sec: number) => Math.floor(Date.now() / 1000) + sec;
export { sleep };
