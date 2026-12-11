/**
 * Keeper settlement bookkeeping with no chain: a finalized series is not called
 * done (and its remaining count is only a lower bound) until the chain holder
 * list is complete, and a finalized series is not read from the chain again
 * while it waits.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { generatePrivateKey } from "viem/accounts";

import { Keeper } from "../src/keeper.ts";

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";

function setup(positions: Record<string, bigint>) {
  const reads = { getSeries: 0, position: 0, settled: 0 };
  const chain = {
    client: {
      async getBlock() {
        return { timestamp: 2_000_000_000n, number: 500n };
      },
      async readContract({ functionName, args }: { functionName: string; args: [bigint, string] }) {
        if (functionName === "position") {
          reads.position++;
          return positions[args[1]] ?? 0n;
        }
        reads.settled++;
        return false;
      },
    },
    async getSeries() {
      reads.getSeries++;
      throw new Error("a finalized series must not be read again");
    },
  };
  const engine = { series: new Map([[7, { id: 7, state: 1, expiry: 1_900_000_000 }]]), fills: new Map(), orders: new Map(), async refreshAccount() {} };
  const db = { async holdersOf() { return [A, B]; } };
  let cover = false;
  const indexer = { holdersCover: (b: bigint) => cover && b <= 500n };
  const cfg = { rpcUrl: "http://127.0.0.1:1", clearing: "0x0000000000000000000000000000000000000001", proofSource: "mock" };
  const k = new Keeper(cfg as any, engine as any, chain as any, db as any, generatePrivateKey(), indexer);
  return { k, reads, setCover: (v: boolean) => (cover = v) };
}

test("K1 holders all flat but the holder list incomplete: reported as a lower bound, not done; done once complete; nothing re-read", async () => {
  const { k, reads, setCover } = setup({});
  await k.tick();
  assert.equal(k.lastError, null);
  assert.deepEqual(k.status().settling, { 7: { pending_known: 0, holders_complete: false } }, "0 known, but not complete: not 'none left'");
  assert.deepEqual(reads, { getSeries: 0, position: 2, settled: 2 });
  await k.tick();
  assert.deepEqual(reads, { getSeries: 0, position: 2, settled: 2 }, "holders already found flat are not read again while it waits");
  setCover(true);
  await k.tick();
  assert.deepEqual(k.status().settling, {}, "done: no longer listed");
  await k.tick();
  assert.deepEqual(reads, { getSeries: 0, position: 2, settled: 2 }, "a done series is not read again");
});

test("K2 a holder with an open position is counted while the list is incomplete", async () => {
  const { k } = setup({ [B]: 3n });
  k.holdSettle = false;
  // The send is simulated first; with no chain behind it the simulation fails and nothing is sent.
  await k.tick();
  const st = k.status().settling as any;
  assert.equal(st[7].pending_known, 1);
  assert.equal(st[7].holders_complete, false);
});
