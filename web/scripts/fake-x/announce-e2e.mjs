// The announcement steps end to end ("The First 50 Are In", "The Final 200 Are
// In"), on a local dev server and the fake X (server.mjs next to this): fresh
// test wallets sign in, link a fake X account and verify under each case. Local
// only: it refuses any app address but localhost, and every X key below is a
// placeholder. With DATABASE_URL empty the dev server keeps its data in the
// local PGlite database (web/.data).
//
//   node web/scripts/fake-x/server.mjs 4011
//   cd web && DATABASE_URL= POSTGRES_URL= SESSION_SECRET= X_REDIRECT_URI= \
//     X_CLIENT_ID=fake-client X_CLIENT_SECRET=fake-secret \
//     X_API_URL=http://localhost:4011 X_AUTHORIZE_URL=http://localhost:4011/i/oauth2/authorize \
//     X_API_KEY=fake X_API_SECRET=fake X_ACCESS_TOKEN=fake X_ACCESS_TOKEN_SECRET=fake \
//     EARLY_FINAL_WAVE_POST=2126000000000000001 \
//     pnpm exec next dev --port 3222
//   node web/scripts/fake-x/announce-e2e.mjs
//   STEP=final_wave node web/scripts/fake-x/announce-e2e.mjs
//
// STEP is the step under test: beta_announcement (the default) or final_wave,
// whose post the dev server reads from EARLY_FINAL_WAVE_POST (FINAL_POST here,
// 2126000000000000001 unless set). With CLOSED=1 it checks instead that the
// final wave's step stays closed, for a dev server started with
// EARLY_FINAL_WAVE_POST unset, set to a link naming another account, or set to
// a post another step asks for.
// APP_URL and FAKE_X_URL change the two addresses; FAKE_X_STATE the state file
// both read. Exits 1 if any case fails.
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const APP = process.env.APP_URL || "http://localhost:3222";
const FAKE = process.env.FAKE_X_URL || "http://localhost:4011";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP)) throw new Error(`APP_URL must be a local dev server, not ${APP}`);
const STEP = process.env.STEP || "beta_announcement";
const BETA_POST = "2125651614031556888";
const FINAL_POST = process.env.FINAL_POST || "2126000000000000001";
const POST = { beta_announcement: BETA_POST, final_wave: FINAL_POST }[STEP];
if (!POST) throw new Error(`STEP must be beta_announcement or final_wave, not ${STEP}`);
/** The page's ?x= when the step is done; the other outcomes are shared by both steps. */
const DONE = STEP === "final_wave" ? "finalwavedone" : "announcedone";
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const setX = (s) => writeFileSync(STATE, JSON.stringify(s));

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
        // What a browser sends for a click on the site's own page; a case can say otherwise.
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

/**
 * Sign in with X through the fake: link (no check) or ?check=announce, for the
 * step under test (or `step`; null sends none, as a page from before steps did).
 * Returns the page's ?x= outcome.
 */
async function viaX(b, check, step = STEP) {
  const query = check ? `?check=${check}${check === "announce" && step ? `&step=${step}` : ""}` : "";
  const start = await b.go(`${APP}/api/early/x/connect${query}`);
  const authorize = start.headers.get("location") ?? "";
  // Checked with the wallet's kept X sign-in: the outcome comes straight back.
  if (!authorize.startsWith(FAKE)) return new URL(authorize, APP).searchParams.get("x");
  const back = (await fetch(authorize, { redirect: "manual" })).headers.get("location");
  const done = await b.go(back);
  return new URL(done.headers.get("location"), APP).searchParams.get("x");
}

/** A start that should not go to X: the page's ?x= it is sent back with instead. */
async function refused(b, query) {
  const start = await b.go(`${APP}/api/early/x/connect?${query}`);
  const to = start.headers.get("location") ?? "";
  return to.startsWith(FAKE) ? "sent-to-x" : new URL(to, APP).searchParams.get("x");
}

const meAll = async (b) => (await b.go(`${APP}/api/early/me`)).json();
const me = async (b) => (await meAll(b)).account;

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(got)}${ok ? "" : `  (want ${JSON.stringify(want)})`}`);
};

// Fresh fake X accounts each run: the local database keeps earlier links, and an X account links to one wallet only.
const RUN = String(Date.now()).slice(-9);
const fakeX = (n, name) => ({ id: `19${RUN}${n}`.padEnd(19, "0"), username: `${name}_${RUN}` });
const u1 = fakeX(1, "w_one");
const u2 = fakeX(2, "w_two");
const other = { id: "1900000000000000199", username: "someone_else" };
// For the final wave, the other post is the first announcement: done there, it pays nothing here.
const OTHER_POST = STEP === "final_wave" ? BETA_POST : "2125000000000000001";

// ---------------------------------------------------------------- closed (CLOSED=1)
if (process.env.CLOSED === "1") {
  const w0 = privateKeyToAccount(generatePrivateKey());
  const b0 = browser();
  await signIn(b0, w0);
  setX({ user: fakeX(0, "w_closed") });
  check("link X", await viaX(b0), "connected");
  check("no final wave post for the page", (await meAll(b0)).finalWavePost, null);
  check("its verify is not sent to X", await refused(b0, "check=announce&step=final_wave"), "off");
  check("the first announcement still goes to X", await refused(b0, "check=announce&step=beta_announcement"), "sent-to-x");
  setX({});
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

// ---------------------------------------------------------------- wallet 1
const w1 = privateKeyToAccount(generatePrivateKey());
const b1 = browser();
await signIn(b1, w1);
setX({ user: u1 });
check("link X", await viaX(b1), "connected");
check("starts with", (await me(b1)).points, 100);
check("an announcement step that does not exist", await refused(b1, "check=announce&step=nope"), "failed");
if (STEP === "final_wave") {
  check("the page gets the final wave post", (await meAll(b1)).finalWavePost, `https://x.com/Writ_Fi/status/${POST}`);
}

