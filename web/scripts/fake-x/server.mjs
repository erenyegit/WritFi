// A stand-in for the X API, for testing the Early access X steps locally.
// Nothing here reaches X, and no key it takes is real. Start it, then a local
// dev server pointed at it (announce-e2e.mjs has the settings and the run):
//
//   node web/scripts/fake-x/server.mjs 4011
//
// Sign in with X approves at once; the rest answers from a state file
// (FAKE_X_STATE, default <tmp>/writ-fake-x-state.json), read on every request:
//   user:      { id, username }   the account Sign in with X links
//   oauthUser: { id, username }   who signs in to X for a check (default: user)
//   liked:     [post ids]         newest first; only the first 5 are read
//   reposts:   [post ids]         posts the account reposted
//   replies:   [{ to, conversation }]  the account's replies, newest first
//   posts:     { [id]: { author_id, replied_to: [ids] } }  posts read by id; any other id is a 404
//   fail:      { liked: 429, search: 402, post: 503, me: 403 }  answer that status instead
//              (me: the account read after a check's sign-in, with a problem body like X's)
//   delayMs:   wait before answering likes and search (to overlap two checks)
//   tokenTtl:  seconds the access tokens it hands out last (default 7200, as X's)
//   fail.refresh: 400  refuse refresh tokens (as X does for a revoked or used one)
// Tokens work like X's: a code gives an access token, a refresh token
// (offline.access) and expires_in; a refresh token works once and is replaced;
// an access token that is revoked or past its time answers 401 on likes. Each
// token belongs to the account that signed in for it (oauthUser, else user):
// /2/users/me names that account, and its likes are the only ones it may read
// (another account's answer 403, as X keeps likes private).
// Reply searches are paged like X's (max_results, meta.next_token); GET
// /__stats counts the reply-search pages served and the sign-in calls
// (authorize, code, refresh, revoke, me, liked).
import { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.argv[2] || 4011);
const STATE = process.env.FAKE_X_STATE || path.join(os.tmpdir(), "writ-fake-x-state.json");
const DEFAULT_USER = { id: "1900000000000000001", username: "fakewriter" };

