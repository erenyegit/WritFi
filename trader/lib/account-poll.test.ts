// node --test trader/lib/account-poll.test.ts   (from the repository root; Node 22.6+ runs .ts directly)
//
// Which account refresh answers are shown, and when the positions stop being
// fresh: AccountPolls on its own, then the poll loop (pollGate +
// refreshThrough + callRpc) against a real local server that holds
// connections open, answers late, or answers for an earlier session.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { AccountPolls, pollGate, refreshThrough } from "./account-poll.ts";
import { callRpc } from "./jsonrpc.ts";
import { FAILED_POLLS_BEFORE_STALE, isOpenPosition, positionPhase, positionsFresh, settlementUnknown } from "./positions.ts";

// ---------------------------------------------------------------- AccountPolls

test("answers: a later refresh already shown wins over an earlier one", () => {
  const p = new AccountPolls();
  const a = p.start();
  const b = p.start();
  assert.equal(p.answered(b), true);
  assert.equal(p.answered(a), false);
});

test("answers: one sent before a new session's login is not shown, nor counted as a failure", () => {
  const p = new AccountPolls();
  const old = p.start();
  p.newSession();
  assert.equal(p.answered(old), false);
  for (let i = 0; i < FAILED_POLLS_BEFORE_STALE; i++) assert.equal(p.failed(old), false);
  assert.equal(p.answered(p.start()), true);
});

test("failures: one from before a new session's login does not count against the new session", () => {
  const p = new AccountPolls();
  const old = p.start();
  p.newSession();
  p.failed(old);
  for (let i = 1; i < FAILED_POLLS_BEFORE_STALE; i++) assert.equal(p.failed(p.start()), false, `round ${i} of the new session`);
  assert.equal(p.stale(), false);
});

test("failures: stale after FAILED_POLLS_BEFORE_STALE rounds in a row; one answer makes it fresh again", () => {
  const p = new AccountPolls();
  for (let i = 1; i < FAILED_POLLS_BEFORE_STALE; i++) assert.equal(p.failed(p.start()), false, `round ${i}`);
  assert.equal(p.failed(p.start()), true);
  assert.equal(p.answered(p.start()), true);
  assert.equal(p.stale(), false);
});

test("failures: refreshes in flight together fail as one round; one older than a shown answer does not count", () => {
  const p = new AccountPolls();
  const a = p.start();
  const b = p.start();
  const c = p.start();
  p.failed(a);
  p.failed(b);
  p.failed(c);
  assert.equal(p.failed(p.start()), false, "2 rounds so far");
  const older = p.start();
  assert.equal(p.answered(p.start()), true);
  assert.equal(p.failed(older), false);
  assert.equal(p.stale(), false);
  // So after an answer it still takes FAILED_POLLS_BEFORE_STALE new rounds, not one fewer.
  for (let i = 1; i < FAILED_POLLS_BEFORE_STALE; i++) assert.equal(p.failed(p.start()), false, `round ${i} after the answer`);
  assert.equal(p.failed(p.start()), true);
});

test("overdue: rounds whose poll is still unanswered count like failed ones", () => {
  const p = new AccountPolls();
  p.start();
  for (let i = 1; i < FAILED_POLLS_BEFORE_STALE; i++) assert.equal(p.overdue(), false);
  assert.equal(p.overdue(), true);
  p.newSession();
  assert.equal(p.stale(), false, "a new session starts fresh");
});

// ------------------------------------------------------ the poll loop, for real

const INST = { state: "finalized", cutoff: 0, expiry: 1_000, collateral_per_lot: "1200", settlement_price: 60_500, payoff_per_lot: "5" };
const pos = (settled: boolean) => ({ amount_lots: 1, average_price: 740, realized_pnl: 0, series_state: "finalized", settled });

let mode: "answer" | "hang" = "answer";
/** What get_positions answers (the keeper processes the account by setting it). */
let settled = false;
/** Delay (ms) for the next get_positions answer, with the data as it was when it was asked. */
let delayNext = 0;
/** Answers to these tokens come this many ms late, with the data as it was when it was asked. */
const slow: Record<string, number> = {};
const slowPending: Record<string, number> = {};
/** Reads this page is waiting for. Counted here: the server learns of a read given up only a moment later, when the next one may have arrived. */
let waiting = 0;
let maxWaiting = 0;
let url = "";
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id } = JSON.parse(body);
    if (mode === "hang") return; // keep the connection open, answer nothing
    const answer = JSON.stringify({ jsonrpc: "2.0", id, result: [pos(settled)] });
    const tok = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const late = slow[tok];
    const wait = late ?? delayNext;
    delayNext = 0;
    if (late) slowPending[tok] = (slowPending[tok] ?? 0) + 1;
    setTimeout(() => {
      if (late) slowPending[tok]--;
      res.writeHead(200, { "content-type": "application/json" }).end(answer);
    }, wait);
  });
});
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`${what}: not within ${ms} ms`);
    await sleep(10);
  }
  return Date.now() - t0;
}

/**
 * What Terminal does with these pieces, scaled down: a tick every TICK ms, a
 * read timeout of TIMEOUT ms. `shown`/`from` stand for its positions and
 * positionsFrom state.
 */
