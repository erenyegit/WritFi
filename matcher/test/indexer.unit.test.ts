/**
 * The indexer's pace. After a restart it catches up at INDEXER_CATCHUP_INTERVAL_MS,
 * not at the head interval, and a read the RPC refuses for load waits 5 s,
 * doubling to 60 s, with the cursor where it was. The public RPC limits each
 * server IP and the Earn keeper shares that limit, so a full-speed catch-up
 * stopped Earn settlements twice.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";

import { clearingAbi } from "../shared/abi.ts";
import { Db } from "../src/db.ts";
import { DEFAULT_PACE, Indexer, nextDelay } from "../src/indexer.ts";

const limited = () =>
  Object.assign(new Error("RPC Request failed."), { shortMessage: "RPC Request failed.", cause: { code: -32016, details: "over rate limit" } });

/** A chain whose head and getLogs answers the test sets; it records every getLogs range. */
function fakeChain(head: bigint) {
  const ranges: [bigint, bigint][] = [];
  const state = { head, failNext: 0, failWith: limited as () => Error };
  const chain = {
    clearing: "0x0000000000000000000000000000000000000001",
    client: {
      async getBlockNumber() {
        if (state.failNext > 0) {
          state.failNext--;
          throw state.failWith();
        }
        return state.head;
      },
      async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
        ranges.push([fromBlock, toBlock]);
        return [];
      },
    },
  };
  return { chain, ranges, state };
}

function fakeDb() {
  const meta = new Map<string, unknown>();
  return {
    meta,
    async getMeta<T>(k: string) {
      return meta.get(k) as T | undefined;
    },
    async setMeta(k: string, v: unknown) {
      meta.set(k, v);
    },
    async allHolders() {
      return [];
    },
  };
}

const quiet = <T>(fn: () => Promise<T>) => async () => {
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

test("I1 the wait depends on what the tick found", () => {
  const pace = { ...DEFAULT_PACE, intervalMs: 500, catchupIntervalMs: 2_000, backoffMs: 5_000, maxBackoffMs: 60_000 };
  assert.equal(nextDelay("at_head", pace, 0), 500);
  assert.equal(nextDelay("failed", pace, 0), 500);
  assert.equal(nextDelay("busy", pace, 0), 500);
  assert.equal(nextDelay("behind", pace, 0), 2_000);
  assert.equal(nextDelay("backfill", pace, 0), 2_000);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => nextDelay("limited", pace, n)),
    [5_000, 10_000, 20_000, 40_000, 60_000, 60_000],
  );
});

test(
  "I2 a catch-up reads ranges of the configured size and says when it is behind",
  quiet(async () => {
    const { chain, ranges } = fakeChain(1_000n + 4_500n);
    const db = fakeDb();
    const ix = new Indexer({} as any, chain as any, db as any, 1_001n, { ...DEFAULT_PACE, rangeBlocks: 2_000n });
    await ix.init();
    assert.equal(ix.cursor, 1_000n);
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "at_head", "the last range reaches the head");
    assert.equal(await ix.tick(), "at_head", "nothing new");
    assert.deepEqual(ranges, [
      [1_001n, 3_000n],
      [3_001n, 5_000n],
      [5_001n, 5_500n],
    ]);
    assert.equal(ix.cursor, 5_500n);
    assert.equal(ix.head, 5_500n);
    assert.equal(db.meta.get("indexer_cursor"), "5500", "the cursor is saved after each range");
  }),
);

test(
  "I3 a read refused for load keeps the cursor and backs off until a read succeeds",
  quiet(async () => {
    const { chain, ranges, state } = fakeChain(10_000n);
    const db = fakeDb();
    const ix = new Indexer({} as any, chain as any, db as any, 1n);
    await ix.init();
    state.failNext = 2;
    assert.equal(await ix.tick(), "limited");
    assert.equal(ix.backoffMs, 5_000);
    assert.equal(await ix.tick(), "limited");
    assert.equal(ix.backoffMs, 10_000, "doubles on a refusal in a row");
    assert.equal(ix.cursor, 0n, "no range was applied");
    assert.equal(ranges.length, 0);
    assert.equal(await ix.tick(), "behind");
    assert.equal(ix.backoffMs, 0, "a good read clears the backoff");
    state.failNext = 1;
    assert.equal(await ix.tick(), "limited");
    assert.equal(ix.backoffMs, 5_000, "a new run of refusals starts at the first wait");
  }),
);

