// "Friday settlement on X" end to end, on a local dev server and the fake X
// (server.mjs next to this): fresh test wallets sign in, link a fake X account
// and claim with a pasted reply link under each case. Local only: it refuses
// any app address but localhost, and every X key below is a placeholder. With
// DATABASE_URL empty the dev server keeps its data in the local PGlite
// database (web/.data).
//
//   node web/scripts/fake-x/server.mjs 4011
//   cd web && DATABASE_URL= POSTGRES_URL= SESSION_SECRET= X_REDIRECT_URI= \
//     X_CLIENT_ID=fake-client X_CLIENT_SECRET=fake-secret \
//     X_API_URL=http://localhost:4011 X_AUTHORIZE_URL=http://localhost:4011/i/oauth2/authorize \
//     X_API_KEY=fake X_API_SECRET=fake X_ACCESS_TOKEN=fake X_ACCESS_TOKEN_SECRET=fake \
//     EARLY_FRIDAY_SETTLEMENT_POST=https://x.com/Writ_Fi/status/2127000000000000001 \
//     node node_modules/next/dist/bin/next dev --port 3222
//   node web/scripts/fake-x/friday-e2e.mjs
//
// With CLOSED=1 it checks instead that the step stays closed, for a dev server
// started with EARLY_FRIDAY_SETTLEMENT_POST unset. With PENDING_FILE set, the
// open run ends by starting one more claim and leaving it at X's approval in
// that file, and the CLOSED=1 run finishes it: a claim begun before the setting
// was removed earns nothing either. APP_URL, FAKE_X_URL, FAKE_X_STATE and
// FRIDAY_POST change the addresses, the state file and the post. Exits 1 if
// any case fails.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const APP = process.env.APP_URL || "http://localhost:3222";
const FAKE = process.env.FAKE_X_URL || "http://localhost:4011";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP)) throw new Error(`APP_URL must be a local dev server, not ${APP}`);
const POST = process.env.FRIDAY_POST || "2127000000000000001";
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const setX = (s) => writeFileSync(STATE, JSON.stringify(s));
const POINTS = 50;

/** One browser: its own cookies (a copy of `from`'s, for a second tab of the same sign-in). */
function browser(from) {
  const jar = new Map(from ?? []);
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
  return { go, jar };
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

/** Whether the last viaX went to X's sign-in page (a check with the kept sign-in does not). */
let wentToX = false;
/**
 * Link X (no query) or a check, through the fake when the site sends the
 * browser there. Returns the page's ?x= outcome; wentToX says which way it went.
 */
async function viaX(b, query = "") {
  const start = await b.go(`${APP}/api/early/x/connect${query ? `?${query}` : ""}`);
  const to = start.headers.get("location") ?? "";
  wentToX = to.startsWith(FAKE);
  // Answered without X's sign-in page: refused, or checked with the kept sign-in.
  if (!wentToX) return new URL(to, APP).searchParams.get("x");
  const back = (await fetch(to, { redirect: "manual" })).headers.get("location");
  const done = await b.go(back);
  return new URL(done.headers.get("location"), APP).searchParams.get("x");
}
const stats = async () => (await fetch(`${FAKE}/__stats`)).json();
const claim = (b, link) => viaX(b, `check=reply&reply=${encodeURIComponent(link)}`);
const claimQuery = (link) => `check=reply&reply=${encodeURIComponent(link)}`;
/** The other way in, the quests API the other steps use: it must not credit this step. */
const viaQuestApi = async (b) =>
  (await b.go(`${APP}/api/early/quests/friday_settlement`, { method: "POST", headers: { "content-type": "application/json", origin: APP }, body: "{}" })).status;

const meAll = async (b) => (await b.go(`${APP}/api/early/me`)).json();
const me = async (b) => (await meAll(b)).account;

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(got)}${ok ? "" : `  (want ${JSON.stringify(want)})`}`);
};

// Fresh fake X accounts and post ids each run: the local database keeps earlier links and claims.
const RUN = String(Date.now()).slice(-9);
const fakeX = (n, name) => ({ id: `19${RUN}${n}`.padEnd(19, "0"), username: `${name}_${RUN}` });
const postId = (n) => `21${RUN}${n}`.padEnd(19, "0");
const u1 = fakeX(1, "w_one");
const u2 = fakeX(2, "w_two");
const link = (user, id) => `https://x.com/${user.username}/status/${id}?s=46`;

const PENDING = process.env.PENDING_FILE;

