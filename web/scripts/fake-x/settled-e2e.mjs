// "December settlements on X" end to end, on a local dev server and the fake X
// (server.mjs next to this): fresh test wallets sign in, link a fake X account
// and check their like. Local only: it refuses any app address but localhost,
// and every X key is a placeholder. Start the dev server as in friday-e2e.mjs,
// with EARLY_DECEMBER_SETTLEMENTS_POST=https://x.com/Writ_Fi/status/2127000000000000002
// (and the Friday post set to ...0001), then run this. With CLOSED=1 it checks
// instead that the step stays closed, for a dev server started with
// EARLY_DECEMBER_SETTLEMENTS_POST unset. Exits 1 if any case fails.
import os from "node:os";
import path from "node:path";
import { writeFileSync } from "node:fs";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const APP = process.env.APP_URL || "http://localhost:3222";
const FAKE = process.env.FAKE_X_URL || "http://localhost:4011";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP)) throw new Error(`APP_URL must be a local dev server, not ${APP}`);
const POST = process.env.SETTLED_POST || "2127000000000000002";
const FRIDAY = process.env.FRIDAY_POST || "2127000000000000001";
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const setX = (s) => writeFileSync(STATE, JSON.stringify(s));
const POINTS = 50;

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

/** Sign in with X through the fake: link (no query) or a check. Returns the page's ?x= outcome. */
async function viaX(b, query = "") {
  const start = await b.go(`${APP}/api/early/x/connect${query ? `?${query}` : ""}`);
  const to = start.headers.get("location") ?? "";
  if (!to.startsWith(FAKE)) return `not-sent:${new URL(to, APP).searchParams.get("x")}`;
  const back = (await fetch(to, { redirect: "manual" })).headers.get("location");
  const done = await b.go(back);
  return new URL(done.headers.get("location"), APP).searchParams.get("x");
}
const checkLike = (b) => viaX(b, "check=settled");
/** The other way in, the quests API the other steps use: it must not credit this step. */
const viaQuestApi = async (b) =>
  (await b.go(`${APP}/api/early/quests/december_settlements`, { method: "POST", headers: { "content-type": "application/json", origin: APP }, body: "{}" })).status;
const meAll = async (b) => (await b.go(`${APP}/api/early/me`)).json();
const me = async (b) => (await meAll(b)).account;

const results = [];
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(got)}${ok ? "" : `  (want ${JSON.stringify(want)})`}`);
};

const RUN = String(Date.now()).slice(-9);
const fakeX = (n, name) => ({ id: `19${RUN}${n}`.padEnd(19, "0"), username: `${name}_${RUN}` });

if (process.env.CLOSED === "1") {
  const b0 = browser();
  await signIn(b0, privateKeyToAccount(generatePrivateKey()));
  setX({ user: fakeX(0, "s_closed") });
  check("link X", await viaX(b0), "connected");
  check("no settlements post for the page", (await meAll(b0)).settledPost, null);
  check("a check is not sent to X", await checkLike(b0), "not-sent:off");
  check("the quests API has no such step", await viaQuestApi(b0), 404);
  setX({});
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

const u1 = fakeX(1, "s_one");
const u2 = fakeX(2, "s_two");

const b1 = browser();
await signIn(b1, privateKeyToAccount(generatePrivateKey()));
const all = await meAll(b1);
check("the page gets the post", all.settledPost, `https://x.com/Writ_Fi/status/${POST}`);
check("the Friday post is still its own", all.fridayPost, `https://x.com/Writ_Fi/status/${FRIDAY}`);
check("before linking X, a check needs X first", await checkLike(b1), "likenox");

setX({ user: u1 });
check("link X", await viaX(b1), "connected");
const start = (await me(b1)).points;

setX({ user: u1, liked: [] });
check("no like", await checkLike(b1), "settlednolike");
setX({ user: u1, liked: ["1", "2", "3", "4", "5", POST] });
check("a like older than the 5 latest is not seen", await checkLike(b1), "settlednolike");
setX({ user: u1, liked: [FRIDAY] });
check("a like on the Friday post does not count", await checkLike(b1), "settlednolike");
setX({ user: u1, liked: [POST], fail: { me: 403 } });
check("X refuses the check's sign-in", await checkLike(b1), "likefailed");
setX({ user: u2, liked: [POST] });
check("signed in to X with another account", await checkLike(b1), "likeother");
check("the quests API does not credit it", await viaQuestApi(b1), 404);
check("nothing credited yet", (await me(b1)).points, start);

setX({ user: u1, liked: [POST] });
check("like: credited", await checkLike(b1), "settleddone");
const after = await me(b1);
check(`+${POINTS} WP`, after.points - start, POINTS);
check("the step is done", after.done.includes("december_settlements"), true);
check("the Friday step is not", after.done.includes("friday_settlement"), false);
check("a second check credits nothing more", [await checkLike(b1), (await me(b1)).points - start], ["settleddone", POINTS]);

// A second wallet: its own X account, its own like.
const b2 = browser();
await signIn(b2, privateKeyToAccount(generatePrivateKey()));
setX({ user: u2 });
check("wallet two links X", await viaX(b2), "connected");
setX({ user: u2, liked: ["9", POST] });
check("wallet two: credited", await checkLike(b2), "settleddone");

setX({});
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
