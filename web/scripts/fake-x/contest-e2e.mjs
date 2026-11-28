// The X contest ("Explain a BTC option to a friend") end to end, on a local dev
// server and the fake X (server.mjs next to this): the challenge post set from
// the admin API, fresh test wallets signing in, linking a fake X account and
// sending entries, which are kept exactly as sent. Local only: it refuses any
// app address but localhost, and every key and token below is a placeholder.
// With DATABASE_URL empty the dev server keeps its data in the local PGlite
// database (web/.data).
//
//   node web/scripts/fake-x/server.mjs 4011
//   cd web && DATABASE_URL= POSTGRES_URL= SESSION_SECRET= X_REDIRECT_URI= \
//     X_CLIENT_ID=fake-client X_CLIENT_SECRET=fake-secret \
//     X_API_URL=http://localhost:4011 X_AUTHORIZE_URL=http://localhost:4011/i/oauth2/authorize \
//     X_API_KEY=fake X_API_SECRET=fake X_ACCESS_TOKEN=fake X_ACCESS_TOKEN_SECRET=fake \
//     EARLY_ADMIN_TOKEN=local-admin-placeholder-0001 \
//     pnpm exec next dev --port 3222
//   node web/scripts/fake-x/contest-e2e.mjs
//
// It leaves the contest closed (closing time in the past) on the local
// database. APP_URL, FAKE_X_URL, FAKE_X_STATE and ADMIN_TOKEN change the
// defaults. Exits 1 if any case fails.
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const APP = process.env.APP_URL || "http://localhost:3222";
const FAKE = process.env.FAKE_X_URL || "http://localhost:4011";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP)) throw new Error(`APP_URL must be a local dev server, not ${APP}`);
const ADMIN = process.env.ADMIN_TOKEN || "local-admin-placeholder-0001";
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const setX = (s) => writeFileSync(STATE, JSON.stringify(s));
const RUN = String(Date.now()).slice(-9);
const CHALLENGE = `https://x.com/Writ_Fi/status/2127${RUN}000001`.slice(0, 50);
const challengeId = CHALLENGE.split("/").pop();

/** One browser: its own cookies. */
function browser() {
  const jar = new Map();
  const keep = (res) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(c) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
  };
  const go = async (url, init = {}) => {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        ...(init.headers ?? {}),
        ...(url.startsWith(APP) && jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
      },
    });
    if (url.startsWith(APP)) keep(res);
    return res;
  };
  return { go };
}

async function signIn(b, account) {
  const { nonce } = await (await b.go(`${APP}/api/early/nonce`)).json();
  const issuedAt = new Date();
  const message = createSiweMessage({
    domain: new URL(APP).host,
    address: account.address,
    statement: "Sign in to Writ Fi early access. This is free and sends no transaction.",
    uri: APP,
    version: "1",
    chainId: 91342,
    nonce,
    issuedAt,
    expirationTime: new Date(issuedAt.getTime() + 10 * 60_000),
  });
  const signature = await account.signMessage({ message });
  const res = await b.go(`${APP}/api/early/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP },
    body: JSON.stringify({ message, signature }),
  });
  if (!res.ok) throw new Error(`sign-in answered ${res.status}: ${await res.text()}`);
}

/** Links a fake X account by Sign in with X through the fake. Returns the page's ?x= outcome. */
async function linkX(b) {
  const start = await b.go(`${APP}/api/early/x/connect`);
  const authorize = start.headers.get("location");
  if (!authorize?.startsWith(FAKE)) return `no-x-redirect(${start.status} ${authorize})`;
  const back = (await fetch(authorize, { redirect: "manual" })).headers.get("location");
  const done = await b.go(back);
  return new URL(done.headers.get("location"), APP).searchParams.get("x");
}

const admin = async (method, body) => {
  const res = await fetch(`${APP}/api/early/admin/contest`, {
    method,
    headers: { authorization: `Bearer ${ADMIN}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};
const enter = async (b, url) => {
  const res = await b.go(`${APP}/api/early/contest`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP },
    body: JSON.stringify({ url }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, error: body.error ?? null, entry: body.account?.contest ?? null };
};
const me = async (b) => (await b.go(`${APP}/api/early/me`)).json();

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(got)}${ok ? "" : `  (want ${JSON.stringify(want)})`}`);
};

// ---------------------------------------------------------------- the admin sets it up
check("a wrong admin token is refused", (await fetch(`${APP}/api/early/admin/contest`, { headers: { authorization: "Bearer nope" } })).status, 401);
check("a challenge post that is not ours is refused", (await admin("POST", { post: "https://x.com/someone/status/1", closesAt: "" })).status, 400);
const set = await admin("POST", { post: CHALLENGE, closesAt: new Date(Date.now() + 3600_000).toISOString() });
check("the challenge post is set", [set.status, set.contest?.post, set.contest?.open], [200, `https://x.com/Writ_Fi/status/${challengeId}`, true]);