test(
  "I4 another error is not a backoff",
  quiet(async () => {
    const { chain, state } = fakeChain(10n);
    const ix = new Indexer({} as any, chain as any, fakeDb() as any, 1n);
    await ix.init();
    state.failNext = 1;
    state.failWith = () => Object.assign(new Error("execution reverted"), { shortMessage: "execution reverted", code: 3 });
    assert.equal(await ix.tick(), "failed");
    assert.equal(ix.backoffMs, 0);
  }),
);

test(
  "I5 started, it schedules its own reads at the pace, never overlapping, and stops",
  quiet(async () => {
    const { chain, ranges } = fakeChain(50n);
    const ix = new Indexer({} as any, chain as any, fakeDb() as any, 1n, {
      ...DEFAULT_PACE,
      intervalMs: 10,
      catchupIntervalMs: 30,
      rangeBlocks: 10n,
    });
    await ix.init();
    const t0 = Date.now();
    ix.start();
    while (ix.cursor < 50n && Date.now() - t0 < 2_000) await new Promise((r) => setTimeout(r, 5));
    ix.stop();
    const took = Date.now() - t0;
    assert.equal(ix.cursor, 50n);
    assert.equal(ranges.length, 5);
    // First read after 10 ms, then four catch-up waits of 30 ms: at least 130 ms.
    assert.ok(took >= 120, `caught up in ${took} ms, faster than the catch-up pace allows`);
    const after = ranges.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ranges.length, after, "no reads after stop");
  }),
);

// ---------------------------------------------------------------- holders from Trade events

/** A Trade log as the RPC returns it (topics + data), for the live read path. */
function tradeLog(seriesId: number, maker: string, taker: string, blockNumber: bigint) {
  const topics = encodeEventTopics({ abi: clearingAbi, eventName: "Trade", args: { seriesId: BigInt(seriesId), maker: maker as Hex, taker: taker as Hex } });
  const data = encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "uint64" }, { type: "uint64" }],
    [1n, 2n, true, 1n, 100n],
  );
  return { topics, data, blockNumber, args: { seriesId: BigInt(seriesId), maker, taker } };
}

/**
 * A chain with Trade logs at fixed blocks. getLogs answers both the live read (no
 * `event`) and the backfill read (`event` = Trade); `failOnBackfill` refuses the
 * n-th backfill read for load. Every range is recorded with its kind.
 */
function tradeChain(head: bigint, trades: { block: bigint; seriesId: number; maker: string; taker: string }[]) {
  const reads: { kind: "live" | "backfill"; from: bigint; to: bigint }[] = [];
  const state = { head, failOnBackfill: -1 };
  let backfills = 0;
  const chain = {
    clearing: "0x0000000000000000000000000000000000000001",
    client: {
      async getBlockNumber() {
        return state.head;
      },
      async getLogs({ fromBlock, toBlock, event }: { fromBlock: bigint; toBlock: bigint; event?: unknown }) {
        const kind = event ? "backfill" : "live";
        if (kind === "backfill" && backfills++ === state.failOnBackfill) throw limited();
        reads.push({ kind, from: fromBlock, to: toBlock });
        return trades.filter((t) => t.block >= fromBlock && t.block <= toBlock).map((t) => tradeLog(t.seriesId, t.maker, t.taker, t.block));
      },
    },
  };
  return { chain, reads, state };
}

const fakeEngine = () => ({ noted: [] as string[], noteTrade(id: number, ...a: string[]) { this.noted.push(`${id}:${a.join(",")}`); }, async refreshAccount() {}, async enforceReserve() {} });

