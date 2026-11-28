// A stand-in GIWA Sepolia and Writ site for the test bots' main flow
// (scripts/testbots/lib/engine.mjs): a chain that takes the bots' real signed
// transactions into a mempool, mines them when told, writes positions with real
// OptionWritten logs and settles them; and a site that signs in, quotes and
// counts positions for Writ Points. Failures are switches on the world:
// `broadcast` decides what sendRawTransaction does, `autoMine` whether a
// transaction mines as it arrives.
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from "viem";

import { ADDR, coreAbi, OPEN, SETTLED, tokenAbi } from "../../scripts/testbots/lib/chain.mjs";

const lower = (a) => a.toLowerCase();
const writtenEvent = coreAbi.find((x) => x.type === "event" && x.name === "OptionWritten");

export function createWorld({ makerUsdcFree = 4_000_000_000n, makerBtcFree = 100_000_000n, maxPremiumPerBtc = 0n, time = 1_800_000_000 } = {}) {
  const world = {
    block: 1_000n,
    time,
    autoMine: true,
    /** What sendRawTransaction does with a transaction: "accept", or { accept, error } to answer with an error. */
    broadcast: () => "accept",
    maker: { usdcFree: makerUsdcFree, btcFree: makerBtcFree, maxPremiumPerBtc, active: true },
    nonces: new Map(),
    mempool: [],
    receipts: new Map(),
    mined: new Map(),
    positions: new Map(),
    byWriter: new Map(),
    nextId: 1n,
    eth: new Map(),
    usdc: new Map(),
    btc: new Map(),
    allowUsdc: new Map(),
    allowBtc: new Map(),
    settledLogs: [],
    sent: [],
  };
  const get = (m, a) => m.get(lower(a)) ?? 0n;
  const add = (m, a, v) => m.set(lower(a), get(m, a) + v);

  world.fund = (a, { eth = 10n ** 16n, usdc = 0n, btc = 0n, approved = true } = {}) => {
    world.eth.set(lower(a), eth);
    world.usdc.set(lower(a), usdc);
    world.btc.set(lower(a), btc);
    if (approved) {
      world.allowUsdc.set(lower(a), 2n ** 255n);
      world.allowBtc.set(lower(a), 2n ** 255n);
    }
  };
  world.latestNonce = (a) => Number(world.nonces.get(lower(a)) ?? 0);
  world.pendingNonce = (a) => world.latestNonce(a) + world.mempool.filter((t) => lower(t.from) === lower(a)).length;
  world.mempoolFrom = (a) => world.mempool.filter((t) => lower(t.from) === lower(a));

  function apply(tx) {
    const logs = [];
    if (lower(tx.to) === lower(ADDR.core)) {
      const { functionName, args } = decodeFunctionData({ abi: coreAbi, data: tx.data });
      if (functionName === "writeOption") {
        const q = args[0];
        const id = world.nextId++;
        const notional = (q.strike * q.qty + 10n ** 10n - 1n) / 10n ** 10n;
        const collateral = q.isPut ? notional : q.qty;
        if (q.isPut) {
          add(world.usdc, tx.from, -collateral);
          world.maker.btcFree -= q.qty;
        } else {
          add(world.btc, tx.from, -collateral);
          world.maker.usdcFree -= notional;
        }
        world.maker.usdcFree -= q.premium;
        add(world.usdc, tx.from, q.premium);
        world.positions.set(id, {
          writer: getAddress(tx.from),
          maker: ADDR.maker,
          isPut: q.isPut,
          strike: q.strike,
          qty: q.qty,
          expiry: q.expiry,
          collateral,
          premium: q.premium,
          settlementPrice: 0n,
          assigned: false,
          state: OPEN,
        });
        world.byWriter.set(lower(tx.from), [...(world.byWriter.get(lower(tx.from)) ?? []), id]);
        logs.push({
          address: ADDR.core,
          topics: encodeEventTopics({ abi: coreAbi, eventName: "OptionWritten", args: { id, writer: getAddress(tx.from), maker: ADDR.maker } }),
          data: encodeAbiParameters(
            writtenEvent.inputs.filter((i) => !i.indexed),
            [q.isPut, q.strike, q.qty, q.expiry, collateral, q.premium],
          ),
          transactionHash: tx.hash,
          blockNumber: world.block,
        });
      }
    } else {
      const { functionName } = decodeFunctionData({ abi: tokenAbi, data: tx.data });
      const isUsdc = lower(tx.to) === lower(ADDR.usdc);
      if (functionName === "faucet") add(isUsdc ? world.usdc : world.btc, tx.from, isUsdc ? 2_000_000_000n : 100_000_000n);
      if (functionName === "approve") (isUsdc ? world.allowUsdc : world.allowBtc).set(lower(tx.from), 2n ** 255n);
    }
    return logs;
  }

  /** Mines the mempool, in nonce order per sender, into one new block. */
  world.mine = () => {
    world.block += 1n;
    world.time += 2;
    const left = [];
    for (const tx of [...world.mempool].sort((a, b) => a.nonce - b.nonce)) {
      if (tx.nonce !== world.latestNonce(tx.from)) {
        left.push(tx);
        continue;
      }
      const logs = apply(tx);
      world.nonces.set(lower(tx.from), BigInt(tx.nonce + 1));
      world.receipts.set(tx.hash, { status: "success", transactionHash: tx.hash, blockNumber: world.block, logs });
      world.mined.set(tx.hash, { ...tx, blockNumber: world.block });
    }
    world.mempool = left;
  };

  /** The keeper's settlement of one position: collateral back, or assigned. */
  world.settle = (id, { priceUsd = 60_000, assigned = false } = {}) => {
    const p = world.positions.get(BigInt(id));
    world.block += 1n;
    p.state = SETTLED;
    p.settlementPrice = BigInt(priceUsd) * 10n ** 8n;
    p.assigned = assigned;
    if (p.isPut) world.maker.btcFree += p.qty;
    else world.maker.usdcFree += (p.strike * p.qty) / 10n ** 10n;
    if (!assigned) add(p.isPut ? world.usdc : world.btc, p.writer, p.collateral);
    world.settledLogs.push({ id: BigInt(id), transactionHash: keccak256(`0x${world.block.toString(16).padStart(8, "0")}`), blockNumber: world.block });
  };

  const read = ({ address, functionName, args = [] }) => {
    switch (functionName) {
      case "makers":
        return [ADDR.maker, world.maker.usdcFree, 0n, world.maker.btcFree, 0n, world.maker.active, world.maker.maxPremiumPerBtc];
      case "getEthBalance":
        return get(world.eth, args[0]);
      case "balanceOf":
        return get(lower(address) === lower(ADDR.usdc) ? world.usdc : world.btc, args[0]);
      case "allowance":
        return get(lower(address) === lower(ADDR.usdc) ? world.allowUsdc : world.allowBtc, args[0]);
      case "faucetCooldown":
        return 0n;
      case "getWriterPositionIds":
        return world.byWriter.get(lower(args[0])) ?? [];
      case "getPosition":
        return world.positions.get(BigInt(args[0]));
      case "minTenor":
        return 1200n;
      case "minPositionNotional":
        return 10_000_000n;
      default:
        throw new Error(`the world does not answer ${functionName}`);
    }
  };

  world.pub = {
    getChainId: async () => 91342,
    getBlockNumber: async () => world.block,
    getBlock: async () => ({ number: world.block, timestamp: BigInt(world.time) }),
    readContract: async (c) => read(c),
    multicall: async ({ contracts }) => contracts.map(read),
    simulateContract: async () => ({ request: {} }),
    getTransactionCount: async ({ address, blockTag }) => (blockTag === "pending" ? world.pendingNonce(address) : world.latestNonce(address)),
    sendRawTransaction: async ({ serializedTransaction }) => {
      const tx = parseTransaction(serializedTransaction);
      const from = await recoverTransactionAddress({ serializedTransaction });
      const hash = keccak256(serializedTransaction);
      world.sent.push(hash);
      const what = world.broadcast({ hash, from, nonce: tx.nonce });
      const accept = what === "accept" || what?.accept;
      if (accept && !world.mempool.some((t) => t.hash === hash) && !world.mined.has(hash)) {
        world.mempool.push({ hash, from, nonce: tx.nonce, to: tx.to, data: tx.data, raw: serializedTransaction });
        if (world.autoMine) world.mine();
      }
      if (what?.error) throw what.error;
      return hash;
    },
    getTransactionReceipt: async ({ hash }) => {
      const r = world.receipts.get(hash);
      if (!r) throw Object.assign(new Error(`receipt for ${hash} not found`), { name: "TransactionReceiptNotFoundError" });
      return r;
    },
    getTransaction: async ({ hash }) => {
      const m = world.mined.get(hash) ?? world.mempool.find((t) => t.hash === hash);
      if (!m) throw Object.assign(new Error(`transaction ${hash} not found`), { name: "TransactionNotFoundError" });
      return { hash, blockNumber: m.blockNumber ?? null };
    },
    waitForTransactionReceipt: async ({ hash, timeout }) => {
      const until = Date.now() + timeout;
      for (;;) {
        const r = world.receipts.get(hash);
        if (r) return r;
        if (Date.now() >= until) throw Object.assign(new Error("Timed out while waiting for transaction"), { name: "WaitForTransactionReceiptTimeoutError" });
        await new Promise((res) => setTimeout(res, 2));
      }
    },
    getContractEvents: async ({ args }) =>
      world.settledLogs
        .filter((l) => l.id === BigInt(args.id))
        .map((l) => ({ transactionHash: l.transactionHash, args: { intrinsicUsdc: 0n, viaFallback: false } })),
  };

  world.walletFor = (account) => ({
    prepareTransactionRequest: async ({ to, data }) => ({
      account,
      to,
      data,
      nonce: world.pendingNonce(account.address),
      gas: 300_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      chainId: 91342,
      type: "eip1559",
    }),
    signTransaction: async (req) =>
      account.signTransaction({
        chainId: req.chainId,
        type: req.type,
        to: req.to,
        data: req.data,
        nonce: req.nonce,
        gas: req.gas,
        maxFeePerGas: req.maxFeePerGas,
        maxPriorityFeePerGas: req.maxPriorityFeePerGas,
      }),
  });

  return world;
}

