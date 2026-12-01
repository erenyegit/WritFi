/**
 * Sponsored (zero-ETH) participation through the matcher's relayer:
 *   S21  one transaction per signed struct, also across kill -9 at every step
 *        (after persist, after broadcast, a dropped transaction), limits and
 *        budget refusals that send nothing
 *   S23  a revoke is not held up by grants (own sender, own queue, own budget);
 *        its off-chain effect is immediate, applied even when it is not
 *        sponsored, and survives kill -9
 * Users here are fresh keys that never hold ETH.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";

import { hashTypedData, parseEventLogs } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { clearingAbi } from "../shared/abi.ts";
import { ACCOUNT_REVOKE_TYPES, SESSION_GRANT_TYPES, USDC, eip712Domain, type Address, type Hex } from "../shared/orders.ts";
import { Db } from "../src/db.ts";
import { KEYS, Stack, later, sleep, type Actor } from "./harness.ts";

const JOIN = privateKeyToAccount(KEYS[7]).address;
const REVOKE = privateKeyToAccount(KEYS[8]).address;
const RELAY_ENV = { RELAYER_JOIN_PRIVATE_KEY: KEYS[7], RELAYER_REVOKE_PRIVATE_KEY: KEYS[8] };
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

type Reply = { result?: any; error?: { code: number; message: string; data?: any } };

/**
 * A JSON-RPC call as a browser behind the proxy makes it: the proxy (here the
 * loopback peer) appends the client's address as the rightmost hop, after
 * whatever the client wrote itself. That hop decides the per-IP limit.
 */
async function call(s: Stack, method: string, params: unknown, ip = "198.51.100.1"): Promise<Reply> {
  const r = await fetch(s.matcherUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.250, ${ip}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as Reply;
}

let nonceSeq = BigInt(Date.now()) * 1000n;

async function signGrant(s: Stack, user: Actor, o: { key?: PrivateKeyAccount; faucet?: boolean; ttl?: number; deadline?: number; nonce?: bigint } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const key = o.key ?? privateKeyToAccount(generatePrivateKey());
  const g = {
    account: user.address,
    sessionKey: key.address,
    sessionExpiry: BigInt(now + (o.ttl ?? 86_400)),
    claimFaucet: o.faucet ?? true,
    deadline: BigInt(o.deadline ?? now + 900),
    nonce: o.nonce ?? nonceSeq++,
  };
  const typed = { domain: eip712Domain(s.clearing), types: SESSION_GRANT_TYPES, primaryType: "SessionGrant", message: g } as const;
  const signature = await privateKeyToAccount(user.key).signTypedData(typed);
  const grant = { ...g, sessionExpiry: g.sessionExpiry.toString(), deadline: g.deadline.toString(), nonce: g.nonce.toString() };
  return { key, id: hashTypedData(typed), params: { grant, signature }, signature };
}

async function signRevoke(s: Stack, user: Actor, o: { key?: Address; bumpEpoch?: boolean; nonce?: bigint } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const r = { account: user.address, sessionKey: o.key ?? ZERO, bumpEpoch: o.bumpEpoch ?? false, deadline: BigInt(now + 900), nonce: o.nonce ?? nonceSeq++ };
  const typed = { domain: eip712Domain(s.clearing), types: ACCOUNT_REVOKE_TYPES, primaryType: "AccountRevoke", message: r } as const;
  const signature = await privateKeyToAccount(user.key).signTypedData(typed);
  return { id: hashTypedData(typed), params: { revoke: { ...r, deadline: r.deadline.toString(), nonce: r.nonce.toString() }, signature }, signature };
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined as T);
    if (v !== undefined && ok(v)) return v;
    if (Date.now() - t0 > ms) return v;
    await sleep(150);
  }
}

const status = async (s: Stack, id: string) => (await call(s, "public/relay_status", { request_id: id })).result;
const settledRelay = (s: Stack, id: string, ms = 20_000) => until(() => status(s, id), (r: any) => ["confirmed", "reverted", "superseded", "expired", "failed"].includes(r?.status), ms);
const txCount = (s: Stack, a: Address) => s.pub.getTransactionCount({ address: a });
const eth = (s: Stack, a: Address) => s.pub.getBalance({ address: a });

async function events(s: Stack, account: Address, name: "SessionAuthorized" | "FaucetCredited" | "SessionRevoked" | "EpochBumped") {
  const logs = await s.pub.getLogs({ address: s.clearing, fromBlock: 0n, toBlock: "latest" });
  return (parseEventLogs({ abi: clearingAbi, logs, eventName: name }) as any[]).filter((e) => e.args.account.toLowerCase() === account.toLowerCase());
}

/** The relayer's transaction rows for a request, read straight from the database of a matcher that is not running. */
async function txRows(s: Stack, id: string) {
  const db = await Db.open(resolve(s.dir, "db"));
  try {
    return await db.relayTxs(id);
  } finally {
    await db.close();
  }
}

async function sessionOnChain(s: Stack, a: Address, key: Address) {
  const r = (await s.pub.readContract({ address: s.clearing, abi: clearingAbi, functionName: "sessions", args: [a, key] })) as readonly [bigint, boolean];
  return { expiry: Number(r[0]), revoked: r[1] };
}