const M = "0x00000000000000000000000000000000000000aa";
const X = "0x00000000000000000000000000000000000000bb";
const Y = "0x00000000000000000000000000000000000000cc";
const Z = "0x00000000000000000000000000000000000000dd";

test(
  "I6 a fresh database needs no backfill: live Trade events fill series_holders, each pair once",
  quiet(async () => {
    const db = await Db.open(null);
    const { chain, reads } = tradeChain(3_000n, [
      { block: 10n, seriesId: 7, maker: M, taker: X },
      { block: 2_500n, seriesId: 7, maker: M, taker: X }, // same pair again, in the next range
      { block: 2_600n, seriesId: 8, maker: M, taker: Y },
    ]);
    const ix = new Indexer(fakeEngine() as any, chain as any, db, 1n, { ...DEFAULT_PACE, rangeBlocks: 2_000n });
    await ix.init();
    assert.equal(ix.backfill, null, "nothing to backfill on a fresh database");
    assert.equal(await db.getMeta("holders_backfill"), "done");
    assert.equal(ix.holdersCover(1n), false, "the live cursor has not passed the block yet");
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "at_head");
    assert.deepEqual(await db.holdersOf(7), [M.toLowerCase(), X.toLowerCase()]);
    assert.deepEqual(await db.holdersOf(8), [M.toLowerCase(), Y.toLowerCase()]);
    assert.ok(reads.every((r) => r.kind === "live"));
    assert.equal(ix.holdersCover(3_000n), true);
    assert.equal(ix.holdersCover(3_001n), false);
    await db.close();
  }),
);

test(
  "I7 an existing database backfills old blocks after live reads; a refused range is read again after a restart, no holder skipped",
  quiet(async () => {
    const db = await Db.open(null);
    await db.setMeta("indexer_cursor", "5000"); // read up to 5,000 before series_holders existed
    const trades = [
      { block: 1_500n, seriesId: 3, maker: M, taker: X },
      { block: 2_000n, seriesId: 3, maker: M, taker: Y }, // last block of the first range
      { block: 2_001n, seriesId: 3, maker: M, taker: Z }, // first block of the refused range
      { block: 4_500n, seriesId: 3, maker: M, taker: X }, // duplicate pair
      { block: 5_200n, seriesId: 4, maker: M, taker: Y }, // after the old cursor: the live read finds it
    ];
    const { chain, reads, state } = tradeChain(5_200n, trades);
    const pace = { ...DEFAULT_PACE, rangeBlocks: 2_000n };
    const ix = new Indexer(fakeEngine() as any, chain as any, db, 1n, pace);
    await ix.init();
    assert.deepEqual(ix.backfill, { cursor: 0n, target: 5_000n });
    state.failOnBackfill = 1; // the second backfill read is refused
    assert.equal(await ix.tick(), "at_head", "the live range comes first");
    assert.equal(await ix.tick(), "backfill");
    assert.equal(await ix.tick(), "limited");
    assert.deepEqual(await db.getMeta("holders_backfill"), { cursor: "2000", target: "5000" }, "saved after the stored range only");
    assert.equal(ix.holdersCover(5_200n), false, "not complete while the backfill runs");

    // Restart on the same database: it resumes at 2,001.
    const ix2 = new Indexer(fakeEngine() as any, chain as any, db, 1n, pace);
    await ix2.init();
    assert.deepEqual(ix2.backfill, { cursor: 2_000n, target: 5_000n });
    assert.equal(await ix2.tick(), "backfill");
    assert.equal(await ix2.tick(), "at_head", "the last range finishes the backfill");
    assert.equal(ix2.backfill, null);
    assert.equal(await db.getMeta("holders_backfill"), "done");
    assert.deepEqual(
      reads.map((r) => `${r.kind} ${r.from}-${r.to}`),
      ["live 5001-5200", "backfill 1-2000", "backfill 2001-4000", "backfill 4001-5000"],
    );
    assert.deepEqual(await db.holdersOf(3), [M, X, Y, Z].map((a) => a.toLowerCase()), "every holder once");
    assert.deepEqual(await db.holdersOf(4), [M, Y].map((a) => a.toLowerCase()));
    assert.equal(ix2.holdersCover(5_200n), true);
    await db.close();
  }),
);