function page(token: { current: string | null }, TICK = 100, TIMEOUT = 300) {
  const polls = new AccountPolls();
  const st = { shown: [] as any[], from: null as string | null };
  const read = async () => {
    maxWaiting = Math.max(maxWaiting, ++waiting);
    try {
      return await callRpc<any[]>(url, "private/get_positions", {}, { token: token.current ?? undefined, timeoutMs: TIMEOUT, id: 1 });
    } finally {
      waiting--;
    }
  };
  const refresh = () =>
    refreshThrough(
      polls,
      read,
      (p) => {
        st.shown = p;
        st.from = token.current;
      },
      () => (st.from = null),
    );
  let gate = pollGate(refresh, () => {
    if (polls.overdue()) st.from = null;
  });
  let timer = setInterval(() => gate.tick(), TICK);
  gate.tick();
  const row = () => positionPhase(st.shown[0], INST as any, 2_000, positionsFresh(token.current, st.from));
  return {
    st,
    polls,
    row,
    refresh,
    /** A new session logged in: a new token, and the effect starts a new poll loop. */
    newSession(t: string) {
      gate.stop();
      clearInterval(timer);
      token.current = t;
      polls.newSession();
      gate = pollGate(refresh, () => {
        if (polls.overdue()) st.from = null;
      });
      timer = setInterval(() => gate.tick(), TICK);
      gate.tick();
    },
    stop() {
      gate.stop();
      clearInterval(timer);
    },
  };
}

test("a matcher that holds the connection open: the row turns unknown, then known again once it answers", async () => {
  mode = "answer";
  settled = false;
  maxWaiting = 0;
  const token = { current: "tok-a" as string | null };
  const p = page(token);
  try {
    await until("first answer", () => p.st.from === "tok-a", 2_000);
    // Final, not processed yet, with fresh data: counted, not unknown.
    assert.equal(settlementUnknown(p.row()), false);
    assert.equal(isOpenPosition(p.row()), true);

    mode = "hang";
    const tookStale = await until("unknown while the matcher holds the connection", () => settlementUnknown(p.row()), 3_000);
    // About FAILED_POLLS_BEFORE_STALE ticks (100 ms each), before the 300 ms read timeout ends the first held request.
    assert.ok(tookStale >= 150 && tookStale < 900, `unknown after ${tookStale} ms`);
    assert.equal(isOpenPosition(p.row()), false);
    // One poll at a time: the held requests do not pile up.
    await sleep(800);
    assert.equal(maxWaiting, 1, `${maxWaiting} reads at once`);
    assert.ok(settlementUnknown(p.row()), "stays unknown while nothing answers");

    // The keeper processed the account meanwhile; the matcher answers again.
    settled = true;
    mode = "answer";
    const tookBack = await until("known again", () => !settlementUnknown(p.row()), 2_000);
    // At most the read timeout of the request still held, plus one tick.
    assert.ok(tookBack < 700, `known again after ${tookBack} ms`);
    const ph = p.row();
    assert.ok(ph.phase === "settled" && ph.credited === true, "paid");
  } finally {
    p.stop();
  }
});

test("an answer to the previous session that arrives after the new session's answer is not shown", async () => {
  mode = "answer";
  settled = false;
  const token = { current: "tok-a" as string | null };
  const p = page(token, 100, 2_000);
  try {
    await until("first answer", () => p.st.from === "tok-a", 2_000);
    // Session A's answers now come late, with the data as it was when asked (not processed).
    slow["tok-a"] = 600;
    await until("a late answer of session A on its way", () => (slowPending["tok-a"] ?? 0) > 0, 2_000);
    // Close session, the keeper processes the account, and a new session logs in.
    settled = true;
    p.newSession("tok-b");
    await until("the new session's answer", () => p.st.from === "tok-b" && p.st.shown[0]?.settled === true, 2_000);
    // Session A's late answer (settled: false) arrives now.
    await until("session A's late answer delivered", () => slowPending["tok-a"] === 0, 2_000);
    await sleep(50);
    assert.equal(p.st.shown[0].settled, true, "the late answer of the old session did not overwrite the new one");
    const ph = p.row();
    assert.ok(ph.phase === "settled" && ph.credited === true);
  } finally {
    delete slow["tok-a"];
    p.stop();
  }
});

test("an answer to the previous session that arrives before the new session's first answer is not taken as fresh", async () => {
  mode = "answer";
  settled = false;
  const token = { current: "tok-c" as string | null };
  const p = page(token, 100, 2_000);
  try {
    await until("first answer", () => p.st.from === "tok-c", 2_000);
    slow["tok-c"] = 300;
    await until("a late answer of session C on its way", () => (slowPending["tok-c"] ?? 0) > 0, 2_000);
    // The keeper processes the account; a new session logs in, and its first answer is slower still.
    settled = true;
    slow["tok-d"] = 900;
    p.newSession("tok-d");
    await until("session C's late answer delivered", () => slowPending["tok-c"] === 0, 2_000);
    await sleep(30);
    // C's answer (not processed) must not pass for session D's: the row stays unknown, not "being credited".
    assert.equal(positionsFresh(token.current, p.st.from), false);
    assert.equal(settlementUnknown(p.row()), true);
    assert.equal(isOpenPosition(p.row()), false);
    await until("session D's first answer", () => p.st.from === "tok-d", 2_000);
    const ph = p.row();
    assert.ok(ph.phase === "settled" && ph.credited === true, "paid, from session D's own answer");
  } finally {
    delete slow["tok-c"];
    delete slow["tok-d"];
    p.stop();
  }
});

test("within one session, a slow older answer does not overwrite a newer one", async () => {
  mode = "answer";
  settled = false;
  const polls = new AccountPolls();
  let shown: any[] = [];
  const refresh = () =>
    refreshThrough(
      polls,
      () => callRpc<any[]>(url, "private/get_positions", {}, { token: "tok-a", timeoutMs: 2_000, id: 1 }),
      (v) => (shown = v),
      () => undefined,
    );
  delayNext = 400;
  const slow = refresh(); // asked while not processed, answered late
  await sleep(50);
  settled = true;
  await refresh(); // asked after processing, answered at once
  assert.equal(shown[0].settled, true);
  await slow;
  assert.equal(shown[0].settled, true, "the older answer arrived later and was not shown");
});
