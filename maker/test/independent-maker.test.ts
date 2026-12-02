/**
 * The example maker's cleanup (maker/examples/independent-maker.ts) against
 * a local stand-in for the matcher that fails on purpose: a 502 from a proxy,
 * a dropped connection, an internal error, a login that ended, a matcher that
 * accepts and never answers, a cancel that answers ok but leaves the order
 * open, an order the matcher never booked, and a final check that cannot be
 * read. Cleanup touches only the run's own orders, tries again a bounded
 * number of times within one deadline, confirms with one more read of the
 * open orders, and names every order it could not cancel. The signal handler
 * stops new orders, exits 130 or 1, and a second signal lists what may be open.
 *
 *   cd maker && pnpm test        (node --test "test/*.test.ts")
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, describe, test } from "node:test";

import { EventEmitter } from "node:events";

import { privateKeyToAccount } from "viem/accounts";

import {
  NotSentError,
  RunBook,
  place,
  cancelRunOrders,
  cleanupReport,
  exitCodeFor,
  installSignals,
  makeCleanup,
  retryable,
  rpc,
  RpcFailure,
  signalGuard,
  TransportError,
  type Maker,
  type RunOrder,
} from "../examples/independent-maker.ts";

type Mode = "502" | "reset" | "internal" | "login" | "lie-ok" | "bad-params" | "hang" | "done-then-502";

const servers: Server[] = [];
after(() => servers.forEach((s) => s.closeAllConnections?.() ?? s.close()));

/** A matcher stand-in: one account's open orders, a login token, and failures queued per method. */
async function stand() {
  const st = {
    url: "",
    token: "t1",
    logins: 0,
    open: new Map<string, { order_id: string; nonce: string; instrument_name: string }>(),
    closed: new Map<string, string>(),
    /** The next calls of a method fail like this, in order. */
    plan: {} as Record<string, Mode[]>,
    /** Every call of these methods fails like this. */
    always: {} as Record<string, Mode>,
    /** Until this time (ms), every call of a method in failFor answers 502. */
    failUntil: 0,
    failFor: new Set<string>(),
    /** When each call arrived (ms), by method. */
    at: {} as Record<string, number[]>,
    calls: [] as { method: string; params: any }[],
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const msg = JSON.parse(raw);
      const answer = (body: object) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }));
      };
      st.calls.push({ method: msg.method, params: msg.params });
      (st.at[msg.method] ??= []).push(Date.now());
      if (msg.method === "private/login") {
        st.logins++;
        return answer({ result: { token: st.token } });
      }
      if (req.headers.authorization !== `Bearer ${st.token}`) return answer({ error: { code: -32001, message: "login required" } });
      const mode = st.plan[msg.method]?.shift() ?? st.always[msg.method];
      if (mode === "hang") return; // accepted, never answered
      if (st.failFor.has(msg.method) && Date.now() < st.failUntil) {
        res.writeHead(502);
        return res.end("bad gateway");
      }
      if (mode === "502") {
        res.writeHead(502, { "content-type": "text/html" });
        return res.end("<html>Bad Gateway</html>");
      }
      if (mode === "reset") return req.socket.destroy();
      if (mode === "internal") return answer({ error: { code: -32603, message: "internal error" } });
      if (mode === "bad-params") return answer({ error: { code: -32602, message: "invalid params" } });
      if (mode === "login") {
        // The login ended (a matcher restart): the token in use is refused from now on.
        st.token = `t${Number(st.token.slice(1)) + 1}`;
        return answer({ error: { code: -32001, message: "login required" } });
      }
      if (msg.method === "private/get_open_orders") return answer({ result: [...st.open.values()] });
      if (msg.method === "private/cancel") {
        const hit = [...st.open.values()].find((o) => o.nonce === msg.params.nonce);
        if (hit && mode === "lie-ok") return answer({ result: { ok: true, remaining_cancelled: "1" } });
        if (hit && mode === "done-then-502") {
          // Carried out, but the answer is lost on the way back.
          st.open.delete(hit.order_id);
          st.closed.set(hit.nonce, "cancelled");
          res.writeHead(502);
          return res.end("bad gateway");
        }
        if (hit) {
          st.open.delete(hit.order_id);
          st.closed.set(hit.nonce, "cancelled");
          return answer({ result: { ok: true, remaining_cancelled: "1" } });
        }
        const was = st.closed.get(msg.params.nonce);
        return answer({ result: { ok: false, reason: was ? `already_${was}` : "unknown_order" } });
      }
      answer({ error: { code: -32601, message: "method not found" } });
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  st.url = `http://127.0.0.1:${(server.address() as any).port}`;
  return st;
}
type Stand = Awaited<ReturnType<typeof stand>>;