const state = () => {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
};
const json = (res, body, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tokens = 0;
/** Reply-search pages served, read with GET /__stats so a test can count a check's pages. */
let replyPages = 0;
/** Sign-in calls served, by kind, also in GET /__stats. */
const calls = { authorize: 0, code: 0, refresh: 0, revoke: 0, me: 0, liked: 0 };
/** Access tokens handed out: whose, when each runs out, and whether it was revoked. */
const access = new Map();
/** Refresh tokens not yet spent, and whose they are. */
const refreshes = new Map();
function issue(s, owner) {
  const n = ++tokens;
  const ttl = Number(s.tokenTtl ?? 7200);
  access.set(`fake-token-${n}`, { owner, until: Date.now() + ttl * 1000, revoked: false });
  refreshes.set(`fake-refresh-${n}`, owner);
  return { access_token: `fake-token-${n}`, refresh_token: `fake-refresh-${n}`, expires_in: ttl, token_type: "bearer" };
}
const bearer = (req) => (req.headers.authorization ?? "").replace(/^Bearer /, "");
function usable(req) {
  const t = access.get(bearer(req));
  return Boolean(t && !t.revoked && t.until > Date.now());
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const s = state();
    const user = s.user ?? DEFAULT_USER;
    console.log(req.method, url.pathname, url.searchParams.get("query") ?? "");

    if (url.pathname === "/__stats") return json(res, { replyPages, ...calls });
    if (url.pathname === "/i/oauth2/authorize") {
      calls.authorize += 1;
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("code", "fake-code");
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/2/oauth2/token") {
      if (form.get("grant_type") === "refresh_token") {
        calls.refresh += 1;
        const old = form.get("refresh_token");
        if (s.fail?.refresh || !refreshes.has(old)) {
          return json(res, { error: "invalid_request", error_description: "Value passed for the token was invalid." }, s.fail?.refresh ?? 400);
        }
        const owner = refreshes.get(old);
        refreshes.delete(old);
        return json(res, issue(s, owner));
      }
      calls.code += 1;
      return json(res, issue(s, s.oauthUser ?? user));
    }
    if (url.pathname === "/2/oauth2/revoke") {
      calls.revoke += 1;
      const t = access.get(form.get("token"));
      if (t) t.revoked = true;
      return json(res, { revoked: true });
    }
    if (url.pathname === "/2/users/me") {
      calls.me += 1;
      if (s.fail?.me) {
        // A problem body in the shape X sends when it refuses the app.
        return json(
          res,
          {
            title: "Client Forbidden",
            detail: "Detail that may name the app (client id 12345) or the account.",
            reason: "client-not-enrolled",
            type: "https://api.twitter.com/2/problems/client-forbidden",
          },
          s.fail.me,
        );
      }
      const who = access.get(bearer(req))?.owner ?? user;
      return json(res, {
        data: { ...who, created_at: "2019-05-01T00:00:00.000Z", verified: false, public_metrics: { followers_count: 42 } },
      });
    }
    const liked = url.pathname.match(/^\/2\/users\/(\d+)\/liked_tweets$/);
    if (liked) {
      calls.liked += 1;
      if (s.delayMs) await sleep(s.delayMs);
      if (s.fail?.liked) return json(res, { title: "fail" }, s.fail.liked);
      if (!usable(req)) return json(res, { title: "Unauthorized", type: "about:blank", status: 401 }, 401);
      if (access.get(bearer(req)).owner.id !== liked[1]) return json(res, { title: "Forbidden", type: "about:blank", status: 403 }, 403);
      const n = Number(url.searchParams.get("max_results") ?? 5);
      return json(res, { data: (s.liked ?? []).slice(0, n).map((id) => ({ id })) });
    }
    if (url.pathname === "/2/tweets/search/recent") {
      if (s.delayMs) await sleep(s.delayMs);
      if (s.fail?.search) return json(res, { title: "fail" }, s.fail.search);
      const q = url.searchParams.get("query") ?? "";
      if (!q.includes(`from:${user.username}`)) return json(res, { meta: { result_count: 0 } });
      const rt = q.match(/retweets_of_tweet_id:(\d+)/);
      if (rt) {
        const data = (s.reposts ?? [])
          .filter((id) => id === rt[1])
          .map((id) => ({ author_id: user.id, referenced_tweets: [{ type: "retweeted", id }] }));
        return json(res, data.length ? { data } : { meta: { result_count: 0 } });
      }
      const conv = q.match(/conversation_id:(\d+)/);
      if (conv) {
        // Newest first, paged like X: max_results a page, meta.next_token while more remain.
        replyPages += 1;
        const all = (s.replies ?? []).filter((r) => r.conversation === conv[1]);
        const size = Number(url.searchParams.get("max_results") ?? 10);
        const from = Number(url.searchParams.get("next_token") ?? 0);
        const data = all
          .slice(from, from + size)
          .map((r) => ({ author_id: user.id, conversation_id: r.conversation, referenced_tweets: [{ type: "replied_to", id: r.to }] }));
        const meta = { result_count: data.length, ...(from + size < all.length ? { next_token: String(from + size) } : {}) };
        return json(res, data.length ? { data, meta } : { meta });
      }
      return json(res, { meta: { result_count: 0 } });
    }
    const post = url.pathname.match(/^\/2\/tweets\/(\d+)$/);
    if (post) {
      if (s.fail?.post) return json(res, { title: "fail" }, s.fail.post);
      const p = s.posts?.[post[1]];
      if (!p) return json(res, { title: "Not Found Error" }, 404);
      const refs = (p.replied_to ?? []).map((id) => ({ type: "replied_to", id }));
      return json(res, { data: { id: post[1], author_id: p.author_id, ...(refs.length ? { referenced_tweets: refs } : {}) } });
    }
    // Anything else (followers lists and the like): nothing found.
    return json(res, { data: [], meta: { result_count: 0 } });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`fake X on :${PORT}`));
