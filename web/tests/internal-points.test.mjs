// node --test web/tests
//
// Our test wallets (INTERNAL_WRITERS) earn Writ Points like any wallet, by the
// same paths, while their accounts stay hidden from the public board and never
// add to a user's referrals. store.ts itself, on PGlite (the database the dev
// server uses) in a temporary directory, with a stand-in JSON-RPC for the chain
// reads. Nothing touches a real chain or database.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { decodeFunctionData, encodeFunctionResult, getAddress, parseAbi } from "viem";

import "./helpers/ts-hooks.mjs";

const w = (byte) => "0x" + byte.repeat(20);
const USER = w("11"); // a user, as before
const OURS = w("22"); // one of our test wallets
const LATE = w("44"); // joined as a user through USER's link, listed as ours later
const OTHER = w("55"); // a user who came through USER's link
const EARLY = w("66"); // ours, signed in before INTERNAL_WRITERS listed it
const POSITIONS = { [USER]: [101n, 102n], [OURS]: [201n, 202n], [EARLY]: [301n] };
const OLD_X = (id) => ({ id, username: `u${id}`, followers: 600, createdAt: "2020-01-01T00:00:00.000Z", verified: false });

const abi = parseAbi(["function getWriterPositionIds(address writer) view returns (uint256[])"]);
let rpc;
let store;

before(async () => {
  // The chain: a writer's position ids, nothing else.
  rpc = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const one = (r) => {
        if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x164ce" };
        if (r.method !== "eth_call") return { jsonrpc: "2.0", id: r.id, error: { code: -32601, message: r.method } };
        const { functionName, args } = decodeFunctionData({ abi, data: r.params[0].data });
        const ids = POSITIONS[args[0].toLowerCase()] ?? [];
        return { jsonrpc: "2.0", id: r.id, result: encodeFunctionResult({ abi, functionName, result: ids }) };
      };
      const parsed = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    RPC_URL: `http://127.0.0.1:${rpc.address().port}`,
    DATABASE_URL: "",
    POSTGRES_URL: "",
    EARLY_TESTNET_QUEST: "on",
    INTERNAL_WRITERS: OURS,
  });
  for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_TOKEN_SECRET", "X_CLIENT_ID", "X_CLIENT_SECRET"]) {
    delete process.env[k];
  }
  // PGlite keeps its files under the working directory: a fresh temporary one.
  process.chdir(mkdtempSync(path.join(os.tmpdir(), "internal-points-")));
  store = await import("../lib/early/store.ts");
});
after(() => rpc?.close());

const pointsOf = async (a) => (await store.getAccount(a))?.points;
const rowOf = async (a) => (await store.exportAll()).find((r) => r.address.toLowerCase() === a);

test("signing in: ours gets the join step's points like anyone, a hidden account, and no referrer", async () => {
  await store.signIn(USER, null);
  assert.equal(await pointsOf(USER), 100);
  const userCode = (await store.getAccount(USER)).code;

  await store.signIn(OURS, userCode);
  const ours = await rowOf(OURS);
  assert.deepEqual([ours.points, ours.hidden, ours.internal, ours.rank, ours.invitedBy], [100, true, true, null, null]);
  // USER's link did not make ours a referral of USER's.
  assert.equal((await rowOf(USER)).invited, 0);

  const board = await store.leaderboard(10);
  assert.equal(board.total, 1, "the board counts the user alone");
  assert.ok(!board.top.some((e) => e.wallet.toLowerCase().startsWith(OURS.slice(0, 6))));
});

test("positions and gifts pay ours exactly as they pay a user", async () => {
  assert.equal((await store.syncTrades(USER)).counted, 2);
  assert.equal((await store.syncTrades(OURS)).counted, 2);
  assert.equal(await pointsOf(USER), 100 + 200 + 50);
  assert.equal(await pointsOf(OURS), 100 + 200 + 50);

  const plan = await store.giftPoints({ id: "both-alike", points: 250, wallets: [USER, OURS], apply: true });
  assert.deepEqual(plan.credit, [getAddress(USER), getAddress(OURS)]);
  assert.equal(await pointsOf(OURS), 350 + 250);
  assert.equal((await rowOf(OURS)).hidden, true, "still off the board");
});

test("ours never adds to a user's referrals, and a user's referral pays as before", async () => {
  const userCode = (await store.getAccount(USER)).code;

  // A wallet that joined as a user through USER's link, then listed as ours: no reward to USER.
  await store.signIn(LATE, userCode);
  process.env.INTERNAL_WRITERS = `${OURS},${LATE}`;
  const before = await pointsOf(USER);
  assert.equal(await store.linkX(LATE, OLD_X("9002")), null);
  assert.equal(await pointsOf(USER), before);
  assert.equal((await rowOf(LATE)).referralStatus, null);
  // Its next sign-in hides it.
  await store.signIn(LATE, null);
  assert.equal((await rowOf(LATE)).hidden, true);

  // And a user's referral, as before: 120 base + 50 for 500+ followers.
  await store.signIn(OTHER, userCode);
  assert.equal(await store.linkX(OTHER, OLD_X("9003")), "qualified");
  assert.equal(await pointsOf(USER), before + 170);
});

test("ours whose account was made before it was listed is hidden when its positions are next counted", async () => {
  await store.signIn(EARLY, null);
  assert.equal((await rowOf(EARLY)).hidden, false, "a user's account, as far as the server knew");
  const total = (await store.leaderboard(10)).total;
  process.env.INTERNAL_WRITERS = `${OURS},${LATE},${EARLY}`;
  // While its session lasts the bot does not sign in again; it counts its positions at every start and after every write.
  assert.equal((await store.syncTrades(EARLY)).counted, 1);
  const row = await rowOf(EARLY);
  assert.deepEqual([row.hidden, row.rank], [true, null]);
  assert.equal((await store.leaderboard(10)).total, total - 1, "and off the board's count");
});
