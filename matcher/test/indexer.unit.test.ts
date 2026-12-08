/**
 * The indexer's pace. After a restart it catches up at INDEXER_CATCHUP_INTERVAL_MS,
 * not at the head interval, and a read the RPC refuses for load waits 5 s,
 * doubling to 60 s, with the cursor where it was. The public RPC limits each
 * server IP and the Earn keeper shares that limit, so a full-speed catch-up
 * stopped Earn settlements twice.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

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
