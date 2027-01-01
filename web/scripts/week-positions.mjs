// Sends the positions the weekly path needs (web/lib/early/weeklyStore.ts) to
// the site: every opening and settlement of a stretch of blocks, read from the
// logs. It runs apart from the site, on an endpoint of its own, so the keeper's
// and the site's request budgets carry none of it. Read only on chain.
//
//   WEEK_RPC_URL=... EARLY_WEEK_TOKEN=... node web/scripts/week-positions.mjs \
//     --site https://www.writ.fi --from-block 12345678 [--state <file>] [--send]
//
// Without --send it reads and says what it would send. There is no default
// endpoint. It stops CONFIRMATIONS blocks behind the head and prints the block
// to go on from; sending the same stretch again changes nothing.
//
// With --state that block is kept in the file as each stretch is sent, and the
// next run goes on from it: --from-block is for the first run only. Fridays from
// 07:30 to 09:00 UTC, around the settlement, it does nothing and ends well.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { createPublicClient, http, parseAbiItem } from "viem";

const CHAIN_ID = 91342;
const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const send = process.argv.includes("--send");
const site = arg("site");
const rpc = process.env.WEEK_RPC_URL;
const token = process.env.EARLY_WEEK_TOKEN;
const state = arg("state");
const start = state && existsSync(state) ? readFileSync(state, "utf8").trim() : arg("from-block");
if (!rpc || !site || !/^\d+$/.test(start ?? "") || (send && !token)) {
  console.error("usage: WEEK_RPC_URL=... EARLY_WEEK_TOKEN=... week-positions.mjs --site <url> --from-block <n> [--state <file>] [--send]");
  process.exit(2);
}
/** The desk settles every position at Friday's fixing: nothing here adds to that hour. --now is for the tests. */
const settling = (now = arg("now") ? new Date(arg("now")) : new Date()) => {
  const min = now.getUTCHours() * 60 + now.getUTCMinutes();
  return now.getUTCDay() === 5 && min >= 7 * 60 + 30 && min < 9 * 60;
};
if (settling()) {
  console.log(JSON.stringify({ waiting: "the settlement hour", next: start }));
  process.exit(0);
}

const RANGE = BigInt(arg("range") ?? 5_000);
const CONFIRMATIONS = BigInt(arg("confirmations") ?? 900);
const PAUSE_MS = Number(arg("pause") ?? 250);
const BUSY_MS = Number(arg("busy") ?? 10_000);
const AT_ONCE = 1000;

const written = parseAbiItem(
  "event OptionWritten(uint256 indexed id, address indexed writer, address indexed maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium)",
);
const settled = parseAbiItem(
  "event OptionSettled(uint256 indexed id, address indexed writer, uint64 settlementPrice, bool assigned, uint128 intrinsicUsdc, bool viaFallback)",
);
const client = createPublicClient({ transport: http(rpc, { timeout: 20_000, retryCount: 3 }) });
if ((await client.getChainId()) !== CHAIN_ID) throw new Error("that endpoint is on another chain");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (body, tries = 10) => {
  const res = await fetch(new URL("/api/early/week/positions", site), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ chainId: CHAIN_ID, contract: CORE, ...body }),
  });
  const answer = await res.json().catch(() => ({}));
  // The site takes so many calls a minute; a long stretch read for the first time meets that limit.
  if (res.status === 429 && tries > 1) {
    await wait(BUSY_MS);
    return post(body, tries - 1);
  }
  if (!res.ok) throw new Error(`the site answered ${res.status}: ${answer.error ?? ""}`);
  return answer;
};

const head = (await client.getBlockNumber()) - CONFIRMATIONS;
const time = async (n) => Number((await client.getBlock({ blockNumber: n })).timestamp);
let from = BigInt(start);
/** The last block before the stretch: what the one before it was read up to. */
let before = from <= head ? await time(from - 1n) : 0;
let total = 0;
/** Blocks asked for at once: RANGE, or fewer where they hold too much. */
let size = RANGE;
while (from <= head && !settling()) {
  const to = from + size - 1n < head ? from + size - 1n : head;
  let logs;
  try {
    logs = await client.getLogs({ address: CORE, events: [written, settled], fromBlock: from, toBlock: to, strict: true });
  } catch (err) {
    // An endpoint gives so many logs at once: around a settlement a stretch can hold more. Half of it, then.
    if (to === from || !/exceed|too many|too large|limit/i.test(`${err?.details ?? ""} ${err?.message ?? ""}`)) throw err;
    size = (to - from + 1n) / 2n;
    await wait(PAUSE_MS);
    continue;
  }
  size = size * 2n < RANGE ? size * 2n : RANGE;
  const last = await time(to);
  // Block times never repeat, so a stretch as many seconds long as it has blocks has one each second.
  const even = last - before === Number(to - from) + 1;
  const times = new Map();
  const timeOf = async (n) => {
    if (even) return before + 1 + Number(n - from);
    if (!times.has(n)) times.set(n, await time(n));
    return times.get(n);
  };
  const positions = [];
  const endings = [];
  for (const l of logs) {
    const at = await timeOf(l.blockNumber);
    const id = String(l.args.id);
    if (l.eventName === "OptionWritten") positions.push({ id, writer: l.args.writer, openedAt: at, expiry: Number(l.args.expiry) });
    else endings.push({ id, ended: "settled", endedAt: at });
  }
  if (send) {
    for (let i = 0; i < positions.length; i += AT_ONCE) await post({ positions: positions.slice(i, i + AT_ONCE) });
    for (let i = 0; i < endings.length; i += AT_ONCE) await post({ endings: endings.slice(i, i + AT_ONCE) });
    // Only now: everything up to this block's second is there.
    await post({ from: before, through: last });
    if (state) {
      writeFileSync(`${state}.new`, String(to + 1n));
      renameSync(`${state}.new`, state);
    }
  }
  total += positions.length;
  console.log(JSON.stringify({ blocks: [String(from), String(to)], opened: positions.length, settled: endings.length, through: new Date(last * 1000).toISOString(), sent: send }));
  from = to + 1n;
  before = last;
  await wait(PAUSE_MS);
}
console.log(JSON.stringify({ opened: total, next: String(from) }));
