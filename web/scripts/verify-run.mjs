// Checks a run of positions on GIWA Sepolia from the chain alone, with no key and
// nothing from this app: for each opening, what the writer locked and was paid;
// for each settlement, the Pyth price it used, whether that was the first tick at
// or after the expiry, and what the writer got back. Ends with the contract's
// solvency at one block. Prints Markdown, ready to paste as evidence, and exits
// with 1 if any check fails, so it can gate a script.
//
//   node web/scripts/verify-run.mjs <tx hash> [<tx hash> ...]
//
// Pass the hashes of the writeOption, settle and settleMany transactions of the
// run, in any order. A settlement is judged by the contract and oracle as they
// stood in its own block. RPC_URL overrides the public GIWA Sepolia endpoint,
// which keeps past state.

import { createPublicClient, decodeAbiParameters, decodeEventLog, decodeFunctionData, formatUnits, http, parseAbi } from "viem";

/** The GIWA Sepolia deployment, as in web/lib/deployments.ts. */
const CORE = "0xca0470B69c5fb9f28C64d65228f3e4879b85b4F2";
const USDC = "0x0b76264Bb1eD80e5FB219828464d0C809567e309";
const BTC = "0xD23c5fA0f4029874be6338fdaDC66e81709DAbFf";
const BTC_USD_FEED = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const EXPLORER = "https://sepolia-explorer.giwa.io/tx/";

const coreAbi = parseAbi([
  "function writeOption((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 premium, uint64 quoteDeadline, uint256 nonce) q, bytes signature)",
  "function settle(uint256 id, bytes oracleData)",
  "function settleMany(uint256[] ids, bytes oracleData)",
  "function getPosition(uint256 id) view returns ((address writer, address maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium, uint64 settlementPrice, bool assigned, uint8 state))",
  "function oracle() view returns (address)",
  "function makerUsdcFree() view returns (uint256)",
  "function makerUsdcReserved() view returns (uint256)",
  "function writerUsdcCollateral() view returns (uint256)",
  "function makerBtcFree() view returns (uint256)",
  "function makerBtcReserved() view returns (uint256)",
  "function writerBtcCollateral() view returns (uint256)",
  "event OptionWritten(uint256 indexed id, address indexed writer, address indexed maker, bool isPut, uint64 strike, uint64 qty, uint64 expiry, uint128 collateral, uint128 premium)",
  "event OptionSettled(uint256 indexed id, address indexed writer, uint64 settlementPrice, bool assigned, uint128 intrinsicUsdc, bool viaFallback)",
]);
const tokenAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function balanceOf(address) view returns (uint256)",
]);
const adapterAbi = parseAbi(["function settlementWindow() view returns (uint64)"]);

const client = createPublicClient({ transport: http(process.env.RPC_URL || "https://sepolia-rpc.giwa.io") });
const read = (address, abi, functionName, args, blockNumber) =>
  client.readContract({ address, abi, functionName, args, blockNumber });

const usd = (v1e8) => `$${formatUnits(v1e8, 8)}`;
const usdc = (v) => `${formatUnits(v, 6)} USDC`;
const btc = (v) => `${formatUnits(v, 8)} BTC`;
const signed = (v, fmt) => (v < 0n ? `−${fmt(-v)}` : `+${fmt(v)}`);
const utc = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
/** Mirror of OptionMath.notionalUsdc: strike (1e8) x qty (1e8) -> USDC (1e6), rounded up. */
const notional = (strike, qty) => (strike * qty + 10n ** 10n - 1n) / 10n ** 10n;

const failures = [];
let checks = 0;
/** One check: counted, and named in the summary if it fails. */
function check(pass, what) {
  checks++;
  if (!pass) failures.push(what);
  return pass ? "yes" : "**NO**";
}

/** What `who` gained (negative: gave) of USDC and BTC in one receipt, from its Transfer logs. */
function moved(receipt, who) {
  const out = { usdc: 0n, btc: 0n };
  for (const log of receipt.logs) {
    const token = log.address.toLowerCase();
    if (token !== USDC.toLowerCase() && token !== BTC.toLowerCase()) continue;
    let e;
    try {
      e = decodeEventLog({ abi: tokenAbi, data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    if (e.eventName !== "Transfer") continue;
    const key = token === USDC.toLowerCase() ? "usdc" : "btc";
    if (e.args.to.toLowerCase() === who.toLowerCase()) out[key] += e.args.value;
    if (e.args.from.toLowerCase() === who.toLowerCase()) out[key] -= e.args.value;
  }
  return out;
}

function coreEvents(receipt, name) {
  const found = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== CORE.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: coreAbi, data: log.data, topics: log.topics });
      if (e.eventName === name) found.push(e.args);
    } catch {
      // another event
    }
  }
  return found;
}

