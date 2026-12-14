// "Link X once" end to end, on a local dev server and the fake X (server.mjs
// next to this): the X sign-in made when linking is kept (lib/early/xtokens.ts)
// and serves the steps after it without a trip to X; switching the linked
// account keeps the new account's sign-in; a link refused (account locked or
// taken) keeps nothing; and a changed SESSION_SECRET makes each wallet sign in
// to X once more. Local only: it refuses any app address but localhost, and
// every X key below is a placeholder.
//
//   node web/scripts/fake-x/server.mjs 4011
//   cd web && DATABASE_URL= POSTGRES_URL= X_REDIRECT_URI= SESSION_SECRET=<32+ characters, A> \
//     X_CLIENT_ID=fake-client X_CLIENT_SECRET=fake-secret \
//     X_API_URL=http://localhost:4011 X_AUTHORIZE_URL=http://localhost:4011/i/oauth2/authorize \
//     X_API_KEY=fake X_API_SECRET=fake X_ACCESS_TOKEN=fake X_ACCESS_TOKEN_SECRET=fake \
//     EARLY_FRIDAY_SETTLEMENT_POST=https://x.com/Writ_Fi/status/2127000000000000001 \
//     node node_modules/next/dist/bin/next dev --port 3222
//   PHASE_FILE=/tmp/xlink-phase.json node web/scripts/fake-x/xlink-e2e.mjs
//   (restart the dev server with SESSION_SECRET=<another 32+ characters, B>)
//   PHASE=2 PHASE_FILE=/tmp/xlink-phase.json node web/scripts/fake-x/xlink-e2e.mjs
//
// APP_URL, FAKE_X_URL, FAKE_X_STATE and FRIDAY_POST change the defaults. Exits
// 1 if any case fails.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const APP = process.env.APP_URL || "http://localhost:3222";
const FAKE = process.env.FAKE_X_URL || "http://localhost:4011";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP)) throw new Error(`APP_URL must be a local dev server, not ${APP}`);
const FRIDAY = process.env.FRIDAY_POST || "2127000000000000001";
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const PHASE_FILE = process.env.PHASE_FILE || path.join(os.tmpdir(), "writ-xlink-phase.json");
const setX = (s) => writeFileSync(STATE, JSON.stringify(s));

// The like step's and the first announcement's posts, as the site has them.
const site = readFileSync(fileURLToPath(new URL("../../lib/site.ts", import.meta.url)), "utf8");
const idOf = (name) => site.match(new RegExp(`export const ${name} = "(\\d+)"`))[1];
const LIKE_POST = idOf("X_POST_ID");
const BETA_POST = idOf("BETA_POST_ID");