/** The site's routes the bots use, as the bots see them. */
export function createFakeSite(world, { maxOpen = 2, maxQtyBtc = 0.0003, spot = 60_000 } = {}) {
  const sessions = new Set();
  const site = {
    counted: [],
    hasSession: (w) => sessions.has(lower(w)),
    dropSession: (w) => sessions.delete(lower(w)),
    signIn: async (account) => sessions.add(lower(account.address)),
    betaStatus: async () => ({ state: "eligible", limits: { maxQtyBtc, maxOpen } }),
    market: async () => ({
      spot: { usd: spot },
      expiries: [],
      put: { strikes: [] },
      call: { strikes: [] },
      maker: { active: true, putCapacityBtc: Number(world.maker.btcFree) / 1e8, callCapacityUsdc: Number(world.maker.usdcFree) / 1e6 },
      limits: { paused: false },
    }),
    rfq: async (wallet, t) => ({
      quote: {
        writer: wallet,
        maker: ADDR.maker,
        isPut: t.isPut,
        strike: t.strike.toString(),
        qty: t.qty.toString(),
        expiry: String(t.expiry),
        premium: (t.qty / 10n).toString(),
        quoteDeadline: String(world.time + 60),
        nonce: String(BigInt(world.sent.length + 1) * 7919n),
      },
      signature: "0x" + "ab".repeat(65),
    }),
    syncTrades: async (wallet, tx) => {
      site.counted.push({ wallet: lower(wallet), tx: tx ?? null });
      return { account: { points: 100 }, added: { points: tx ? 50 : 0 } };
    },
  };
  return site;
}