/** The BTC/USD price message inside a Pyth accumulator update, read as the adapter reads it. */
function pythMessage(hex) {
  const b = Buffer.from(hex.replace(/^0x/, ""), "hex");
  if (b.subarray(0, 4).toString("latin1") !== "PNAU") throw new Error("not a Pyth accumulator update");
  let o = 6;
  o += 1 + b[o];
  if (b[o] !== 0) throw new Error("not a Wormhole Merkle update");
  o += 1;
  o += 2 + b.readUInt16BE(o);
  const count = b[o];
  o += 1;
  for (let i = 0; i < count; i++) {
    const size = b.readUInt16BE(o);
    o += 2;
    const m = b.subarray(o, o + size);
    if (m[0] === 0 && m.subarray(1, 33).toString("hex") === BTC_USD_FEED) {
      return {
        price: m.readBigInt64BE(33),
        expo: m.readInt32BE(49),
        publishTime: m.readBigUInt64BE(53),
        prevPublishTime: m.readBigUInt64BE(61),
      };
    }
    o += size;
    o += 1 + b[o] * 20;
  }
  throw new Error("no BTC/USD message in the update");
}

const to1e8 = (price, expo) => (expo + 8 >= 0 ? price * 10n ** BigInt(expo + 8) : price / 10n ** BigInt(-(expo + 8)));

function opening(hash, receipt) {
  const written = coreEvents(receipt, "OptionWritten");
  check(written.length > 0, `${hash}: no OptionWritten event`);
  const lines = [];
  for (const w of written) {
    const got = moved(receipt, w.writer);
    const want = w.isPut ? { usdc: w.premium - w.collateral, btc: 0n } : { usdc: w.premium, btc: -w.collateral };
    lines.push(
      `### Opened #${w.id}: ${w.isPut ? "cash-secured put" : "covered call"}, ${btc(w.qty)} at ${usd(w.strike)}`,
      "",
      `[${hash}](${EXPLORER}${hash}), block ${receipt.blockNumber}, by \`${w.writer}\``,
      "",
      "| | Value |",
      "| --- | --- |",
      `| Expiry | ${utc(w.expiry)} |`,
      `| Collateral locked | ${w.isPut ? usdc(w.collateral) : btc(w.collateral)} |`,
      `| Premium paid to the writer | ${usdc(w.premium)} |`,
      "",
      "| Writer, this transaction | Expected | Actual | Match |",
      "| --- | --- | --- | --- |",
      `| USDC | ${signed(want.usdc, usdc)} | ${signed(got.usdc, usdc)} | ${check(want.usdc === got.usdc, `#${w.id} opening USDC`)} |`,
      `| BTC | ${signed(want.btc, btc)} | ${signed(got.btc, btc)} | ${check(want.btc === got.btc, `#${w.id} opening BTC`)} |`,
      "",
    );
  }
  return lines;
}

