import { getDb } from "./db";
import { isCode } from "./quests";
import type { ReplyFacts } from "./replyQuest";
import { ownerGet, ownerReady, XApiError } from "./xapi";

/**
 * Checks a post through the X API: who wrote it (by X user id, which does not
 * change with the username) and which invite codes it carries. Each post is
 * read from X once; what was found is kept, so the same post is never looked
 * up twice. X bills a post read at about $0.005.
 */

/** The post step opens once the site can read posts on X. */
export const postCheckReady = () => ownerReady();

/** The numeric id from any form of post link people paste: x.com, twitter.com, mobile, /i/web. */
export function postIdFrom(input: string): string | null {
  const m = input
    .trim()
    .match(
      /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:[/?#].*)?$/i,
    );
  return m ? m[1] : null;
}

export interface PostFacts {
  authorId: string;
  /** Invite codes in the post's links (as X expanded them) or text. */
  codes: string[];
}

type XUrls = { urls?: { expanded_url?: string; unwound_url?: string }[] };

interface XPost {
  data?: {
    id: string;
    text?: string;
    author_id?: string;
    entities?: XUrls;
    /** A post over 280 characters: `text` stops at 280, and the rest, links included, is only here. */
    note_tweet?: { text?: string; entities?: XUrls };
  };
}

/** When a post was written, from its id: X ids carry their own timestamp. */
export function postedAt(id: string): number {
  return Number((BigInt(id) >> 22n) + 1288834974657n);
}

/**
 * What a post shows, or null when X has no public post with that id.
 * `beforeRead` runs only when the post has to be read from X, the paid case.
 */
export async function postFacts(id: string, beforeRead?: () => Promise<void>): Promise<PostFacts | null> {
  const db = await getDb();
  const [kept] = await db.query<{ author_id: string; codes: string }>(
    `select author_id, codes from early_x_posts where post_id = $1`,
    [id],
  );
  if (kept) return { authorId: kept.author_id, codes: kept.codes ? kept.codes.split(",") : [] };

  await beforeRead?.();
  let body: XPost;
  try {
    body = await ownerGet<XPost>(`/2/tweets/${id}`, { "tweet.fields": "author_id,entities,note_tweet" });
  } catch (err) {
    // Only a 404 is about the post. A 403 is X refusing the app itself (plan,
    // credit, permissions): that must reach the logs, not read as a bad link.
    if (err instanceof XApiError && err.status === 404) return null;
    throw err;
  }
  // A deleted or protected post comes back as 200 with an errors list and no data.
  if (!body.data?.author_id) return null;

  const note = body.data.note_tweet;
  const codes = codesIn(`${body.data.text ?? ""}\n${note?.text ?? ""}`, [
    ...(body.data.entities?.urls ?? []),
    ...(note?.entities?.urls ?? []),
  ]);
  await db.query(
    `insert into early_x_posts (post_id, author_id, codes) values ($1, $2, $3) on conflict (post_id) do nothing`,
    [id, body.data.author_id, codes.join(",")],
  );
  return { authorId: body.data.author_id, codes };
}

/**
 * Who wrote a pasted reply and which posts it replies to, or null when X has
 * no public post with that id. Read from X each time (about $0.005): unlike
 * postFacts this is not kept, since a claim reads it once.
 */
export async function replyFacts(id: string): Promise<ReplyFacts | null> {
  let body: { data?: { author_id?: string; referenced_tweets?: { type?: string; id?: string }[] } };
  try {
    body = await ownerGet(`/2/tweets/${id}`, { "tweet.fields": "author_id,referenced_tweets" });
  } catch (err) {
    // As in postFacts: only a 404 is about the post; anything else is X refusing the app.
    if (err instanceof XApiError && err.status === 404) return null;
    throw err;
  }
  if (!body.data?.author_id) return null;
  return {
    authorId: body.data.author_id,
    repliedTo: (body.data.referenced_tweets ?? []).filter((r) => r.type === "replied_to" && r.id).map((r) => r.id!),
  };
}

interface XSearch {
  data?: {
    author_id?: string;
    conversation_id?: string;
    referenced_tweets?: { type?: string; id?: string }[];
  }[];
  meta?: { next_token?: string };
}

/**
 * Whether an account has reposted a post, from X's recent search, which reaches
 * back seven days. Search bills only the posts it returns, so one check costs
 * about $0.005, or nothing when no repost is found. The username finds the
 * account and the X user id confirms it: a username can pass to someone else.
 */
export async function repostedBy(username: string, xId: string, postId: string) {
  const body = await ownerGet<XSearch>("/2/tweets/search/recent", {
    query: `from:${username} retweets_of_tweet_id:${postId}`,
    max_results: "10",
    "tweet.fields": "author_id,referenced_tweets",
  });
  return (body.data ?? []).some(
    (post) =>
      post.author_id === xId && post.referenced_tweets?.some((ref) => ref.type === "retweeted" && ref.id === postId),
  );
}

/**
 * A reply search reads at most this many pages of this many posts. X bills
 * each post a search returns, so one check reads at most REPLY_PAGES ×
 * REPLY_PAGE of the account's replies in the conversation.
 */
export const REPLY_PAGE = 10;
export const REPLY_PAGES = 3;

/** "unknown": every page allowed was read without a direct reply, and more remained. */
export type ReplyFound = "yes" | "no" | "unknown";

/**
 * Whether an account has replied to a post itself: a reply whose replied_to is
 * the post, not a reply to someone's comment below it (those share the post's
 * conversation id too). Found the way repostedBy finds a repost (recent search,
 * seven days back, newest first) and confirmed by X user id. The search returns
 * all of the account's replies in the conversation, so it is read page by page,
 * stopping at the first direct reply, and at REPLY_PAGES: past that the answer
 * is "unknown", never "no".
 */
export async function repliedBy(username: string, xId: string, postId: string): Promise<ReplyFound> {
  let next: string | undefined;
  for (let page = 0; page < REPLY_PAGES; page++) {
    const body = await ownerGet<XSearch>("/2/tweets/search/recent", {
      query: `from:${username} conversation_id:${postId} is:reply`,
      max_results: String(REPLY_PAGE),
      "tweet.fields": "author_id,conversation_id,referenced_tweets",
      ...(next ? { next_token: next } : {}),
    });
    const direct = (body.data ?? []).some(
      (post) =>
        post.author_id === xId &&
        post.conversation_id === postId &&
        post.referenced_tweets?.some((ref) => ref.type === "replied_to" && ref.id === postId),
    );
    if (direct) return "yes";
    next = body.meta?.next_token;
    if (!next) return "no";
  }
  return "unknown";
}

/** Codes from /r/<code> links and ?ref=<code>, in the expanded links first, then in the text. */
function codesIn(text: string, urls: { expanded_url?: string; unwound_url?: string }[]) {
  const found = new Set<string>();
  const scan = (s: string) => {
    for (const m of s.matchAll(/(?:\/r\/|[?&]ref=)([A-Za-z0-9]{6})(?![A-Za-z0-9])/g)) {
      const code = m[1].toUpperCase();
      if (isCode(code)) found.add(code);
    }
  };
  for (const u of urls) {
    scan(u.expanded_url ?? "");
    scan(u.unwound_url ?? "");
  }
  scan(text);
  return [...found];
}