// ---------------------------------------------------------------- wallet 1 enters
const b1 = browser();
await signIn(b1, privateKeyToAccount(generatePrivateKey()));
const page = await me(b1);
check("the page gets the contest", [page.contest?.post, page.contest?.open], [`https://x.com/Writ_Fi/status/${challengeId}`, true]);
check("without X linked, no entry", (await enter(b1, `https://x.com/one_${RUN}/status/2127000000000000101`)).status, 409);
const u1 = { id: `19${RUN}1`.padEnd(19, "0"), username: `one_${RUN}` };
setX({ user: u1 });
check("wallet 1 links X", await linkX(b1), "connected");
check("an empty entry is refused", (await enter(b1, "   ")).status, 422);
check("an entry over 2000 characters is refused", (await enter(b1, `https://x.com/${"a".repeat(2000)}`)).status, 422);
// No scheme, spaces around it: kept exactly as sent.
const first = `  x.com/${u1.username}/status/2127000000000000101?s=20  `;
const sent = await enter(b1, first);
check("the entry is kept exactly as sent", [sent.status, sent.entry?.url], [200, first]);
const again = await enter(b1, `https://x.com/${u1.username}/status/2127000000000000202`);
check("a second entry is refused", [again.status, again.error], [409, "You have already sent your entry. It cannot be changed."]);
check("the first one is unchanged", (await me(b1)).account.contest.url, first);
check("the step is done on the pass", (await me(b1)).account.done.includes("explain_option"), true);

// ---------------------------------------------------------------- two at once, from one wallet
const b2 = browser();
await signIn(b2, privateKeyToAccount(generatePrivateKey()));
const u2 = { id: `19${RUN}2`.padEnd(19, "0"), username: `two_${RUN}` };
setX({ user: u2 });
check("wallet 2 links X", await linkX(b2), "connected");
const both = await Promise.all([
  enter(b2, `https://x.com/${u2.username}/status/2127000000000000301`),
  enter(b2, `https://x.com/${u2.username}/status/2127000000000000302`),
]);
check("two sends at once: one kept, one refused", both.map((r) => r.status).sort(), [200, 409]);

// ---------------------------------------------------------------- nothing is checked: another site, the challenge post
/** A fresh wallet with its own fake X account sends one entry. */
async function oneEntry(n, name, text) {
  const b = browser();
  await signIn(b, privateKeyToAccount(generatePrivateKey()));
  const u = { id: `19${RUN}${n}`.padEnd(19, "0"), username: `${name}_${RUN}` };
  setX({ user: u });
  const linked = await linkX(b);
  const r = await enter(b, text);
  return { u, linked, status: r.status, url: r.entry?.url ?? null };
}
const otherSite = "https://example.com/post/1";
const site = await oneEntry(3, "site", otherSite);
check("a link to another site is kept as sent", [site.linked, site.status, site.url], ["connected", 200, otherSite]);
const itself = await oneEntry(4, "self", `${CHALLENGE}?s=20`);
check("the challenge post itself is kept as sent", [itself.linked, itself.status, itself.url], ["connected", 200, `${CHALLENGE}?s=20`]);

// ---------------------------------------------------------------- the admin's list
const list = await admin("GET");
const sentAs = new Map([
  [u1.username, first],
  [site.u.username, otherSite],
  [itself.u.username, `${CHALLENGE}?s=20`],
]);
const mine = (list.contest?.entries ?? []).filter((e) => sentAs.has(e.x) || e.x === u2.username);
check(
  "the admin sees all four, with X account, wallet, the text as sent and time",
  mine.map((e) => [
    e.x,
    /^0x[0-9a-fA-F]{40}$/.test(e.address),
    sentAs.has(e.x) ? e.url === sentAs.get(e.x) : /^https:\/\/x\.com\/two_\d+\/status\/212700000000000030[12]$/.test(e.url),
    !Number.isNaN(Date.parse(e.submittedAt)),
  ]),
  [
    [u1.username, true, true, true],
    [u2.username, true, true, true],
    [site.u.username, true, true, true],
    [itself.u.username, true, true, true],
  ],
);

// ---------------------------------------------------------------- after the close
await admin("POST", { post: CHALLENGE, closesAt: new Date(Date.now() - 1000).toISOString() });
const b5 = browser();
await signIn(b5, privateKeyToAccount(generatePrivateKey()));
const u5 = { id: `19${RUN}5`.padEnd(19, "0"), username: `late_${RUN}` };
setX({ user: u5 });
check("wallet 5 links X", await linkX(b5), "connected");
// A save clears this server's copy of the contest; another process keeps its own for up to ten seconds.
await new Promise((r) => setTimeout(r, 10_500));
check("the page shows it closed", (await me(b5)).contest?.open, false);
const late = await enter(b5, `https://x.com/${u5.username}/status/2127000000000000501`);
check("after the close, no entry", [late.status, late.error], [409, "Entries for this contest are closed."]);
check("the entries sent before stay", (await admin("GET")).contest.entries.filter((e) => sentAs.has(e.x)).length, 3);

setX({});
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