test(
  "I8 the backfill waits while the live cursor is behind",
  quiet(async () => {
    const db = await Db.open(null);
    await db.setMeta("indexer_cursor", "100");
    const { chain, reads, state } = tradeChain(100n, []);
    const ix = new Indexer(fakeEngine() as any, chain as any, db, 1n, { ...DEFAULT_PACE, rangeBlocks: 50n });
    await ix.init();
    state.head = 300n;
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "behind");
    assert.equal(await ix.tick(), "at_head");
    assert.ok(reads.every((r) => r.kind === "live"), "no backfill read while behind");
    assert.equal(await ix.tick(), "backfill");
    assert.equal(reads.at(-1)!.kind, "backfill");
    await db.close();
  }),
);

test(
  "I9 a restart loads who traded which series back into the engine, so balances read those series",
  quiet(async () => {
    const db = await Db.open(null);
    await db.setMeta("indexer_cursor", "10");
    await db.setMeta("holders_backfill", "done");
    await db.addHolders([{ seriesId: 5, account: X }, { seriesId: 6, account: X }, { seriesId: 5, account: M }]);
    const eng = fakeEngine();
    const ix = new Indexer(eng as any, tradeChain(10n, []).chain as any, db, 1n);
    await ix.init();
    assert.deepEqual(eng.noted.sort(), [`5:${M}`, `5:${X}`, `6:${X}`].sort());
    await db.close();
  }),
);

test(
  "I10 holders_complete is false while the backfill runs or the cursor is behind; an account already read is refreshed when the backfill finds its series, and a refused refresh is retried",
  quiet(async () => {
    const db = await Db.open(null);
    await db.setMeta("indexer_cursor", "4000");
    const { chain, state } = tradeChain(4_000n, [{ block: 100n, seriesId: 9, maker: M, taker: X }]);
    let refuse = 1;
    const refreshed: string[] = [];
    const eng = {
      ...fakeEngine(),
      accounts: new Map([[X, {}]]), // X was read since the start, without series 9
      tradedSeries: new Map<string, Set<number>>(),
      noteTrade(id: number, ...a: string[]) {
        for (const k of a) {
          const key = k.toLowerCase();
          if (!this.tradedSeries.has(key)) this.tradedSeries.set(key, new Set());
          this.tradedSeries.get(key)!.add(id);
        }
      },
      async refreshAccount(a: string) {
        if (refuse-- > 0) throw limited();
        refreshed.push(a);
      },
    };
    const ix = new Indexer(eng as any, chain as any, db, 1n, { ...DEFAULT_PACE, rangeBlocks: 2_000n });
    await ix.init();
    assert.equal(ix.holdersComplete, false, "no head read yet");
    assert.equal(await ix.tick(), "limited", "the backfill range is stored, the refresh is refused");
    assert.deepEqual(await db.getMeta("holders_backfill"), { cursor: "2000", target: "4000" });
    assert.deepEqual(await db.holdersOf(9), [M, X]);
    assert.equal(ix.holdersComplete, false, "backfill not done");
    assert.equal(await ix.tick(), "at_head", "the queued refresh is retried first, then the last range finishes the backfill");
    assert.deepEqual(refreshed, [X], "only the account already read, once");
    assert.equal(ix.holdersComplete, true, "backfill done and the cursor at the head");
    state.head = 4_100n;
    assert.equal(await ix.tick(), "at_head");
    assert.equal(ix.holdersComplete, true);
    state.head = 9_000n;
    ix.head = 9_000n; // a head read that found the cursor behind
    assert.equal(ix.holdersComplete, false, "behind the head is not complete");
    await db.close();
  }),
);