const order = (id: string, side = "buy", price = 700): RunOrder => ({ side, price, nonce: `n${id}`, orderId: `o${id}` });
const opened = (st: Stand, o: RunOrder) => st.open.set(o.orderId, { order_id: o.orderId, nonce: o.nonce, instrument_name: "BTC-20261204-61000-C" });
const maker = (st: Stand): Maker => {
  const m = { matcher: st.url, auth: st.token } as Maker;
  m.login = async () => {
    m.auth = (await rpc(st.url, "private/login", {})).token;
    return m.auth;
  };
  return m;
};
const FAST = { tries: 4, baseMs: 5, timeoutMs: 1_000, budgetMs: 5_000 };
const calls = (st: Stand, method: string) => st.calls.filter((c) => c.method === method);
const cancels = (st: Stand) => calls(st, "private/cancel").map((c) => c.params.nonce);

describe("cleanup of the example maker's orders", () => {
  test("transient failures (a 502, a dropped connection, an internal error) are tried again, the final check too; only this run's orders are cancelled", async () => {
    const st = await stand();
    const [a, b, other] = [order("a"), order("b", "sell", 790), order("x")];
    [a, b, other].forEach((o) => opened(st, o));
    st.plan["private/cancel"] = ["reset", "internal"];
    st.plan["private/get_open_orders"] = ["502"];
    const retries: string[] = [];
    const r = await cancelRunOrders(maker(st), [a, b], FAST, { onRetry: (l) => retries.push(l) });
    assert.deepEqual(r.cancelled, [a, b]);
    assert.deepEqual(r.failed, []);
    assert.equal(r.checkError, undefined, "the final check was tried again and ran");
    assert.equal(calls(st, "private/get_open_orders").length, 2, "one 502, then the final read");
    assert.ok(st.open.has(other.orderId), "another order of the same account is left alone");
    assert.deepEqual([...new Set(cancels(st))].sort(), ["na", "nb"]);
    assert.equal(retries.length, 3, "each retry is announced");
    assert.match(retries[0], /try 2 of 4 in/);
    assert.equal(cleanupReport(r).ok, true);
  });

  test("a login that ended is renewed with the session key and the call repeated", async () => {
    const st = await stand();
    const a = order("a");
    opened(st, a);
    st.plan["private/cancel"] = ["login"];
    const m = maker(st);
    const r = await cancelRunOrders(m, [a], FAST);
    assert.deepEqual(r.cancelled, [a]);
    assert.equal(st.logins, 1);
    assert.equal(m.auth, "t2");
  });

  test("an order that filled before cleanup is reported as closed, not as a failure", async () => {
    const st = await stand();
    const [a, b] = [order("a"), order("b", "sell", 790)];
    opened(st, a);
    st.closed.set(b.nonce, "filled");
    const r = await cancelRunOrders(maker(st), [a, b], FAST);
    assert.deepEqual(r.cancelled, [a]);
    assert.deepEqual(r.closed, [{ order: b, reason: "already_filled" }]);
    assert.deepEqual(r.failed, []);
    assert.equal(r.checkError, undefined);
    assert.match(cleanupReport(r).lines.join("\n"), /already closed: sell @ 790 \(nonce nb\): already_filled/);
  });

  test("an order the matcher has not seen (its request may still be on its way) is reported, even when the final check does not show it", async () => {
    const st = await stand();
    const onWay = order("w");
    const r = await cancelRunOrders(maker(st), [onWay], FAST);
    assert.deepEqual(r.closed, []);
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /had not seen it at the cancel; its request may still arrive and be booked/);
    assert.equal(cleanupReport(r).ok, false);
    // One the matcher answered and then did not know is reported too.
    const booked = { ...order("k"), answered: true };
    const r2 = await cancelRunOrders(maker(st), [booked], FAST);
    assert.match(r2.failed[0].error, /booked it but did not know it at the cancel/);
  });

  test("a cancel carried out whose answer was lost: closed when the final check shows it gone, and said so", async () => {
    const st = await stand();
    const a = order("a");
    opened(st, a);
    // Carried out on the first try, and every answer lost (a retry would learn already_cancelled).
    st.plan["private/cancel"] = ["done-then-502", "502", "502", "502"];
    const r = await cancelRunOrders(maker(st), [a], FAST);
    assert.deepEqual(r.failed, []);
    assert.equal(r.closed.length, 1);
    assert.match(r.closed[0].reason, /not open at the final check \(the cancel's answer was lost: .*HTTP 502/);
    assert.match(cleanupReport(r).lines.join("\n"), /already closed: buy @ 700 \(nonce na\): not open at the final check/);
  });

  test("a short outage is ridden out by waiting between tries, not by trying faster", async () => {
    const st = await stand();
    const a = order("a");
    opened(st, a);
    st.failFor = new Set(["private/cancel"]);
    st.failUntil = Date.now() + 300;
    const r = await cancelRunOrders(maker(st), [a], { tries: 4, baseMs: 100, timeoutMs: 1_000, budgetMs: 5_000 });
    assert.deepEqual(r.cancelled, [a]);
    const t = st.at["private/cancel"];
    assert.ok(t.length >= 3, `tried ${t.length} times`);
    assert.ok(t[1] - t[0] >= 90 && t[2] - t[1] >= 190, `backoff between tries: ${t.map((x) => x - t[0]).join(", ")} ms`);
  });

  test("a cancel that keeps failing is named, with its nonce, after a bounded number of tries", async () => {
    const st = await stand();
    const [a, b] = [order("a"), order("b", "sell", 790)];
    [a, b].forEach((o) => opened(st, o));
    st.always["private/cancel"] = "502";
    const r = await cancelRunOrders(maker(st), [a, b], FAST);
    assert.deepEqual(r.cancelled, []);
    assert.deepEqual(r.failed.map((f) => f.order), [a, b]);
    assert.match(r.failed[0].error, /HTTP 502 without a JSON-RPC answer/);
    assert.equal(cancels(st).length, 8, "4 tries for each order, no more");
    const rep = cleanupReport(r);
    assert.equal(rep.ok, false);
    assert.match(rep.lines.join("\n"), /NOT CANCELLED, may still trade: buy @ 700 \(order oa, nonce na\)/);
    assert.match(rep.lines.join("\n"), /NOT CANCELLED, may still trade: sell @ 790 \(order ob, nonce nb\)/);
  });

  test("the final check catches a cancel that answered ok but left the order open, also after a 502 on that check", async () => {
    const st = await stand();
    const a = order("a");
    opened(st, a);
    st.plan["private/cancel"] = ["lie-ok"];
    st.plan["private/get_open_orders"] = ["502"];
    const r = await cancelRunOrders(maker(st), [a], FAST);
    assert.deepEqual(r.cancelled, []);
    assert.deepEqual(r.failed, [{ order: a, error: "still open after the cancel" }]);
    assert.equal(r.checkError, undefined);
  });

  test("when the final check cannot be read, the cancels the matcher confirmed stand and the failed one is reported", async () => {
    const st = await stand();
    const [a, b] = [order("a"), order("b", "sell", 790)];
    [a, b].forEach((o) => opened(st, o));
    st.always["private/get_open_orders"] = "502";
    st.plan["private/cancel"] = ["bad-params"];
    const r = await cancelRunOrders(maker(st), [a, b], FAST);
    assert.deepEqual(r.cancelled, [b]);
    assert.deepEqual(r.failed.map((f) => f.order), [a]);
    assert.match(r.failed[0].error, /invalid params/);
    assert.match(r.checkError!, /HTTP 502/);
    assert.match(cleanupReport(r).lines.join("\n"), /final check of the open orders did not happen/);
  });

  test("an answer that cannot get better is not tried again", async () => {
    const st = await stand();
    const a = order("a");
    opened(st, a);
    st.plan["private/cancel"] = ["bad-params"];
    await cancelRunOrders(maker(st), [a], FAST);
    assert.equal(cancels(st).length, 1);
    assert.equal(retryable(new RpcFailure("x", -32602, "invalid params")), false);
    assert.equal(retryable(new RpcFailure("x", -32001, "login required")), true);
    assert.equal(retryable(new TransportError("x")), true);
  });

  test("a matcher that accepts and never answers: cleanup ends within its budget and reports every order", async () => {
    const st = await stand();
    const [a, b, c] = [order("a"), order("b", "sell", 790), order("c", "buy", 701)];
    [a, b, c].forEach((o) => opened(st, o));
    st.always["private/cancel"] = "hang";
    st.always["private/get_open_orders"] = "hang";
    const t0 = Date.now();
    const r = await cancelRunOrders(maker(st), [a, b, c], { tries: 4, baseMs: 50, timeoutMs: 200, budgetMs: 1_500 });
    const took = Date.now() - t0;
    assert.ok(took < 2_000, `within the budget plus one call (${took} ms)`);
    assert.deepEqual(r.failed.map((f) => f.order), [a, b, c]);
    assert.match(r.failed[0].error, /timed out/);
    assert.ok(r.checkError, "the final check did not happen");
  });

  test("an unreachable matcher fails every order after the bounded tries, and says so", async () => {
    const m = { matcher: "http://127.0.0.1:9", auth: "t", login: async () => "t" } as unknown as Maker;
    const a = order("a");
    const t0 = Date.now();
    const r = await cancelRunOrders(m, [a], FAST);
    assert.ok(Date.now() - t0 < 5_000, "bounded");
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /matcher not reached/);
    assert.match(r.checkError!, /matcher not reached/);
  });

  test("orders leaving the run's list while cleanup works through it are all still tried", async () => {
    const st = await stand();
    const book = new RunBook();
    const os = [order("a"), order("b"), order("c")];
    os.forEach((o) => {
      opened(st, o);
      book.add(o);
    });
    const r = await cancelRunOrders(maker(st), book.orders, FAST, { onDone: (o) => book.drop(o) });
    assert.deepEqual(r.cancelled, os);
    assert.deepEqual(book.orders, [], "each one left the list once confirmed closed");
    assert.equal(book.all.length, 3, "all orders sent are kept for their fills");
  });
});