/** A zero-ETH user with a sponsored session (and the faucet's 25,000 in the clearing), logged in with that session. */
async function joined(s: Stack, ip: string) {
  const u = s.actor();
  const g = await signGrant(s, u);
  const r = await call(s, "public/relay_session_grant", g.params, ip);
  assert.ok(r.result, JSON.stringify(r.error));
  assert.equal((await settledRelay(s, g.id))?.status, "confirmed");
  u.session = g.key;
  await s.login(u);
  return u;
}

describe("S21 relayer: one transaction per signature, limits, end to end", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  const base = { ...RELAY_ENV, RELAY_JOINS_PER_IP_DAY: "3", RELAY_REVOKES_PER_ACCOUNT_DAY: "1" };
  before(async () => {
    s = await Stack.start("relay", { env: base });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  test("R31a relay_info names both senders and the account's quotas", async () => {
    const u = s.actor();
    const r = (await call(s, "public/relay_info", { account: u.address }, "198.51.100.10")).result;
    assert.equal(r.enabled, true);
    assert.equal(r.join_sender, JOIN);
    assert.equal(r.revoke_sender, REVOKE);
    assert.equal(r.faucet_amount, "25000.000000");
    assert.equal(r.max_session_ttl_s, 604_800);
    assert.equal(r.max_deadline_s, 3_600);
    assert.deepEqual(r.budget, { join_ok: true, revoke_ok: true });
    assert.deepEqual(r.account, { faucet_ready: true, faucet_cooldown_s: 0, joins_left_today: 3, revokes_left_today: 1, has_active_session: false, open_orders: 0 });
    const h = await (await fetch(`${s.matcherUrl}/health`)).json();
    assert.equal(h.relayer.enabled, true);
    assert.equal(h.relayer.join_sender, JOIN);
    assert.equal(h.relayer.revoke_sender, REVOKE);
    assert.deepEqual(h.relayer.queue, { join: 0, revoke: 0 });
    assert.deepEqual(h.relayer.in_flight_age_s, { join: null, revoke: null });
    assert.deepEqual(h.relayer.oldest_queued_age_s, { join: null, revoke: null });
    assert.equal(h.relayer.recovering, false);
    // An id the relayer never saw is an error, never a null result (the terminal relies on it).
    const unknown = await call(s, "public/relay_status", { request_id: `0x${"ab".repeat(32)}` });
    assert.equal(unknown.result, undefined);
    assert.equal(unknown.error?.code, -32602);
    assert.match(unknown.error!.message, /unknown request_id/);
  });

  test("S21a the same signature twice: one transaction, the second call returns the first's record", async () => {
    const u = s.actor();
    const g = await signGrant(s, u);
    const n0 = await txCount(s, JOIN);
    // Both at once: the matcher must not create two records or two transactions.
    const [a, b] = await Promise.all([
      call(s, "public/relay_session_grant", g.params, "198.51.100.11"),
      call(s, "public/relay_session_grant", g.params, "198.51.100.11"),
    ]);
    assert.ok(a.result && b.result, JSON.stringify([a.error, b.error]));
    assert.equal(a.result.request_id, g.id);
    assert.equal(b.result.request_id, g.id);
    assert.deepEqual([a.result.duplicate, b.result.duplicate].sort(), [false, true]);
    const st = await settledRelay(s, g.id);
    assert.equal(st.status, "confirmed");
    assert.equal(st.kind, "grant");
    assert.equal(st.txs.length, 1);
    const again = (await call(s, "public/relay_session_grant", g.params, "198.51.100.11")).result;
    assert.deepEqual(again, { request_id: g.id, status: "confirmed", tx_hash: st.tx_hash, duplicate: true });
    assert.equal(await txCount(s, JOIN), n0 + 1, "the join sender's nonce advanced by exactly one");
    assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
    assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
    const rc = await s.pub.getTransactionReceipt({ hash: st.tx_hash });
    assert.equal(rc.from.toLowerCase(), JOIN.toLowerCase());
    // The service log: every step, no signature and no key.
    await sleep(200);
    const lines = s.logs.join("").split("\n").filter((l) => l.startsWith("[event] ")).map((l) => JSON.parse(l.slice(8)));
    const mine = lines.filter((e) => e.request_id === g.id).map((e) => e.kind);
    for (const k of ["relay_accepted", "relay_signed", "relay_broadcast", "relay_confirmed"]) assert.ok(mine.includes(k), `${k} in ${mine}`);
    const all = s.logs.join("");
    assert.ok(!all.includes(g.signature.slice(2, 66)), "no signature in the log");
    for (const k of [KEYS[7], KEYS[8], u.key]) assert.ok(!all.includes(k.slice(2)), "no private key in the log");
  });

  test("S21e zero ETH end to end: one signature, 25,000 tUSDC, a session; 3 lots bid, 1 fills, cancel 2, reduce-only sell; never any ETH", async () => {
    const u = await joined(s, "198.51.100.12");
    assert.equal(await eth(s, u.address), 0n);
    assert.equal((await s.chainBalance(u)).balance, 25_000n * USDC);
    const auth = await events(s, u.address, "SessionAuthorized");
    assert.equal(auth.length, 1);
    assert.equal(auth[0].args.key.toLowerCase(), u.session!.address.toLowerCase());
    const info = (await call(s, "public/relay_info", { account: u.address }, "198.51.100.12")).result.account;
    assert.equal(info.has_active_session, true);
    assert.equal(info.faucet_ready, false);
    assert.ok(info.faucet_cooldown_s > 86_000);

    const m = await s.trader(10_000n);
    await s.feed([{ name: ser.name, mark: 100 }]);
    await s.order(m, ser, { isBuy: false, lots: 1, price: 100 });
    const bid = await s.order(u, ser, { isBuy: true, lots: 3, price: 100 });
    assert.equal(bid.order.signed_by, "session");
    assert.equal(bid.fills.length, 1);
    await s.settled();
    let o = await s.orderStatus(u, bid.nonce);
    assert.equal(o.order_status, "open");
    assert.equal(o.filled_lots, 1);
    assert.equal(await s.position(u, ser.id), 1n);
    const c = await s.rpc("private/cancel", { nonce: bid.nonce.toString() }, u.token);
    assert.equal(c.ok, true);
    assert.equal(c.remaining_cancelled, "2");
    o = await s.orderStatus(u, bid.nonce);
    assert.equal(o.order_status, "cancelled");
    assert.equal(o.filled_lots, 1);

    await s.order(m, ser, { isBuy: true, lots: 1, price: 95 });
    const sell = await s.order(u, ser, { isBuy: false, lots: 1, price: 95, tif: "ioc", reduceOnly: true });
    assert.equal(sell.fills.length, 1);
    await s.settled();
    assert.equal((await s.orderStatus(u, sell.nonce)).order_status, "filled");
    assert.equal(await s.position(u, ser.id), 0n);
    assert.equal(await eth(s, u.address), 0n, "the user never needed ETH");
    // 25,000 - 1.00 premium paid + 0.95 premium received.
    assert.equal((await s.chainBalance(u)).balance, 25_000n * USDC - 1_000_000n + 950_000n);
  });

  test("R31b limits: a second faucet claim within 24 h, a 4th join of an account, a 4th join from one IP; nothing is sent", async () => {
    const x = s.actor();
    const ip = "198.51.100.21";
    const g1 = await signGrant(s, x);
    assert.ok((await call(s, "public/relay_session_grant", g1.params, ip)).result);
    assert.equal((await settledRelay(s, g1.id)).status, "confirmed");

    let n = await txCount(s, JOIN);
    const again = await call(s, "public/relay_session_grant", (await signGrant(s, x, { faucet: true })).params, ip);
    assert.equal(again.error?.code, -32016);
    assert.match(again.error!.message, /faucet already claimed in the last 24 h/);
    assert.equal(await txCount(s, JOIN), n, "a refused grant sends nothing");

    for (let i = 0; i < 2; i++) {
      const g = await signGrant(s, x, { faucet: false });
      assert.ok((await call(s, "public/relay_session_grant", g.params, ip)).result);
      assert.equal((await settledRelay(s, g.id)).status, "confirmed");
    }
    n = await txCount(s, JOIN);
    const fourth = await call(s, "public/relay_session_grant", (await signGrant(s, x, { faucet: false })).params, "198.51.100.22");
    assert.equal(fourth.error?.code, -32014);
    assert.match(fourth.error!.message, /rate limited: this account/);
    assert.equal(await txCount(s, JOIN), n);
    assert.equal((await call(s, "public/relay_info", { account: x.address }, ip)).result.account.joins_left_today, 0);
    assert.equal((await events(s, x.address, "FaucetCredited")).length, 1);
    assert.equal((await events(s, x.address, "SessionAuthorized")).length, 3);

    // Three different accounts from one IP, then a fourth: refused for the IP.
    const ipB = "198.51.100.23";
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const g = await signGrant(s, s.actor(), { faucet: false });
      assert.ok((await call(s, "public/relay_session_grant", g.params, ipB)).result);
      ids.push(g.id);
    }
    for (const id of ids) assert.equal((await settledRelay(s, id)).status, "confirmed");
    n = await txCount(s, JOIN);
    const byIp = await call(s, "public/relay_session_grant", (await signGrant(s, s.actor(), { faucet: false })).params, ipB);
    assert.equal(byIp.error?.code, -32014);
    assert.match(byIp.error!.message, /rate limited: this IP address/);
    assert.equal(await txCount(s, JOIN), n);
  });

  test("R31c bad requests are refused before anything is recorded or sent", async () => {
    const u = s.actor();
    const ip = "198.51.100.24";
    const n = await txCount(s, JOIN);
    // Signed by another key.
    const g = await signGrant(s, u);
    const forged = await signGrant(s, s.actor());
    const bad = await call(s, "public/relay_session_grant", { grant: g.params.grant, signature: forged.signature }, ip);
    assert.equal(bad.error?.code, -32011);
    // High-s twin of a valid signature (same signer, malleable form).
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const sHex = g.signature.slice(66, 130);
    const v = parseInt(g.signature.slice(130, 132), 16);
    const high = (g.signature.slice(0, 66) + (N - BigInt(`0x${sHex}`)).toString(16).padStart(64, "0") + (v === 27 ? "1c" : "1b")) as Hex;
    assert.equal((await call(s, "public/relay_session_grant", { grant: g.params.grant, signature: high }, ip)).error?.code, -32011);
    // Deadline more than an hour ahead, or passed.
    const far = await signGrant(s, u, { deadline: Math.floor(Date.now() / 1000) + 3_700 });
    assert.equal((await call(s, "public/relay_session_grant", far.params, ip)).error?.code, -32012);
    const past = await signGrant(s, u, { deadline: Math.floor(Date.now() / 1000) - 5 });
    assert.equal((await call(s, "public/relay_session_grant", past.params, ip)).error?.code, -32012);
    // Session longer than 7 days.
    const long = await signGrant(s, u, { ttl: 8 * 86_400 });
    const lr = await call(s, "public/relay_session_grant", long.params, ip);
    assert.equal(lr.error?.code, -32016);
    assert.match(lr.error!.message, /bad session expiry/);
    // Malformed.
    assert.equal((await call(s, "public/relay_session_grant", { grant: { ...g.params.grant, nonce: 5 }, signature: g.signature }, ip)).error?.code, -32602);
    assert.equal(await txCount(s, JOIN), n);
    assert.equal((await call(s, "public/relay_status", { request_id: g.id })).error?.code, -32602, "nothing was recorded");
  });

  test("S23a with a grant held in its queue, a revoke goes out on its own sender; the off-chain cancel is immediate", async () => {
    const u = await joined(s, "198.51.100.31");
    const k1 = u.session!;
    await s.feed([{ name: ser.name, mark: 100 }]);
    const bid1 = await s.order(u, ser, { isBuy: true, lots: 2, price: 90 });
    assert.equal(bid1.status, "open");
    await call(s, "dev/hold_relayer", { join: true, revoke: true });
    const k2 = privateKeyToAccount(generatePrivateKey());
    const g2 = await signGrant(s, u, { key: k2, faucet: false });
    const gr = (await call(s, "public/relay_session_grant", g2.params, "198.51.100.31")).result;
    assert.equal(gr.status, "queued");
    const nRevoke = await txCount(s, REVOKE);

    const rv = await signRevoke(s, u, { key: k1.address });
    const r = (await call(s, "public/relay_revoke", rv.params, "198.51.100.31")).result;
    assert.equal(r.request_id, rv.id);
    assert.equal(r.status, "queued");
    assert.equal(r.sponsored, true);
    assert.equal(r.duplicate, false);
    assert.equal(r.offchain_cancelled, 1);
    // Right after the call, nothing sent yet: the key's order is cancelled and the key is refused.
    assert.equal((await sessionOnChain(s, u.address, k1.address)).revoked, false, "not on chain yet");
    await s.loginMain(u); // the revoked key's own login no longer works
    const o1 = await s.orderStatus(u, bid1.nonce);
    assert.equal(o1.order_status, "cancelled");
    assert.equal(o1.cancel_reason, "session_revoked");
    const late = await s.order(u, ser, { isBuy: true, lots: 1, price: 90 });
    assert.equal(late.status, "rejected");
    assert.equal(late.reason, "session_invalid");

    // Release only the revoke sender: it lands while the grant still waits.
    await call(s, "dev/hold_relayer", { revoke: false });
    const st = await settledRelay(s, rv.id);
    assert.equal(st.status, "confirmed");
    assert.equal(st.kind, "revoke");
    assert.equal((await s.pub.getTransactionReceipt({ hash: st.tx_hash })).from.toLowerCase(), REVOKE.toLowerCase());
    assert.equal(await txCount(s, REVOKE), nRevoke + 1);
    assert.equal((await sessionOnChain(s, u.address, k1.address)).revoked, true);
    assert.equal((await status(s, g2.id)).status, "queued", "the grant is still held");
    await call(s, "dev/hold_relayer", { join: false });
    assert.equal((await settledRelay(s, g2.id)).status, "confirmed");
    assert.equal((await sessionOnChain(s, u.address, k2.address)).revoked, false);
  });

  test("S23b over the revoke limit: refused with a clear message, the off-chain revoke still applies; no session and no orders: not sponsored", async () => {
    // First use up the account's one sponsored revoke of the day (the limit is 1 on
    // this stack) on a second key of the account: only a key active on chain is sponsored.
    const u = await joined(s, "198.51.100.32");
    const extra = await signGrant(s, u, { faucet: false });
    assert.ok((await call(s, "public/relay_session_grant", extra.params, "198.51.100.32")).result);
    assert.equal((await settledRelay(s, extra.id)).status, "confirmed");
    const first = await signRevoke(s, u, { key: extra.key.address });
    assert.ok((await call(s, "public/relay_revoke", first.params, "198.51.100.32")).result);
    assert.equal((await settledRelay(s, first.id)).status, "confirmed");

    const k = u.session!;
    await s.feed([{ name: ser.name, mark: 100 }]);
    const bid = await s.order(u, ser, { isBuy: true, lots: 1, price: 89 });
    assert.equal(bid.status, "open");
    const nRevoke = await txCount(s, REVOKE);
    const rv = await signRevoke(s, u, { key: k.address });
    const r = await call(s, "public/relay_revoke", rv.params, "198.51.100.32");
    assert.equal(r.error?.code, -32014);
    assert.match(r.error!.message, /rate limited: this account has used its 1 sponsored revokes .*off-chain revoke is applied/);
    assert.equal(r.error!.data.offchain_cancelled, 1);
    assert.equal(r.error!.data.request_id, rv.id);
    await s.loginMain(u);
    const o = await s.orderStatus(u, bid.nonce);
    assert.equal(o.order_status, "cancelled");
    assert.equal(o.cancel_reason, "session_revoked");
    assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 89 })).reason, "session_invalid");
    assert.equal((await sessionOnChain(s, u.address, k.address)).revoked, false, "only off chain");

    // bumpEpoch, also over the limit: every open order of the account goes, older epochs are refused.
    const mainBid = await s.order(u, ser, { isBuy: true, lots: 1, price: 88, main: true });
    assert.equal(mainBid.status, "open");
    const bump = await call(s, "public/relay_revoke", (await signRevoke(s, u, { bumpEpoch: true })).params, "198.51.100.32");
    assert.equal(bump.error?.code, -32014);
    assert.equal(bump.error!.data.offchain_cancelled, 1);
    const mo = await s.orderStatus(u, mainBid.nonce);
    assert.equal(mo.cancel_reason, "invalidated");
    assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 88, main: true })).reason, "stale_epoch");
    assert.equal(await txCount(s, REVOKE), nRevoke, "nothing was sent");

    // Nothing to revoke (a fresh account: an unknown key, a bump with no orders and no
    // session): not sponsored, and nothing is recorded, neither a request nor a log entry.
    const z = s.actor();
    const zKey = await signRevoke(s, z, { key: privateKeyToAccount(generatePrivateKey()).address });
    const zBump = await signRevoke(s, z, { bumpEpoch: true });
    for (const x of [zKey, zBump]) {
      const nz = await call(s, "public/relay_revoke", x.params, "198.51.100.33");
      assert.equal(nz.error?.code, -32017);
      assert.match(nz.error!.message, /nothing to revoke.*nothing was recorded/);
      assert.equal(nz.error!.data.offchain_applied, false, "refused before the off-chain step: nothing applied");
      assert.equal(nz.error!.data.offchain_cancelled, undefined);
      assert.equal((await call(s, "public/relay_status", { request_id: x.id })).error?.code, -32602, "no request row");
    }
    await sleep(200);
    assert.ok(!s.logs.join("").toLowerCase().includes(z.address.toLowerCase().slice(2)), "no key_revoked or epoch_floor entry for it");
    assert.equal(await txCount(s, REVOKE), nRevoke);

    // S23c the off-chain revoke and the epoch floor survive kill -9.
    await s.kill9AndRestart(base);
    await s.loginMain(u);
    assert.equal((await s.orderStatus(u, bid.nonce)).cancel_reason, "session_revoked");
    assert.equal((await s.orderStatus(u, mainBid.nonce)).cancel_reason, "invalidated");
    assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 87 })).reason, "session_invalid");
    assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 87, main: true })).reason, "stale_epoch");
    await assert.rejects(s.login(u), /session key not authorized/);
  });

  test("R31d grants out of budget: a revoke still goes out on its own share; all budget used up: refused, nothing sent; relay disabled: -32010", async () => {
    const u = await joined(s, "198.51.100.41");
    const w = await joined(s, "198.51.100.42");
    await s.feed([{ name: ser.name, mark: 100 }]);
    const bidU = await s.order(u, ser, { isBuy: true, lots: 1, price: 86 });
    const bidW = await s.order(w, ser, { isBuy: true, lots: 1, price: 85 });
    assert.equal(bidU.status, "open");
    assert.equal(bidW.status, "open");

    // 0.0001 ETH left for grants (already spent today), 0.0099 ETH for revokes.
    await s.kill9AndRestart({ ...base, RELAY_REVOKE_BUDGET_SHARE: "0.99" });
    assert.deepEqual((await call(s, "public/relay_info", {})).result.budget, { join_ok: false, revoke_ok: true });
    let nJoin = await txCount(s, JOIN);
    const g = await call(s, "public/relay_session_grant", (await signGrant(s, s.actor())).params, "198.51.100.43");
    assert.equal(g.error?.code, -32015);
    assert.match(g.error!.message, /budget for joins is used up for today/);
    assert.equal(await txCount(s, JOIN), nJoin);
    const rvU = await signRevoke(s, u, { key: u.session!.address });
    const r = (await call(s, "public/relay_revoke", rvU.params, "198.51.100.41")).result;
    assert.equal(r.sponsored, true);
    assert.equal(r.offchain_cancelled, 1);
    const st = await settledRelay(s, rvU.id);
    assert.equal(st.status, "confirmed");
    assert.equal((await s.pub.getTransactionReceipt({ hash: st.tx_hash })).from.toLowerCase(), REVOKE.toLowerCase());
    assert.equal((await sessionOnChain(s, u.address, u.session!.address)).revoked, true);

    // Nothing left at all: both refused, the off-chain revoke still applies.
    await s.kill9AndRestart({ ...base, RELAY_DAILY_GAS_BUDGET_ETH: "0.000000001" });
    assert.deepEqual((await call(s, "public/relay_info", {})).result.budget, { join_ok: false, revoke_ok: false });
    nJoin = await txCount(s, JOIN);
    const nRevoke = await txCount(s, REVOKE);
    assert.equal((await call(s, "public/relay_session_grant", (await signGrant(s, s.actor())).params, "198.51.100.44")).error?.code, -32015);
    const rvW = await call(s, "public/relay_revoke", (await signRevoke(s, w, { key: w.session!.address })).params, "198.51.100.42");
    assert.equal(rvW.error?.code, -32015);
    assert.match(rvW.error!.message, /budget for revokes is used up for today.*off-chain revoke is applied/);
    assert.equal(rvW.error!.data.offchain_cancelled, 1);
    await s.loginMain(w);
    assert.equal((await s.orderStatus(w, bidW.nonce)).cancel_reason, "session_revoked");
    assert.equal(await txCount(s, JOIN), nJoin);
    assert.equal(await txCount(s, REVOKE), nRevoke);

    await s.kill9AndRestart({});
    const off = (await call(s, "public/relay_info", { account: u.address })).result;
    assert.equal(off.enabled, false);
    assert.equal(off.join_sender, null);
    assert.equal(off.account.joins_left_today, 0);
    assert.equal((await call(s, "public/relay_session_grant", (await signGrant(s, s.actor())).params)).error?.code, -32010);
    assert.equal((await call(s, "public/relay_revoke", (await signRevoke(s, u, { bumpEpoch: true })).params)).error?.code, -32010);
    assert.equal((await call(s, "public/relay_status", { request_id: `0x${"11".repeat(32)}` })).error?.code, -32010);
    const h = await (await fetch(`${s.matcherUrl}/health`)).json();
    assert.equal(h.relayer.enabled, false);
  });
});