// The kept sign-in refused (401), so the check goes to X, where another account signs in.
setX({ user: u1, oauthUser: other, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }], fail: { liked: 401 } });
check("wrong X account at the check", await viaX(b1, "announce"), "likeother");

setX({ user: u1, liked: [OTHER_POST], reposts: [OTHER_POST], replies: [{ to: OTHER_POST, conversation: OTHER_POST }] });
check(
  STEP === "final_wave" ? "everything on the first announcement instead" : "everything on another post",
  await viaX(b1, "announce"),
  "announcenolike",
);

setX({ user: u1, liked: ["1", "2", "3", "4", "5", POST] });
check("like older than the 5 latest", await viaX(b1, "announce"), "announcenolike");

setX({ user: u1, liked: [POST], reposts: [OTHER_POST], replies: [{ to: OTHER_POST, conversation: OTHER_POST }] });
check("like right, repost and reply on another post", await viaX(b1, "announce"), "announcenoboth");

setX({ user: u1, liked: [POST], reposts: [POST], replies: [{ to: "2125651614031556999", conversation: POST }] });
check("reply to a comment under the post", await viaX(b1, "announce"), "announcenoreply");

setX({ user: u1, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }], fail: { liked: 429 } });
check("X answers 429 on the likes", await viaX(b1, "announce"), "likefailed");

setX({ user: u1, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }], fail: { search: 402 } });
check("X answers 402 on search", await viaX(b1, "announce"), "announcefailed");

setX({ user: u1, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }], fail: { search: 429 } });
check("X answers 429 on search", await viaX(b1, "announce"), "announcefailed");
check("nothing credited so far", (await me(b1)).points, 100);

setX({ user: u1, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }] });
check("like, repost and a direct reply", await viaX(b1, "announce"), DONE);
check("+50 once", (await me(b1)).points, 150);
check("verify again", await viaX(b1, "announce"), DONE);
check("still +50 once", (await me(b1)).points, 150);
check(
  "credited to this step only",
  (await me(b1)).done.filter((q) => q === "beta_announcement" || q === "final_wave"),
  [STEP],
);
if (STEP === "beta_announcement") {
  check("a start without a step is the first announcement", await viaX(b1, "announce", null), "announcedone");
}

// ---------------------------------------------------------------- wallet 2: two browsers at once
const w2 = privateKeyToAccount(generatePrivateKey());
const [a, b] = [browser(), browser()];
await signIn(a, w2);
await signIn(b, w2);
setX({ user: u2 });
check("wallet 2 links X", await viaX(a), "connected");
setX({ user: u2, liked: [POST], reposts: [POST], replies: [{ to: POST, conversation: POST }], delayMs: 1500 });
const both = await Promise.all([viaX(a, "announce"), viaX(b, "announce")]);
check("two verifies at once, two browsers", both, [DONE, DONE]);
check("wallet 2 credited once", (await me(a)).points, 150);
check("its board entry", (await me(b)).done.filter((q) => q === STEP).length, 1);

// ---------------------------------------------------------------- reply paging
const pages = async () => (await (await fetch(`${FAKE}/__stats`)).json()).replyPages;
const toComment = (n) => Array.from({ length: n }, () => ({ to: "2125651614031556999", conversation: POST }));
const direct = { to: POST, conversation: POST };

const w3 = privateKeyToAccount(generatePrivateKey());
const b3 = browser();
await signIn(b3, w3);
const u3 = fakeX(3, "w_paged");
setX({ user: u3 });
check("wallet 3 links X", await viaX(b3), "connected");

setX({ user: u3, liked: [POST], reposts: [POST], replies: [...toComment(25)] });
let before = await pages();
check("25 replies to comments, no direct reply: all read, a definite no", await viaX(b3, "announce"), "announcenoreply");
check("  pages read", (await pages()) - before, 3);

setX({ user: u3, liked: [POST], reposts: [POST], replies: [...toComment(35), direct] });
before = await pages();
check("direct reply past the page limit: unfinished, not no", await viaX(b3, "announce"), "announcereplyunknown");
check("  pages read, no more", (await pages()) - before, 3);
setX({ user: u3, liked: [POST], reposts: [], replies: [...toComment(35), direct] });
check("same, and no repost", await viaX(b3, "announce"), "announcenorepostreplyunknown");
check("nothing credited while unfinished", (await me(b3)).points, 100);

setX({ user: u3, liked: [POST], reposts: [POST], replies: [...toComment(12), direct] });
before = await pages();
check("direct reply on the second page", await viaX(b3, "announce"), DONE);
check("  pages read, stopped at the find", (await pages()) - before, 2);
check("wallet 3 credited", (await me(b3)).points, 150);

setX({});
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