function browser() {
  const jar = new Map();
  const keep = (res) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (/max-age=0/i.test(c) || pair.slice(i + 1) === "") jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const go = async (url, init = {}) => {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        // What a browser sends for a click on the site's own page.
        ...(url.startsWith(APP) ? { "sec-fetch-site": "same-origin" } : {}),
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

/** Whether the last viaX went to X's sign-in page. */
let wentToX = false;
/** Link X (no query) or a check; the page's ?x= outcome, through the fake X when the site sends the browser there. */
async function viaX(b, query = "") {
  const start = await b.go(`${APP}/api/early/x/connect${query ? `?${query}` : ""}`);
  const to = start.headers.get("location") ?? "";
  wentToX = to.startsWith(FAKE);
  if (!wentToX) return new URL(to, APP).searchParams.get("x");
  const back = (await fetch(to, { redirect: "manual" })).headers.get("location");
  const done = await b.go(back);
  return new URL(done.headers.get("location"), APP).searchParams.get("x");
}
const link = (b) => viaX(b);
const claim = (b, user, id) => viaX(b, `check=reply&reply=${encodeURIComponent(`https://x.com/${user.username}/status/${id}`)}`);
const stats = async () => (await fetch(`${FAKE}/__stats`)).json();
const me = async (b) => (await (await b.go(`${APP}/api/early/me`)).json()).account;

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(got)}${ok ? "" : `  (want ${JSON.stringify(want)})`}`);
};
const done = () => {
  setX({});
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
};

const RUN = String(Date.now()).slice(-9);
const fakeX = (n, name) => ({ id: `19${RUN}${n}`.padEnd(19, "0"), username: `${name}_${RUN}` });
const replyId = (n) => `22${RUN}${n}`.padEnd(19, "0");
/** A direct reply to the Friday post by `user`, as the fake X serves it. */
const replyBy = (user, n) => ({ [replyId(n)]: { author_id: user.id, replied_to: [FRIDAY] } });

if (process.env.PHASE === "2") {
  // The dev server now runs with another SESSION_SECRET.
  const p = JSON.parse(readFileSync(PHASE_FILE, "utf8"));
  rmSync(PHASE_FILE);
  const b = browser();
  await signIn(b, privateKeyToAccount(p.key)); // the old wallet session no longer opens either
  setX({ user: p.user, liked: [], posts: replyBy(p.user, 9) });
  check("after the secret changed: the kept sign-in no longer opens, so the check goes to X once", await claim(b, p.user, replyId(9)), "replynolike");
  check("  (sent to X)", wentToX, true);
  check("  and the sign-in made then is kept again", (await claim(b, p.user, replyId(9)), wentToX), false);
  done();
}

// ------------------------------------------------- link once, then two steps
const u1 = fakeX(1, "x_one");
const key1 = generatePrivateKey();
const w1 = browser();
await signIn(w1, privateKeyToAccount(key1));
setX({ user: u1 });
check("link X", await link(w1), "connected");
check("  goes to X once", wentToX, true);
const s1 = await stats();

setX({ user: u1, liked: [LIKE_POST] });
check("the like step", await viaX(w1, "check=like"), "liked");
check("  without a trip to X", wentToX, false);

setX({ user: u1, liked: [BETA_POST], reposts: [BETA_POST], replies: [{ to: BETA_POST, conversation: BETA_POST }] });
check("then the first announcement", await viaX(w1, "check=announce&step=beta_announcement"), "announcedone");
check("  without a trip to X", wentToX, false);
const s2 = await stats();
check("two steps, no sign-in page and no new sign-in", [s2.authorize - s1.authorize, s2.code - s1.code], [0, 0]);
check("  and no account read: the kept sign-in is the linked account's", s2.me - s1.me, 0);
check("both credited", (await me(w1)).done.filter((d) => d === "like_x" || d === "beta_announcement").length, 2);

// ------------------------------- a switch refused once a step is credited
const u6 = fakeX(6, "x_six");
setX({ user: u6 });
const r1 = (await stats()).revoke;
check("switching to another X account after a credited step is refused", await link(w1), "locked");
check("  and that sign-in is handed back to X, not kept", (await stats()).revoke - r1, 1);
setX({ user: u1, liked: [], posts: replyBy(u1, 1) });
check("the kept sign-in is still the linked account's", await claim(w1, u1, replyId(1)), "replynolike");
check("  (no trip to X)", wentToX, false);

// --------------------------------------- a switch before any step is credited
const u7 = fakeX(7, "x_seven");
const u8 = fakeX(8, "x_eight");
const w2 = browser();
await signIn(w2, privateKeyToAccount(generatePrivateKey()));
setX({ user: u7 });
check("wallet two links an account", await link(w2), "connected");
setX({ user: u8 });
check("  and switches to another before any step", await link(w2), "connected");
check("  the page shows the new account", (await me(w2)).x, u8.username);
// The fake X lets a sign-in read only its own account's likes (403 otherwise), so
// a check left on the first account's sign-in would fail here.
setX({ user: u8, liked: [], posts: replyBy(u8, 2) });
check("checks read with the new account's sign-in", await claim(w2, u8, replyId(2)), "replynolike");
check("  (no trip to X)", wentToX, false);

// ---------------------------------------------- an account another wallet has
const w3 = browser();
await signIn(w3, privateKeyToAccount(generatePrivateKey()));
setX({ user: u8 });
const r2 = (await stats()).revoke;
check("a third wallet cannot link wallet two's account", await link(w3), "taken");
check("  and that sign-in is handed back to X", (await stats()).revoke - r2, 1);
check("  the third wallet has no X to check with", await claim(w3, u8, replyId(2)), "likenox");
setX({ user: u8, liked: [], posts: replyBy(u8, 2) });
check("wallet two's kept sign-in is untouched", (await claim(w2, u8, replyId(2)), wentToX), false);

// For PHASE=2, after the dev server restarts with another SESSION_SECRET.
writeFileSync(PHASE_FILE, JSON.stringify({ key: key1, user: u1 }));
done();