describe("S21 relayer restart safety", () => {
  let s: Stack;
  const base = { ...RELAY_ENV, MATCHER_DROP_CHECK_MS: "1500" };
  before(async () => {
    s = await Stack.start("relay-crash", { env: base });
  });
  after(async () => s?.stop());

  test("S21b kill -9 after the transaction is stored, before it is sent: the same hash lands after restart", async () => {
    await s.kill9AndRestart({ ...base, MATCHER_FAULT: "relay_exit_after_persist" });
    const u = s.actor();
    const g = await signGrant(s, u);
    const n0 = await txCount(s, JOIN);
    await call(s, "public/relay_session_grant", g.params).catch(() => null);
    assert.equal(await s.matcherExited(), "SIGKILL");
    assert.equal(await txCount(s, JOIN), n0, "nothing was sent before the crash");
    const rows = await txRows(s, g.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "signed");
    await s.kill9AndRestart(base);
    const st = await settledRelay(s, g.id);
    assert.equal(st.status, "confirmed");
    assert.equal(st.tx_hash, rows[0].hash, "the stored bytes, not a new signature");
    assert.deepEqual(st.txs, [{ hash: rows[0].hash, status: "confirmed" }]);
    assert.equal(await txCount(s, JOIN), n0 + 1);
    assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
    assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
    assert.equal((await s.chainBalance(u)).balance, 25_000n * USDC);
  });

  test("S21c kill -9 after broadcast, before the receipt: no new signature, the same hash is followed and confirms", async () => {
    await s.kill9AndRestart({ ...base, MATCHER_FAULT: "relay_exit_after_broadcast" });
    await s.anvilRpc("evm_setAutomine", [false]);
    try {
      const u = s.actor();
      const g = await signGrant(s, u);
      const n0 = await txCount(s, JOIN);
      await call(s, "public/relay_session_grant", g.params).catch(() => null);
      assert.equal(await s.matcherExited(), "SIGKILL");
      const rows = await txRows(s, g.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, "broadcast");
      await s.kill9AndRestart(base);
      await sleep(2_500); // past the drop check: the nonce is not used, so it is only rebroadcast
      const mid = await status(s, g.id);
      assert.equal(mid.status, "broadcast");
      assert.deepEqual(mid.txs, [{ hash: rows[0].hash, status: "broadcast" }]);
      await s.anvilRpc("evm_mine");
      await s.anvilRpc("evm_setAutomine", [true]);
      const st = await settledRelay(s, g.id);
      assert.equal(st.status, "confirmed");
      assert.deepEqual(st.txs, [{ hash: rows[0].hash, status: "confirmed" }]);
      assert.equal(await txCount(s, JOIN), n0 + 1);
      assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
      assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
    } finally {
      await s.anvilRpc("evm_setAutomine", [true]);
    }
  });

  test("S21d dropped: another transaction used the sender's nonce; the action nonce is unused, so a new one is written, sent and lands once", async () => {
    await s.kill9AndRestart({ ...base, MATCHER_FAULT: "relay_exit_after_persist" });
    const u = s.actor();
    const g = await signGrant(s, u);
    const n0 = await txCount(s, JOIN);
    await call(s, "public/relay_session_grant", g.params).catch(() => null);
    assert.equal(await s.matcherExited(), "SIGKILL");
    const [first] = await txRows(s, g.id);
    assert.equal(first.nonce, n0);
    // The join key spends that nonce on something else while the matcher is down.
    const j = s.actor(7);
    await s.mined(await j.wallet.sendTransaction({ to: j.address, value: 0n, account: j.wallet.account!, chain: undefined } as any));
    assert.equal(await txCount(s, JOIN), n0 + 1);
    await s.kill9AndRestart(base);
    const st = await settledRelay(s, g.id, 30_000);
    assert.equal(st.status, "confirmed");
    assert.equal(st.txs.length, 2);
    assert.deepEqual(st.txs[0], { hash: first.hash, status: "dropped" });
    assert.equal(st.txs[1].status, "confirmed");
    assert.notEqual(st.txs[1].hash, first.hash);
    assert.equal(st.tx_hash, st.txs[1].hash);
    assert.equal(await txCount(s, JOIN), n0 + 2);
    assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
    assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
    assert.equal((await s.chainBalance(u)).balance, 25_000n * USDC);
    const kinds = s.logs.join("").split("\n").filter((l) => l.startsWith("[event] ")).map((l) => JSON.parse(l.slice(8))).filter((e) => e.request_id === g.id).map((e) => e.kind);
    assert.ok(kinds.includes("relay_dropped"), kinds.join(","));
  });

  test("S21g the node refuses the stored transaction for its fee: a same-nonce replacement is written, sent and lands; both hashes are followed", async () => {
    await s.kill9AndRestart(base);
    await s.anvilRpc("evm_setAutomine", [false]);
    try {
      const u = s.actor();
      const g = await signGrant(s, u);
      const n0 = await txCount(s, JOIN);
      const r = (await call(s, "public/relay_session_grant", g.params)).result;
      assert.ok(r);
      await until(async () => Number(((await s.anvilRpc("txpool_status")) as any).pending), (n) => n >= 1);
      const pool = (await s.anvilRpc("txpool_content")) as any;
      const from = Object.keys(pool.pending).find((a) => a.toLowerCase() === JOIN.toLowerCase())!;
      const original = (Object.values(pool.pending[from]) as any[])[0].hash as Hex;
      // The transaction leaves the pool and the base fee jumps above its fee cap.
      await s.anvilRpc("anvil_dropTransaction", [original]);
      const block = await s.pub.getBlock({ blockTag: "latest" });
      await s.anvilRpc("anvil_setNextBlockBaseFeePerGas", [`0x${((block.baseFeePerGas ?? 1_000_000_000n) * 20n).toString(16)}`]);
      await s.anvilRpc("evm_mine");
      const replaced = await until(async () => Number(((await s.anvilRpc("txpool_status")) as any).pending), (n) => n >= 1, 40_000);
      assert.ok(replaced >= 1, "a replacement entered the pool");
      await s.anvilRpc("evm_mine");
      await s.anvilRpc("evm_setAutomine", [true]);
      const st = await settledRelay(s, g.id, 30_000);
      assert.equal(st.status, "confirmed");
      assert.equal(st.txs.length, 2);
      assert.equal(st.txs[0].hash, original);
      assert.equal(st.txs[0].status, "replaced");
      assert.deepEqual(st.txs[1], { hash: st.tx_hash, status: "confirmed" });
      assert.equal(await txCount(s, JOIN), n0 + 1, "one nonce, used by the replacement");
      assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
      assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
    } finally {
      await s.anvilRpc("evm_setAutomine", [true]);
    }
  });

  test("S21f the action nonce was used by someone else carrying the same signature: superseded, reported with that transaction", async () => {
    await s.kill9AndRestart({ ...base, MATCHER_FAULT: "relay_exit_after_persist" });
    const u = s.actor();
    const g = await signGrant(s, u);
    await call(s, "public/relay_session_grant", g.params).catch(() => null);
    assert.equal(await s.matcherExited(), "SIGKILL");
    const [first] = await txRows(s, g.id);
    // A third party relays the same signed grant (anyone may), using the join sender's nonce too.
    const j = s.actor(7);
    const other = await s.write(j, s.clearing, clearingAbi, "authorizeSessionBySig", [
      { ...g.params.grant, sessionExpiry: BigInt(g.params.grant.sessionExpiry), deadline: BigInt(g.params.grant.deadline), nonce: BigInt(g.params.grant.nonce) },
      g.signature,
    ]);
    await s.mined(other);
    await s.kill9AndRestart(base);
    const st = await settledRelay(s, g.id, 30_000);
    assert.equal(st.status, "superseded");
    assert.equal(st.tx_hash, other);
    assert.deepEqual(st.txs, [{ hash: first.hash, status: "dropped" }]);
    assert.equal((await events(s, u.address, "SessionAuthorized")).length, 1);
    assert.equal((await events(s, u.address, "FaucetCredited")).length, 1);
  });
});