async function settlement(hash, tx, receipt, call) {
  const at = receipt.blockNumber;
  const ids = call.functionName === "settle" ? [call.args[0]] : [...call.args[0]];
  const [updates] = decodeAbiParameters([{ type: "bytes[]" }], call.args[1]);
  const settled = coreEvents(receipt, "OptionSettled");
  for (const id of ids) check(settled.some((s) => s.id === id), `#${id}: settled in the call but no OptionSettled event`);
  if (!settled.length) return [`### ${hash}: no position settled here`, ""];

  // The contract and the oracle as they stood when this settlement ran.
  const oracle = await read(CORE, coreAbi, "oracle", [], at);
  const window = await read(oracle, adapterAbi, "settlementWindow", [], at);
  const positions = await Promise.all(settled.map((s) => read(CORE, coreAbi, "getPosition", [s.id], at)));
  const expiry = positions[0].expiry;
  const m = pythMessage(updates[0]);
  const price = to1e8(m.price, m.expo);
  const first = m.prevPublishTime < expiry && expiry <= m.publishTime && m.publishTime <= expiry + window;

  const lines = [
    `### Settled ${settled.map((s) => `#${s.id}`).join(", ")} at the ${utc(expiry)} fixing`,
    "",
    `[${hash}](${EXPLORER}${hash}), block ${at}, sent by \`${tx.from}\`, oracle \`${oracle}\` as of that block`,
    "",
    "| Pyth BTC/USD in the settlement's own oracle data | |",
    "| --- | --- |",
    `| Price | ${usd(price)} |`,
    `| Published | ${utc(m.publishTime)} (${m.publishTime - expiry} s after the expiry) |`,
    `| Previous publish | ${utc(m.prevPublishTime)} |`,
    `| First tick at or after the expiry, inside the ${window} s window | ${check(first, `${hash}: not the first tick at or after the expiry`)} |`,
    "",
    "| # | Leg | Strike | Price on chain | Same as Pyth | Assigned | As the strike says |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  const want = new Map();
  settled.forEach((s, i) => {
    const p = positions[i];
    const rule = p.isPut ? s.settlementPrice < p.strike : s.settlementPrice > p.strike;
    lines.push(
      `| ${s.id} | ${p.isPut ? "put" : "call"} | ${usd(p.strike)} | ${usd(s.settlementPrice)} | ${check(BigInt(s.settlementPrice) === price, `#${s.id}: price on chain differs from Pyth`)} | ${s.assigned ? "yes" : "no"} | ${check(rule === s.assigned, `#${s.id}: assignment does not follow the strike`)} |`,
    );
    check(p.expiry === expiry, `#${s.id}: expiry differs from the others in this settlement`);
    const back = want.get(s.writer) ?? { usdc: 0n, btc: 0n };
    if (p.isPut) s.assigned ? (back.btc += p.qty) : (back.usdc += p.collateral);
    else s.assigned ? (back.usdc += notional(p.strike, p.qty)) : (back.btc += p.collateral);
    want.set(s.writer, back);
  });

  lines.push("", "| Writer, this transaction | Asset | Expected | Actual | Match |", "| --- | --- | --- | --- | --- |");
  for (const [writer, w] of want) {
    const got = moved(receipt, writer);
    lines.push(
      `| \`${writer}\` | USDC | ${signed(w.usdc, usdc)} | ${signed(got.usdc, usdc)} | ${check(w.usdc === got.usdc, `${writer}: settlement USDC`)} |`,
      `| | BTC | ${signed(w.btc, btc)} | ${signed(got.btc, btc)} | ${check(w.btc === got.btc, `${writer}: settlement BTC`)} |`,
    );
  }
  lines.push("");
  return lines;
}

/**
 * At one block: whether the contract holds at least what it owes (makers' free
 * and reserved balances and writers' collateral), and whether the books match
 * to the unit. Tokens sent straight to the contract make a surplus, not a fault.
 */
async function solvency(at) {
  const [u, uf, ur, uc, b, bf, br, bc] = await Promise.all([
    read(USDC, tokenAbi, "balanceOf", [CORE], at),
    read(CORE, coreAbi, "makerUsdcFree", [], at),
    read(CORE, coreAbi, "makerUsdcReserved", [], at),
    read(CORE, coreAbi, "writerUsdcCollateral", [], at),
    read(BTC, tokenAbi, "balanceOf", [CORE], at),
    read(CORE, coreAbi, "makerBtcFree", [], at),
    read(CORE, coreAbi, "makerBtcReserved", [], at),
    read(CORE, coreAbi, "writerBtcCollateral", [], at),
  ]);
  const row = (asset, held, owed, fmt) =>
    `| ${asset} | ${fmt(held)} | ${fmt(owed)} | ${check(held >= owed, `${asset}: holds less than it owes`)} | ${held === owed ? "exact" : held > owed ? `surplus ${fmt(held - owed)}` : `short ${fmt(owed - held)}`} |`;
  return [
    `### Solvency at block ${at}`,
    "",
    "| Asset | Held by the contract | Owed: maker free + reserved + writer collateral | Holds what it owes | Books |",
    "| --- | --- | --- | --- | --- |",
    row("USDC", u, uf + ur + uc, usdc),
    row("BTC", b, bf + br + bc, btc),
    "",
  ];
}

const hashes = process.argv.slice(2);
if (!hashes.length) {
  console.error("usage: node web/scripts/verify-run.mjs <tx hash> [<tx hash> ...]");
  process.exit(2);
}

const out = [];
for (const hash of hashes) {
  let tx, receipt;
  try {
    [tx, receipt] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
  } catch {
    check(false, `${hash}: not found on GIWA Sepolia`);
    out.push(`### ${hash}: not found on GIWA Sepolia`, "");
    continue;
  }
  if (tx.to?.toLowerCase() !== CORE.toLowerCase()) {
    check(false, `${hash}: not a call to the options contract`);
    out.push(`### ${hash}: not a call to the options contract`, "");
    continue;
  }
  if (receipt.status !== "success") {
    check(false, `${hash}: reverted`);
    out.push(`### ${hash}: reverted`, "");
    continue;
  }
  let call = null;
  try {
    call = decodeFunctionData({ abi: coreAbi, data: tx.input });
  } catch {
    // a call this script does not read, such as a maker deposit
  }
  if (call?.functionName === "writeOption") out.push(...opening(hash, receipt));
  else if (call?.functionName === "settle" || call?.functionName === "settleMany") {
    out.push(...(await settlement(hash, tx, receipt, call)));
  } else {
    check(false, `${hash}: not an opening or a settlement`);
    out.push(`### ${hash}: not an opening or a settlement`, "");
  }
}
out.push(...(await solvency(await client.getBlockNumber())));
out.push(
  failures.length
    ? `**${failures.length} of ${checks} checks failed:** ${failures.join("; ")}`
    : `**All ${checks} checks passed.**`,
);
console.log(out.join("\n"));
process.exit(failures.length ? 1 : 0);