if (process.env.CLOSED === "1") {
  const b0 = browser();
  await signIn(b0, privateKeyToAccount(generatePrivateKey()));
  setX({ user: fakeX(0, "w_closed") });
  check("link X", await viaX(b0), "connected");
  check("no Friday post for the page", (await meAll(b0)).fridayPost, null);
  const before0 = await stats();
  check("a claim is refused", await claim(b0, link(u1, postId(9))), "off");
  check("and reads nothing on X", (await stats()).liked - before0.liked, 0);
  check("the quests API has no such step", await viaQuestApi(b0), 404);
  if (PENDING && existsSync(PENDING)) {
    // Begun while the step was open; X approves after the setting is gone.
    const p = JSON.parse(readFileSync(PENDING, "utf8"));
    rmSync(PENDING);
    const bp = browser(p.jar);
    setX(p.x); // a like and a direct reply that would be credited if the step were open
    const before = (await me(bp)).points;
    const back = (await fetch(p.to, { redirect: "manual" })).headers.get("location");
    const done = await bp.go(back);
    check("a claim begun before the setting was removed", new URL(done.headers.get("location"), APP).searchParams.get("x"), "off");
    check("it earns nothing", (await me(bp)).points - before, 0);
    check("and the step is not done", (await me(bp)).done.includes("friday_settlement"), false);
  } else if (PENDING) {
    check("the open run left a pending claim", false, true);
  }
  setX({});
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

const good1 = postId(1); // u1's reply to the post itself
const toComment = postId(2); // u1's reply to a comment under the post
const byOther = postId(3); // a reply to the post by someone else
const good2 = postId(4); // u2's reply to the post itself
const posts = {
  [good1]: { author_id: u1.id, replied_to: [POST] },
  [toComment]: { author_id: u1.id, replied_to: [postId(7)] },
  [byOther]: { author_id: "1900000000000000199", replied_to: [POST] },
  [good2]: { author_id: u2.id, replied_to: [POST] },
};

// ---------------------------------------------------------------- wallet one
const b1 = browser();
await signIn(b1, privateKeyToAccount(generatePrivateKey()));
check("the page gets the post", (await meAll(b1)).fridayPost, `https://x.com/Writ_Fi/status/${POST}`);
check("before linking X, a claim needs X first", await claim(b1, link(u1, good1)), "likenox");
check("and is told without going to X", wentToX, false);

setX({ user: u1 });
check("link X", await viaX(b1), "connected");
check("linking goes to X", wentToX, true);
const start = (await me(b1)).points;

const s0 = await stats();
check("a link that is not a post is refused", await claim(b1, "my reply is great"), "replybad");
check("an empty link is refused", await claim(b1, ""), "replybad");
check("neither reads X", (await stats()).liked - s0.liked, 0);

setX({ user: u1, liked: [], posts });
check("no like", await claim(b1, link(u1, good1)), "replynolike");
check("checked with the kept sign-in, not sent to X again", wentToX, false);
// Where a check may run at once on the kept sign-in: only from the site's own page.
const startsAt = async (headers) =>
  (await b1.go(`${APP}/api/early/x/connect?${claimQuery(link(u1, good1))}`, { headers })).headers.get("location") ?? "";
const toX = (to) => to.startsWith(FAKE);
check("a check started from another site goes through X's sign-in page", toX(await startsAt({ "sec-fetch-site": "cross-site" })), true);
check("  and from a sibling site", toX(await startsAt({ "sec-fetch-site": "same-site" })), true);
check("  and with no Sec-Fetch-Site and no Referer", toX(await startsAt({ "sec-fetch-site": "" })), true);
check("  and with no Sec-Fetch-Site and another site's Referer", toX(await startsAt({ "sec-fetch-site": "", referer: "https://evil.example/x" })), true);
check("an older browser on the site's own page (Referer) runs it here", toX(await startsAt({ "sec-fetch-site": "", referer: `${APP}/early` })), false);
check("a typed or bookmarked address runs it here", toX(await startsAt({ "sec-fetch-site": "none" })), false);

setX({ user: u1, liked: ["1", "2", "3", "4", "5", POST], posts });
check("a like older than the 5 latest is not seen", await claim(b1, link(u1, good1)), "replynolike");

setX({ user: u1, liked: [POST], posts });
check("a reply X does not have", await claim(b1, link(u1, postId(8))), "replygone");
check("a reply from another account", await claim(b1, link(u1, byOther)), "replyother");
check("a reply to a comment, not the post", await claim(b1, link(u1, toComment)), "replynotdirect");

// The kept sign-in refused (401, as for one revoked in X's settings): the check
// goes to X once; there /2/users/me answers 403, the refusal seen on the site.
setX({ user: u1, liked: [POST], posts, fail: { me: 403, liked: 401 } });
check("X refuses the check's sign-in (the 403 seen on the site)", await claim(b1, link(u1, good1)), "likefailed");
check("a kept sign-in X no longer takes sends the check to X", wentToX, true);
check("the quests API does not credit it either", await viaQuestApi(b1), 404);

setX({ user: u1, liked: [], posts });
check("with no kept sign-in left, the next check goes to X", await claim(b1, link(u1, good1)), "replynolike");
check("  (sent to X)", wentToX, true);
check("and keeps the new sign-in", (await claim(b1, link(u1, good1)), wentToX), false);

// A sign-in that runs out at once: the kept one is refused, so the check goes to X
// and keeps the new one (X still refusing the likes read, so it fails this time).
setX({ user: u1, liked: [], posts, tokenTtl: 1, fail: { liked: 401 } });
await claim(b1, link(u1, good1));
const r0 = await stats();
setX({ user: u1, liked: [], posts });
check("an expired sign-in is refreshed", await claim(b1, link(u1, good1)), "replynolike");
check("  without a trip to X", [wentToX, (await stats()).refresh - r0.refresh], [false, 1]);

setX({ user: u1, liked: [], posts, tokenTtl: 1, fail: { liked: 401 } });
await claim(b1, link(u1, good1)); // again a kept sign-in that has run out
setX({ user: u1, liked: [], posts, fail: { refresh: 400 } });
check("a refresh X refuses: the check goes to X once", await claim(b1, link(u1, good1)), "replynolike");
check("  (sent to X)", wentToX, true);
setX({ user: u1, liked: [], posts });
check("  and the next check stays here", (await claim(b1, link(u1, good1)), wentToX), false);

setX({ user: u1, liked: [POST], posts, fail: { post: 503 } });
check("X does not answer the reply read", await claim(b1, link(u1, good1)), "replyfailed");
check("nothing credited yet", (await me(b1)).points, start);

setX({ user: u1, liked: [POST], posts });
check("like and reply: credited", await claim(b1, link(u1, good1)), "fridaydone");
const after = await me(b1);
check(`+${POINTS} WP`, after.points - start, POINTS);
check("the step is done", after.done.includes("friday_settlement"), true);
check("claiming again changes nothing", await claim(b1, link(u1, good1)), "fridaydone");
check("still +50 WP once", (await me(b1)).points - start, POINTS);

// ---------------------------------------------------------------- wallet two
const b2 = browser();
await signIn(b2, privateKeyToAccount(generatePrivateKey()));
setX({ user: u2, liked: [POST], posts });
check("wallet two links X", await viaX(b2), "connected");
const start2 = (await me(b2)).points;
check("wallet one's reply link is refused", await claim(b2, link(u1, good1)), "replytaken");
check("the same reply in another link form is refused too", await claim(b2, `https://twitter.com/i/web/status/${good1}`), "replytaken");
check("its own reply: credited", await claim(b2, link(u2, good2)), "fridaydone");
check("wallet two +50 WP", (await me(b2)).points - start2, POINTS);

// ---------------------------------------------------------- at the same time
// Two claims from one sign-in (two tabs), held at X's like read so both are past
// the "credited" and "claimed elsewhere" checks before either is recorded.
async function race(name, user, links) {
  const b = browser();
  await signIn(b, privateKeyToAccount(generatePrivateKey()));
  const replies = Object.fromEntries(links.map((l) => [l.id, { author_id: user.id, replied_to: [POST] }]));
  setX({ user, liked: [POST], posts: replies });
  check(`${name}: link X`, await viaX(b), "connected");
  const before = (await me(b)).points;
  setX({ user, liked: [POST], posts: replies, delayMs: 1500 });
  const tabs = links.map(() => browser(b.jar));
  const outcomes = await Promise.all(tabs.map((t, i) => claim(t, link(user, links[i].id))));
  check(`${name}: both answer as done`, outcomes, ["fridaydone", "fridaydone"]);
  check(`${name}: +${POINTS} WP once`, (await me(b)).points - before, POINTS);
}
const u3 = fakeX(3, "w_three");
const u4 = fakeX(4, "w_four");
await race("the same reply twice at once", u3, [{ id: postId(5) }, { id: postId(5) }]);
await race("two replies at once", u4, [{ id: postId(6) }, { id: postId(61) }]);

if (PENDING) {
  // Left at X's approval for the CLOSED=1 run, after the dev server restarts without the setting.
  const u5 = fakeX(5, "w_five");
  const bp = browser();
  await signIn(bp, privateKeyToAccount(generatePrivateKey()));
  setX({ user: u5 });
  check("pending: link X", await viaX(bp), "connected");
  // Its kept sign-in refused, so the claim goes to X and waits there.
  setX({ user: u5, fail: { liked: 401 } });
  const start = await bp.go(`${APP}/api/early/x/connect?${claimQuery(link(u5, postId(62)))}`);
  const to = start.headers.get("location") ?? "";
  check("pending: sent to X", to.startsWith(FAKE), true);
  const x = { user: u5, liked: [POST], posts: { [postId(62)]: { author_id: u5.id, replied_to: [POST] } } };
  writeFileSync(PENDING, JSON.stringify({ jar: [...bp.jar], to, x }));
}

setX({});
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