describe("placing", () => {
  test("nothing is sent once the run is stopping, and a failed epoch read sends nothing either", async () => {
    const st = await stand();
    // Anvil's public test key 0, for signing only; no chain is touched.
    const key = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    const m = {
      matcher: st.url,
      auth: st.token,
      clearing: "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0",
      main: key,
      session: key,
      pub: { readContract: async () => 0n },
    } as unknown as Maker;
    const inst = { series_id: 1, cutoff: Math.floor(Date.now() / 1000) + 3600 };
    await assert.rejects(place(m, inst, "buy", 1, 700, "gtc", 1n, () => false), NotSentError);
    const broken = { ...m, pub: { readContract: async () => { throw new Error("rpc down"); } } } as unknown as Maker;
    await assert.rejects(place(broken, inst, "buy", 1, 700, "gtc", 2n), (e: Error) => e instanceof NotSentError && /epoch read failed/.test(e.message));
    assert.equal(calls(st, "private/order").length, 0);
  });
});

describe("the run's cleanup (makeCleanup)", () => {
  const quiet = { log: () => undefined, shout: () => undefined };

  test("runs once however often it is asked for, and stops new orders", async () => {
    const st = await stand();
    const book = new RunBook();
    const a = order("a");
    opened(st, a);
    book.add(a);
    const cleanup = makeCleanup(maker(st), book, { ...quiet, budget: FAST });
    const [x, y] = await Promise.all([cleanup(), cleanup()]);
    assert.equal(x, true);
    assert.equal(y, true);
    assert.equal(book.stopping, true);
    assert.deepEqual(cancels(st), ["na"], "one cancel, not two");
  });

  test("waits for an order on its way, so it is cancelled instead of reported unseen", async () => {
    const st = await stand();
    const book = new RunBook();
    const a = order("a");
    book.add(a);
    // The place request lands 150 ms after cleanup starts.
    void book.track(
      new Promise<void>((done) =>
        setTimeout(() => {
          opened(st, a);
          a.answered = true;
          done();
        }, 150),
      ),
    );
    const ok = await makeCleanup(maker(st), book, { ...quiet, waitMs: 2_000, budget: FAST })();
    assert.equal(ok, true);
    assert.equal(st.open.has(a.orderId), false);
  });

  test("an order still on its way after the wait is reported, never as closed", async () => {
    const st = await stand();
    const book = new RunBook();
    const a = order("a");
    book.add(a);
    void book.track(new Promise<void>((done) => setTimeout(done, 1_000)));
    const lines: string[] = [];
    const ok = await makeCleanup(maker(st), book, { log: (l) => lines.push(l), shout: (l) => lines.push(l), waitMs: 100, budget: FAST })();
    assert.equal(ok, false);
    assert.match(lines.join("\n"), /NOT CANCELLED, may still trade: buy @ 700 .*its request may still arrive/);
  });

  test("--keep leaves the orders alone", async () => {
    const st = await stand();
    const book = new RunBook();
    book.add(order("a"));
    assert.equal(await makeCleanup(maker(st), book, { ...quiet, keep: true })(), true);
    assert.equal(st.calls.length, 0);
  });

  test("the exit code is 1 after an error or when an order may still be open", () => {
    assert.equal(exitCodeFor(false, true), 0);
    assert.equal(exitCodeFor(false, false), 1);
    assert.equal(exitCodeFor(true, true), 1);
    assert.equal(exitCodeFor(true, false), 1);
  });

  test("signals are caught every time, not once", () => {
    const proc = new EventEmitter();
    const seen: string[] = [];
    installSignals(proc, (sig) => seen.push(sig));
    proc.emit("SIGINT");
    proc.emit("SIGINT");
    proc.emit("SIGTERM");
    assert.deepEqual(seen, ["SIGINT", "SIGINT", "SIGTERM"]);
  });
});

