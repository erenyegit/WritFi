/**
 * "Friday settlement on X": like our post and reply to it, then paste the link
 * to the reply. The like is read from the person's own newest likes, as in the
 * like step; the reply is the one post read from X, by its id.
 *
 * - Credited once per wallet (early_quests), and a reply can be claimed once:
 *   the same reply link is refused for any other wallet (early_reply_claims).
 * - What the reply says is not judged: any direct reply to the post from the
 *   linked X account counts, screenshots or not.
 *
 * No imports on purpose: the tests run this file directly, on PGlite.
 */

export const REPLY_QUEST = "friday_settlement";

/** Part of lib/early/db.ts's schema. Creating it is a write to the production database, once (if not exists). */
export const REPLY_SCHEMA = [
  `create table if not exists early_reply_claims (
    quest       text not null,
    reply_id    text not null,
    address     text not null references early_users (address),
    x_id        text not null,
    claimed_at  timestamptz not null default now(),
    primary key (quest, address),
    unique (quest, reply_id)
  )`,
];

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

/**
 * The post id from a reply link in any form people paste (x.com or
 * twitter.com, www or mobile, /<account>/status/<id> or /i/status/<id>, with
 * ?s=… after it), or null. The account in the path is not trusted or limited
 * to X's 15 characters: who wrote the post is read from X.
 */
export function replyIdFrom(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const m = input
    .trim()
    .match(
      /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:[/?#].*)?$/i,
    );
  return m ? m[1] : null;
}

/** What X says about the pasted post: who wrote it and which posts it replies to. Null: X has no public post with that id. */
export interface ReplyFacts {
  authorId: string;
  repliedTo: string[];
}

export type ReplyVerdict = "ok" | "gone" | "other" | "notdirect";

/** Whether the pasted post is a reply by `xId` to the post itself (a reply to a comment under it does not count). */
export function judgeReply(facts: ReplyFacts | null, xId: string, postId: string): ReplyVerdict {
  if (!facts) return "gone";
  if (facts.authorId !== xId) return "other";
  return facts.repliedTo.includes(postId) ? "ok" : "notdirect";
}

/** Another wallet has claimed this reply already. */
export async function replyClaimedElsewhere(q: Q, replyId: string, address: string, quest = REPLY_QUEST) {
  const rows = await q(`select 1 from early_reply_claims where quest = $1 and reply_id = $2 and address <> $3`, [
    quest,
    replyId,
    address,
  ]);
  return rows.length > 0;
}

/**
 * Records the claim, once; false when the wallet has a claim already or the
 * reply is claimed by another wallet. Run it in the transaction that credits
 * the step, so a refused claim credits nothing.
 */
export async function recordReply(
  q: Q,
  input: { address: string; xId: string; replyId: string },
  quest = REPLY_QUEST,
): Promise<boolean> {
  const rows = await q(
    `insert into early_reply_claims (quest, reply_id, address, x_id) values ($1, $2, $3, $4)
     on conflict do nothing returning reply_id`,
    [quest, input.replyId, input.address, input.xId],
  );
  return rows.length > 0;
}
