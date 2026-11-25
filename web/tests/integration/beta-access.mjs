// Integration checks for the controlled beta, against a running production
// build (`next start`) on a local GIWA Sepolia fork. Not part of `pnpm test`:
// it needs the servers below, and it mints sessions with the test secret.
//
//   1. node web/tests/integration/beta-access.mjs setup <dir> <rpc>   writes <dir>/beta-it.env and .json
//   2. start anvil (fork), then the app with that env file loaded:  next start -p 3223
//      (build it with the same file loaded: COMING_SOON is fixed at build time)
//   3. node web/tests/integration/beta-access.mjs open <dir>          the gate, limits, nonces, errors
//   4. node web/tests/integration/beta-access.mjs position <dir>      three quotes on one nonce: one position
//   5. restart the app with BETA_STATUS=closed, then after its fixing:
//      node web/tests/integration/beta-access.mjs closed <dir>        closed beta: no quotes, still settles
//
// The cohort runs with BETA_MAX_OPEN=1, the starting value. Writers are random
// addresses nobody holds a key for, so a quote signed here cannot be used on
// the real chain. The fork is local: nothing reaches GIWA.

import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { createPublicClient, encodeFunctionData, erc20Abi, getAddress, http as rpcHttp, parseAbi } from "viem";

const [mode, dir, rpcArg] = process.argv.slice(2);
if (!mode || !dir) {
  console.error("usage: beta-access.mjs <setup|open|position|closed> <dir> [rpc]");
  process.exit(2);
}
const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const MAKER = "0xD8654bB768b3D37bCf0f4211743a8149481E1eEa";
const USDC = "0x0b76264Bb1eD80e5FB219828464d0C809567e309";
const coreAbi = parseAbi([
  "function makers(address) view returns (address signer, uint128 usdcFree, uint128 usdcReserved, uint128 btcFree, uint128 btcReserved, bool active, uint128 maxPremiumPerBtc)",
  "function getPosition(uint256 id) view returns ((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium, uint64 settlementPrice, bool assigned, uint8 state))",
  "function writeOption((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 premium, uint64 quoteDeadline, uint256 nonce) q, bytes signature)",
  "function getWriterPositionIds(address writer) view returns (uint256[])",
  "error NonceAlreadyUsed()",
  "error QuoteExpired()",
]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quoteArgs = (quote, signature) => [
  {
    writer: quote.writer,
    maker: quote.maker,
    isPut: quote.isPut,
    strike: BigInt(quote.strike),
    qty: BigInt(quote.qty),
    expiry: BigInt(quote.expiry),
    premium: BigInt(quote.premium),
    quoteDeadline: BigInt(quote.quoteDeadline),
    nonce: BigInt(quote.nonce),
  },
  signature,
];
const faucetAbi = parseAbi(["function faucet()"]);
const addr = (label) => getAddress("0x" + createHash("sha256").update(`writ-beta-it:${label}`).digest("hex").slice(0, 40));

// ---------------------------------------------------------------- setup
if (mode === "setup") {
  const rpc = rpcArg ?? "http://127.0.0.1:8545";
  const client = createPublicClient({ transport: rpcHttp(rpc) });
  const m = await client.readContract({ address: CORE, abi: coreAbi, functionName: "makers", args: [MAKER] });
  const usdcFree = Number(m[1]) / 1e6;
  // Room above the floor for three 0.0003 BTC calls at $70,000 (21 USDC each,
  // plus premiums and a few small put premiums held at the time), not four.
  const floorUsdc = Math.floor((usdcFree - 3 * 21 - 10) * 1e6) / 1e6;
  const cfg = {
    secret: "it-session-secret-not-for-production-0123456789",
    betaCode: "it-beta-code-not-for-production",
    team: addr("team"),
    members: Array.from({ length: 8 }, (_, i) => addr(`member-${i}`)),
    opener: addr("opener"),
    outsider: addr("outsider"),
    floorUsdc,
  };
  writeFileSync(path.join(dir, "beta-it.json"), JSON.stringify(cfg, null, 2));
  const env = {
    COMING_SOON: "true",
    SESSION_SECRET: cfg.secret,
    BETA_CODE: cfg.betaCode,
    TEST_WRITERS: cfg.team,
    BETA_WRITERS: [...cfg.members, cfg.opener].join(","),
    BETA_COHORT: "it-cohort",
    BETA_STATUS: "open",
    BETA_MAX_QTY_BTC: "0.0003",
    BETA_MAX_OPEN: "1",
    BETA_FLOOR_USDC: String(floorUsdc),
    BETA_FLOOR_BTC: "0.05",
    TEST_EXPIRY_MINUTES: "23",
    MAKER_ENDPOINTS: "http://127.0.0.1:4013/api/quote",
    RFQ_WINDOW_MS: "800",
    CRON_SECRET: "",
    DATABASE_URL: "",
    POSTGRES_URL: "",
    EARLY_ADMIN_TOKEN: "",
    X_API_KEY: "",
    X_API_SECRET: "",
    X_ACCESS_TOKEN: "",
    X_ACCESS_TOKEN_SECRET: "",
    X_CLIENT_ID: "",
    X_CLIENT_SECRET: "",
  };
  writeFileSync(path.join(dir, "beta-it.env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  console.log(`setup: maker has ${usdcFree} USDC free; floor ${floorUsdc} leaves room for three 21 USDC calls, not four.`);
  process.exit(0);
}

const cfg = JSON.parse(readFileSync(path.join(dir, "beta-it.json"), "utf8"));
const SERVER = process.env.SERVER ?? "http://127.0.0.1:3223";
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8545";
const PROXY_MODE = process.env.PROXY_MODE_FILE; // the lag proxy's mode.json, for the RPC fault check

const sessionFor = (wallet) => {
  const payload = Buffer.from(JSON.stringify({ a: wallet.toLowerCase(), e: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  return `writ_early=${payload}.${createHmac("sha256", cfg.secret).update(payload).digest("base64url")}`;
};
const betaCookie = `writ_beta=${createHash("sha256").update(`writ-beta:${cfg.betaCode}`).digest("base64url")}`;

async function call(p, cookie) {
  const res = await fetch(SERVER + p, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const q = (route, writer, { isPut = true, strike, qty = 0.0003, expiry }) =>
  `/api/${route}?writer=${writer}&isPut=${isPut}&strike=${strike}&qty=${qty}&expiry=${expiry}`;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
};
const pageLocked = async (cookie) => {
  const r = await call("/earn", cookie);
  return typeof r.body === "string" && /opens to early access members first/.test(r.body);
};

// The fake outside maker: records what reaches it, never bids.
const reached = [];
const maker = http.createServer((req, res) => {
  reached.push(new URL(req.url, "http://x").searchParams.get("writer")?.toLowerCase());
  res.writeHead(503, { "content-type": "application/json" });
  res.end('{"error":"no bid"}');
});
await new Promise((r) => maker.listen(4013, "127.0.0.1", r));

const market = (await call("/api/market")).body;
const friday = market.expiries[0];
const spot = market.spot.usd;
const putStrike = Math.floor(spot / 1000) * 1000 - 2000;
const testMode = async (wallet) => (await call(`/api/test-mode?writer=${wallet}`, sessionFor(wallet))).body;

if (mode === "open") {
  const [m0, m1, m2, m3, m4, m5, m6, m7] = cfg.members;

  // ---- just after a restart: quotes signed before it are unknown here, so cohort quotes wait
  const from = Date.parse((await call("/api/health")).body.checks.beta.quotesFrom);
  if (Date.now() < from - 1_000) {
    const early = await call(q("rfq", m0, { strike: putStrike, expiry: friday }), sessionFor(m0));
    check(
      "just after a restart, cohort quotes wait until earlier quotes have run out",
      early.status === 503 && early.body.code === "limits_unavailable",
      `${early.status} ${early.body.code}`,
    );
  } else {
    console.log("skip restart check (the server has been up longer than one quote lifetime)");
  }
  // Wait in chain time, the clock the guard reads (a fork's can run a few seconds behind).
  const chain = createPublicClient({ transport: rpcHttp(RPC) });
  while (Number((await chain.getBlock()).timestamp) * 1000 <= from + 1_000) await sleep(500);

  // ---- who may ask
  let r = await call(q("rfq", m0, { strike: putStrike, expiry: friday }));
  check("no session: refused before any maker is asked", r.status === 401 && r.body.code === "signin", `${r.status} ${r.body.code}`);
  r = await call(q("quote", m0, { strike: putStrike, expiry: friday }));
  check("no session: the house quote endpoint refuses too", r.status === 401 && r.body.code === "signin");
  r = await call(q("rfq", m0, { strike: putStrike, expiry: friday }), betaCookie);
  check("beta link alone opens the pages but gives no quote", r.status === 401 && !(await pageLocked(betaCookie)));
  r = await call(q("rfq", m1, { strike: putStrike, expiry: friday }), sessionFor(m0));
  check("signed in as one wallet, asking for another: refused", r.status === 401 && r.body.code === "wrong_wallet");
  r = await call(q("rfq", cfg.outsider, { strike: putStrike, expiry: friday }), sessionFor(cfg.outsider));
  check("signed in but not in the cohort: refused", r.status === 403 && r.body.code === "not_selected");
  check("not in the cohort: the desk pages stay locked", await pageLocked(sessionFor(cfg.outsider)));
  check("in the cohort: the desk pages open", !(await pageLocked(sessionFor(m0))));
  check("nothing refused so far reached the outside maker", reached.length === 0, `reached ${reached.length}`);

  // ---- what the cohort may be quoted
  r = await call(q("rfq", m0, { strike: putStrike, expiry: friday }), sessionFor(m0));
  check("cohort: a small Friday put is quoted", r.status === 200 && !!r.body.signature, `${r.status} ${r.body.error ?? ""}`);
  check(
    "cohort: quoted by this desk's maker alone, the outside maker is not asked",
    r.body.makersAsked === 1 && !reached.includes(m0.toLowerCase()),
  );
  r = await call(q("rfq", m1, { strike: putStrike, expiry: friday, qty: 0.01 }), sessionFor(m1));
  check("cohort: the normal ticket's 0.01 BTC is refused by size", r.status === 422 && /at most 0.0003 BTC/.test(r.body.error));
  const tm = await testMode(m1);
  check("cohort: test mode is on, out of the money only", tm.enabled && tm.tier === "cohort" && tm.inTheMoney === false && tm.maxQtyBtc === 0.0003);
  check("test mode says until when its fixing can be quoted", tm.quoteUntil > Date.now() / 1000 && tm.quoteUntil < tm.expiry);
  const otmPut = Math.floor(spot / 100) * 100 - 100;
  const itmPut = Math.ceil((spot * 1.01) / 100) * 100;
  r = await call(q("rfq", m1, { strike: otmPut, expiry: tm.expiry }), sessionFor(m1));
  check("cohort: a short put just out of the money is quoted", r.status === 200, `${r.status} ${r.body.error ?? ""}`);
  r = await call(q("rfq", m2, { strike: itmPut, expiry: tm.expiry }), sessionFor(m2));
  check("cohort: a short put in the money is refused", r.status === 422 && /below spot/.test(r.body.error));
  const outsiderMode = (await call(`/api/test-mode?writer=${cfg.team}`, sessionFor(cfg.outsider))).body;
  check("test mode answers nothing about a wallet that is not signed in", outsiderMode.enabled === false);
  const teamMode = await testMode(cfg.team);
  r = await call(q("rfq", cfg.team, { strike: itmPut, expiry: teamMode.expiry, qty: 0.0005 }), sessionFor(cfg.team));
  check("team: a short put in the money is still quoted", r.status === 200 && teamMode.inTheMoney === true, `${r.status} ${r.body.error ?? ""}`);
  check("team: the RFQ still asks the outside maker", reached.includes(cfg.team.toLowerCase()));

  // ---- one wallet at maxOpen 1: every quote it holds is on one nonce, so at most one can land
  const k = (s) => call(q("rfq", m6, { strike: s, expiry: friday }), sessionFor(m6));
  const refreshes = [];
  for (let i = 0; i < 3; i++) refreshes.push(await k(putStrike));
  const nonce6 = new Set(refreshes.map((x) => x.body?.quote?.nonce));
  check(
    "a ticket refreshed three times: three quotes, one nonce",
    refreshes.every((x) => x.status === 200) && nonce6.size === 1,
    refreshes.map((x) => x.status).join(","),
  );
  const other = await k(putStrike - 500);
  check(
    "at its limit, the wallet's next question is quoted on that same nonce",
    other.status === 200 && nonce6.has(other.body.quote.nonce),
    `${other.status} ${other.body.code ?? ""}`,
  );
  const pair = await Promise.all([k(putStrike - 1000), k(putStrike - 1000)]);
  check(
    "two parallel requests for one ticket: both quoted, on that nonce still",
    pair.every((x) => x.status === 200 && nonce6.has(x.body.quote.nonce)),
    pair.map((x) => x.status).join(","),
  );

  // ---- capacity: three calls fit above the floor, and parallel requests cannot share them
  const callStrike = Math.max(70000, Math.ceil(spot / 1000) * 1000 + 1000);
  const callers = [m0, m1, m2, m3, m4, m5];
  const callReq = (w) => call(q("rfq", w, { isPut: false, strike: callStrike, expiry: friday }), sessionFor(w));
  const burst = await Promise.all(callers.map(callReq));
  const ok = burst.filter((x) => x.status === 200).length;
  const full = burst.filter((x) => x.status === 409 && x.body.code === "capacity").length;
  check("six parallel calls, room for three: exactly three are quoted", ok === 3 && full === 3, `${ok} quoted, ${full} full`);
  const first = burst.findIndex((x) => x.status === 200);
  const again = await callReq(callers[first]);
  check(
    "a retry of a held ticket is quoted again, on its nonce",
    again.status === 200 && again.body.quote?.nonce === burst[first].body.quote.nonce,
    `${again.status} ${again.body.code ?? ""}`,
  );
  const health = (await call("/api/health")).body;
  check(
    "health counts the held slots",
    health.checks.beta.held.slots >= 4 && health.checks.beta.members === 9,
    JSON.stringify(health.checks.beta.held),
  );

  // ---- failures stay closed and say so
  const me = await call("/api/early/me", sessionFor(m0));
  const status = await call("/api/beta/status", sessionFor(m0));
  check("database down: early access says so", me.status === 503);
  check("database down: the beta status still answers", status.status === 200 && status.body.state === "eligible");
  if (PROXY_MODE) {
    writeFileSync(PROXY_MODE, JSON.stringify({ lag: 0, failAllCalls: true }));
    await new Promise((r) => setTimeout(r, 4500)); // the book cache is four seconds
    r = await call(q("rfq", m7, { strike: putStrike - 3000, expiry: friday }), sessionFor(m7));
    writeFileSync(PROXY_MODE, JSON.stringify({ lag: 0 }));
    check("chain unreadable: no quote, a clear retry message", r.status === 503 && r.body.code === "limits_unavailable", `${r.status} ${r.body.code}`);
  } else {
    console.log("skip chain-fault check (PROXY_MODE_FILE not set)");
  }

  // ---- the keeper never runs twice at once
  const runs = await Promise.all([1, 2, 3].map(() => call("/api/cron/settle")));
  const skipped = runs.filter((x) => x.body?.skipped).length;
  check("three keeper calls at once: one runs, the others skip", skipped === 2, `${skipped} skipped`);
}

if (mode === "position") {
  // maxOpen 1, on the fork, from a cohort wallet nobody holds a key for: three
  // live quotes (a ticket, its refresh, another strike) and only one can land.
  const w = cfg.opener;
  const client = createPublicClient({ transport: rpcHttp(RPC) });
  const cast = (...a) =>
    execFileSync(process.env.CAST ?? "cast", [...a, "--rpc-url", RPC], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (x) => encodeFunctionData({ abi: coreAbi, functionName: "writeOption", args: quoteArgs(x.quote, x.signature) });
  cast("rpc", "anvil_impersonateAccount", w);
  cast("rpc", "anvil_setBalance", w, "0xDE0B6B3A7640000");
  cast("send", "--unlocked", "--from", w, USDC, encodeFunctionData({ abi: faucetAbi, functionName: "faucet" }));
  // Allowance for several positions, so a refusal below can only be the nonce.
  cast("send", "--unlocked", "--from", w, USDC, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [CORE, 1_000_000_000n] }));

  const tm = await testMode(w);
  const strike = Math.floor(spot / 100) * 100 - 100;
  const ask = (s) => call(q("rfq", w, { strike: s, expiry: tm.expiry }), sessionFor(w));
  const quotes = [await ask(strike), await ask(strike), await ask(strike - 100)];
  const nonces = new Set(quotes.map((x) => x.body?.quote?.nonce));
  check(
    "the opener holds three live quotes, all on one nonce",
    quotes.every((x) => x.status === 200) && nonces.size === 1,
    quotes.map((x) => `${x.status}${x.body.code ? " " + x.body.code : ""}`).join(", "),
  );
  if (quotes.every((x) => x.status === 200)) {
    const [a, b, c] = quotes.map((x) => x.body);
    const receipt = JSON.parse(cast("send", "--unlocked", "--from", w, CORE, write(a), "--json"));
    const written = receipt.logs.find((l) => l.address.toLowerCase() === CORE.toLowerCase());
    const id = BigInt(written.topics[1]);
    check("the first quote opens a position on the fork", receipt.status === "0x1", `id ${id}, expiry ${new Date(Number(a.quote.expiry) * 1000).toISOString()}`);

    for (const [name, x] of [["its refresh", b], ["the other strike's quote", c]]) {
      let reason = "it went through";
      try {
        await client.simulateContract({ account: w, address: CORE, abi: coreAbi, functionName: "writeOption", args: quoteArgs(x.quote, x.signature) });
      } catch (e) {
        reason = /NonceAlreadyUsed/.test(String(e?.message)) ? "NonceAlreadyUsed" : String(e?.shortMessage ?? e?.message).split("\n")[0];
      }
      check(`${name} cannot open a second position`, reason === "NonceAlreadyUsed", reason);
      // Sent anyway, with the gas set so nothing stops it before the chain does.
      try {
        cast("send", "--unlocked", "--from", w, "--gas-limit", "900000", CORE, write(x));
      } catch {
        // a reverted transaction: the count below is what matters
      }
    }
    const ids = await client.readContract({ address: CORE, abi: coreAbi, functionName: "getWriterPositionIds", args: [w] });
    check("on chain: the wallet has exactly one position", ids.length === 1, `${ids.length} position(s)`);

    await sleep(3_500); // past the server's three-second cache of this wallet's read
    const next = await ask(strike - 200);
    check(
      "with that one open and maxOpen 1, no new quote until it is settled",
      next.status === 409 && next.body.code === "wallet_limit",
      `${next.status} ${next.body.code ?? ""}`,
    );
    writeFileSync(path.join(dir, "position.json"), JSON.stringify({ id: String(id), expiry: Number(a.quote.expiry), writer: w }));
  }
}

if (mode === "closed") {
  const p = JSON.parse(readFileSync(path.join(dir, "position.json"), "utf8"));
  const w = p.writer;
  let r = await call(q("rfq", w, { strike: putStrike, expiry: friday }), sessionFor(w));
  check("closed beta: no new quote, and it says why", r.status === 403 && r.body.code === "closed");
  const st = await call("/api/beta/status", sessionFor(w));
  check("closed beta: status says closed", st.body.state === "closed");
  check("closed beta: Portfolio still opens for the wallet", !(await (async () => {
    const page = await call("/positions", sessionFor(w));
    return typeof page.body === "string" && /will live here once the desk opens/.test(page.body);
  })()));
  const wait = p.expiry + 65 - Math.floor(Date.now() / 1000);
  if (wait > 0) {
    console.log(`waiting ${wait}s for the fixing at ${new Date(p.expiry * 1000).toISOString()}`);
    await new Promise((res) => setTimeout(res, wait * 1000));
  }
  r = await call(`/api/settlement?expiry=${p.expiry}&id=${p.id}`);
  check("closed beta: the settlement data is served", r.status === 200 && r.body.updates?.length === 1, `${r.status}`);
  r = await call("/api/cron/settle");
  const settled = r.body.settled?.some((s) => s.ids.includes(p.id));
  check("closed beta: the keeper settles the position", settled, JSON.stringify(r.body.failed ?? []).slice(0, 160));
  const client = createPublicClient({ transport: rpcHttp(RPC) });
  const pos = await client.readContract({ address: CORE, abi: coreAbi, functionName: "getPosition", args: [BigInt(p.id)] });
  check("on chain: the position is settled", pos.state === 2, `state ${pos.state}, assigned ${pos.assigned}`);
}

maker.close();
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