describe("the signal handler", () => {
  const guard = (cleanupOk: Promise<boolean>) => {
    const book = new RunBook();
    book.add(order("a"));
    book.add(order("b", "sell", 790));
    const seen = { exits: [] as number[], said: [] as string[], shouted: [] as string[], cleanups: 0 };
    const on = signalGuard({
      book,
      cleanup: () => {
        seen.cleanups++;
        return cleanupOk;
      },
      exit: (c) => seen.exits.push(c),
      say: (s) => seen.said.push(s),
      shout: (s) => seen.shouted.push(s),
    });
    return { book, seen, on };
  };

  test("the first signal stops new orders, cleans up, and exits 130 when every order is closed", async () => {
    const g = guard(Promise.resolve(true));
    g.on("SIGINT");
    assert.equal(g.book.stopping, true, "no new orders from now on");
    await new Promise((r) => setImmediate(r));
    assert.equal(g.seen.cleanups, 1);
    assert.deepEqual(g.seen.exits, [130]);
  });

  test("a cleanup that could not cancel everything exits 1", async () => {
    const g = guard(Promise.resolve(false));
    g.on("SIGTERM");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(g.seen.exits, [1]);
  });

  test("a second signal during a slow cleanup stops at once and lists the orders that may still be open", async () => {
    let finish!: (ok: boolean) => void;
    const g = guard(new Promise((r) => (finish = r)));
    g.on("SIGINT");
    // Cleanup has heard back about one order so far.
    g.book.notes.set(g.book.orders[0], "cancel answered ok, final check pending");
    g.on("SIGINT");
    assert.deepEqual(g.seen.exits, [1]);
    assert.equal(g.seen.cleanups, 1, "cleanup is not started twice");
    const text = g.seen.shouted.join("\n");
    assert.match(text, /SIGINT again: stopping now/);
    assert.match(text, /buy @ 700 \(order oa, nonce na\): cancel answered ok, final check pending/);
    assert.match(text, /sell @ 790 \(order ob, nonce nb\)$/m);
    finish(true);
  });

  test("an order already confirmed closed is not in the second signal's list", async () => {
    let finish!: (ok: boolean) => void;
    const g = guard(new Promise((r) => (finish = r)));
    g.on("SIGINT");
    g.book.drop(g.book.orders[0]);
    g.on("SIGINT");
    const text = g.seen.shouted.join("\n");
    assert.doesNotMatch(text, /nonce na/);
    assert.match(text, /nonce nb/);
    finish(true);
  });

  test("an order on its way is waited for before cleanup reads anything", async () => {
    const book = new RunBook();
    let land!: () => void;
    const placing = book.track(new Promise<void>((r) => (land = r)));
    let settled = false;
    const wait = book.settled().then(() => (settled = true));
    await new Promise((r) => setImmediate(r));
    assert.equal(settled, false);
    land();
    await placing;
    await wait;
    assert.equal(settled, true);
  });
});