describe("S23 relayer: revoke sponsorship from chain state, one pending revoke, limits before the chain", () => {
  let s: Stack;
  let ser: Awaited<ReturnType<Stack["list"]>>;
  // The matcher reaches anvil through a proxy that can stop answering.
  const base = { ...RELAY_ENV, RELAY_JOINS_PER_IP_DAY: "2", RELAY_REVOKES_PER_IP_DAY: "2", MATCHER_RELAY_MAX_WAITERS: "2" };
  before(async () => {
    s = await Stack.start("relay-limits", { proxy: true, env: base });
    ser = await s.list(later(3 * 3600), 60_000, true);
  });
  after(async () => s?.stop());

  /** A call made while every chain read of the matcher fails. */
  async function whileRpcDown<T>(fn: () => Promise<T>): Promise<T> {
    s.proxyMode = "down";
    try {
      return await fn();
    } finally {
      s.proxyMode = "pass";
    }
  }

  test("S23d with the chain RPC down a revoke still cancels the key's orders off chain; the retry is sponsored from chain state", async () => {
    const ip = "198.51.100.51";
    const u = await joined(s, ip);
    const k = u.session!;
    await s.feed([{ name: ser.name, mark: 100 }]);
    const bid = await s.order(u, ser, { isBuy: true, lots: 1, price: 90 });
    assert.equal(bid.status, "open");
    const nRevoke = await txCount(s, REVOKE);
    const first = await signRevoke(s, u, { key: k.address });
    const r = await whileRpcDown(() => call(s, "public/relay_revoke", first.params, ip));
    assert.equal(r.error?.code, -32603);
    assert.match(r.error!.message, /off-chain revoke is applied, nothing was sent, try again/);
    assert.equal(r.error!.data.offchain_cancelled, 1);
    await s.loginMain(u);
    assert.equal((await s.orderStatus(u, bid.nonce)).cancel_reason, "session_revoked");
    assert.equal((await sessionOnChain(s, u.address, k.address)).revoked, false, "only off chain");

    // A new signature: the matcher already stopped the key, but the chain still accepts
    // it and the key has no orders left. Decided from the chain, it is sponsored.
    const again = await signRevoke(s, u, { key: k.address });
    const ok = await call(s, "public/relay_revoke", again.params, ip);
    assert.ok(ok.result, JSON.stringify(ok.error));
    assert.equal(ok.result.offchain_cancelled, 0);
    assert.equal((await settledRelay(s, again.id)).status, "confirmed");
    assert.equal((await sessionOnChain(s, u.address, k.address)).revoked, true);
    assert.equal(await txCount(s, REVOKE), nRevoke + 1);
  });

  test("S23e one pending revoke per account: a second is refused but applies off chain, and can be sent again once the first lands; the per-IP revoke limit", async () => {
    const ip = "198.51.100.61";
    const u = await joined(s, ip);
    const k1 = u.session!;
    const g2 = await signGrant(s, u, { faucet: false });
    assert.ok((await call(s, "public/relay_session_grant", g2.params, ip)).result);
    assert.equal((await settledRelay(s, g2.id)).status, "confirmed");
    const k2 = g2.key;

    await call(s, "dev/hold_relayer", { revoke: true });
    const r1 = await signRevoke(s, u, { key: k1.address });
    assert.equal((await call(s, "public/relay_revoke", r1.params, ip)).result?.status, "queued");
    // /health: the queued revoke and its age; nothing in flight on a held sender.
    const h = (await (await fetch(`${s.matcherUrl}/health`)).json()).relayer;
    assert.equal(h.queue.revoke, 1);
    assert.equal(h.in_flight_age_s.revoke, null);
    assert.ok(h.oldest_queued_age_s.revoke >= 0 && h.oldest_queued_age_s.revoke < 60, JSON.stringify(h));
    assert.equal(h.oldest_queued_age_s.join, null);

    const r2 = await signRevoke(s, u, { key: k2.address });
    const second = await call(s, "public/relay_revoke", r2.params, ip);
    assert.equal(second.error?.code, -32018, "busy (retry), not a daily limit");
    assert.match(second.error!.message, /busy, retry: a sponsored revoke for this account is still pending.*off-chain revoke is applied/);
    assert.equal(second.error!.data.offchain_applied, true);
    assert.equal((await call(s, "public/relay_status", { request_id: r2.id })).error?.code, -32602, "not recorded");
    // Applied off chain all the same: an order signed by k2 is refused.
    await s.loginMain(u);
    u.session = k2;
    assert.equal((await s.order(u, ser, { isBuy: true, lots: 1, price: 90 })).reason, "session_invalid");

    await call(s, "dev/hold_relayer", { revoke: false });
    assert.equal((await settledRelay(s, r1.id)).status, "confirmed");
    // The same signature, now that nothing is pending: sponsored although k2 is already revoked off chain.
    const retry = await call(s, "public/relay_revoke", r2.params, ip);
    assert.ok(retry.result, JSON.stringify(retry.error));
    assert.equal(retry.result.duplicate, false);
    assert.equal((await settledRelay(s, r2.id)).status, "confirmed");
    assert.equal((await sessionOnChain(s, u.address, k2.address)).revoked, true);

    // Two sponsored revokes came from this IP today (the limit here): a third is refused for the IP, not sent.
    const w = await joined(s, "198.51.100.62");
    const rw = await signRevoke(s, w, { key: w.session!.address });
    const n = await txCount(s, REVOKE);
    const byIp = await call(s, "public/relay_revoke", rw.params, ip);
    assert.equal(byIp.error?.code, -32014);
    assert.match(byIp.error!.message, /this IP address has used its 2 sponsored revokes for today/);
    assert.equal((await call(s, "public/relay_info", { account: w.address }, ip)).result.account.revokes_left_today, 0);
    assert.equal(await txCount(s, REVOKE), n);
    // From another address the same signature goes through.
    assert.ok((await call(s, "public/relay_revoke", rw.params, "198.51.100.62")).result);
    assert.equal((await settledRelay(s, rw.id)).status, "confirmed");
  });

  test("S23f limits come before the chain: with the RPC down a join over its IP limit is refused for the limit; past the waiter cap a call is answered busy at once", async () => {
    const ip = "198.51.100.70";
    for (let i = 0; i < 2; i++) {
      const g = await signGrant(s, s.actor(), { faucet: false });
      assert.ok((await call(s, "public/relay_session_grant", g.params, ip)).result);
      assert.equal((await settledRelay(s, g.id)).status, "confirmed");
    }
    const over = await signGrant(s, s.actor(), { faucet: false });
    const fresh = await Promise.all([0, 1, 2, 3].map(() => signGrant(s, s.actor(), { faucet: false })));
    const [limited, many] = await whileRpcDown(async () => [
      await call(s, "public/relay_session_grant", over.params, ip),
      // Four fresh joins at once while every chain read fails slowly (retries): one
      // holds the grant lock and one waits (the cap is 2 here); the others are told to retry.
      await Promise.all(fresh.map((g, i) => call(s, "public/relay_session_grant", g.params, `198.51.100.${80 + i}`))),
    ] as const);
    assert.equal(limited.error?.code, -32014);
    assert.match(limited.error!.message, /this IP address has used its 2 sponsored joins/);
    const busy = many.filter((m) => m.error?.code === -32018 && /busy, retry/.test(m.error.message));
    const unavailable = many.filter((m) => m.error?.code === -32603);
    assert.equal(busy.length, 2, JSON.stringify(many));
    assert.equal(unavailable.length, 2, JSON.stringify(many));
    for (const g of [over, ...fresh]) assert.equal((await call(s, "public/relay_status", { request_id: g.id })).error?.code, -32602, "nothing recorded");
  });
});
