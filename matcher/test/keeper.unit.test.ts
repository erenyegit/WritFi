/**
 * Keeper settlement bookkeeping with no chain: a finalized series is not called
 * done (and its remaining count is only a lower bound) until the chain holder
 * list is complete, and a finalized series is not read from the chain again
 * while it waits.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { generatePrivateKey } from "viem/accounts";

import { Db } from "../src/db.ts";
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

/** Series past their expiry on a chain whose record calls answer as told, with a counted proof source. */
async function overdue(ids: number[], simulate: (fn: string, id: number) => void) {
  const db = await Db.open(null);
  await Keeper.ensureSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const series = new Map(ids.map((id) => [id, { id, state: 0, expiry: now - 100, hasFallback: false }]));
  const chain = {
    client: {
      getBlock: async () => ({ timestamp: BigInt(now), number: 1n }),
      async simulateContract({ functionName, args }: any) {
        simulate(functionName, Number(args[0]));
      },
    },
    getSeries: async (id: number) => ({ ...series.get(id)! }),
  };
  const cfg = { rpcUrl: "http://127.0.0.1:1", clearing: "0x0000000000000000000000000000000000000001", proofSource: "hermes" };
  const k = new Keeper(cfg as any, { series, fills: new Map(), orders: new Map() } as any, chain as any, db, generatePrivateKey());
  const proofs = { asked: 0, fail: null as string | null };
  k.fetchProof = async (anchor) => {
    proofs.asked++;
    if (proofs.fail) throw new Error(proofs.fail);
    return { data: "0x12", update: "0x12", publishTime: anchor, requestedAt: anchor };
  };
  return { db, k, series, proofs, now };
}
const quiet = (fn: () => Promise<void>) => async () => {
  const { error } = console;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = error;
  }
};
const reverted = () => Object.assign(new Error("execution reverted"), { name: "ContractFunctionRevertedError" });

test("K3 a proof that cannot be fetched stays reported between the retries, and clears once the series is finalized", quiet(async () => {
  const { db, k, series, proofs } = await overdue([7], () => {});
  proofs.fail = "hermes 403: access refused";
  for (let i = 0; i < 5; i++) {
    await k.tick(); // the first asks for the proof; the next ones wait for the retry time
    assert.match(k.lastError ?? "", /normal proof for series 7: hermes 403/, `tick ${i}`);
  }
  assert.equal(proofs.asked, 1);
  assert.deepEqual(k.status().unfinalized, { 7: 100 });
  series.get(7)!.state = 1; // somebody else recorded it
  k.holdSettle = true;
  await k.tick();
  assert.equal(k.lastError, null);
  assert.deepEqual(k.status().unfinalized, {});
  await db.close();
}));

test("K4 a record call the contract refuses is reported, not swallowed", quiet(async () => {
  const { db, k } = await overdue([7], () => {
    throw reverted();
  });
  for (let i = 0; i < 3; i++) {
    await k.tick();
    assert.match(k.lastError ?? "", /recordNormal for series 7: the contract refuses it/);
  }
  await db.close();
}));

test("K5 trouble with one series does not keep the later ones from being served; a proof is asked for once per expiry", quiet(async () => {
  const served: number[] = [];
  const { db, k, proofs } = await overdue([1, 2, 3], (_, id) => {
    served.push(id);
    throw reverted();
  });
  const chain = (k as any).chain;
  const read = chain.getSeries;
  chain.getSeries = async (id: number) => {
    if (id === 1) throw new Error("WaitForTransactionReceiptTimeoutError");
    return read(id);
  };
  (k as any).proofs.delete = () => false; // keep the proof although the contract refuses it here
  await k.tick();
  assert.deepEqual(served, [2, 3]);
  assert.equal(proofs.asked, 1);
  assert.match(k.status().errors["1:step"], /series 1: WaitForTransaction/);
  await db.close();
}));
