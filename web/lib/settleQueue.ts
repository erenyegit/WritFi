/**
 * The "Waiting to settle" list and its button.
 *
 * The server says which expiries wait and gives the last few hundred ids of
 * each (/api/settlement/due); the browser used to page the whole book for it.
 * That answer can be minutes old and the keeper settles the same positions
 * meanwhile. settleMany reverts as a whole when one id is already settled, so
 * the ids are read again right before they are sent, and taken from the end of
 * the list, because the keeper works from the start.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** Positions per transaction, the keeper's BATCH (desk/keeper.ts). One GIWA transaction holds about 560. */
export const SETTLE_BATCH = 100;

/** PositionState on the contract. */
const OPEN = 1;
const SETTLED = 2;

export interface DueGroup {
  expiry: number;
  /** Every position of the expiry still waiting. */
  count: number;
  /** The last ones of them, oldest first: not all when there are many. */
  ids: string[];
}

export interface Due {
  /** Unix seconds of the read behind it. */
  asOf: number;
  groups: DueGroup[];
}

export interface QueueRow {
  expiry: number;
  waiting: number;
  ids: bigint[];
}

export type QueueView =
  | { kind: "reading" }
  | { kind: "unknown" }
  | { kind: "empty" }
  | { kind: "list"; stale: boolean; rows: QueueRow[] };

/**
 * What the list shows. `gone` are ids this page has seen settled, which an
 * older answer still counts. An empty answer that could not be refreshed says
 * "unknown": a fixing may have passed since.
 */
export function queueView(due: Due | null, failed: boolean, gone: ReadonlySet<string>): QueueView {
  if (!due) return { kind: failed ? "unknown" : "reading" };
  const rows = due.groups
    .map((g) => {
      const ids = g.ids.filter((id) => !gone.has(id));
      return { expiry: g.expiry, waiting: g.count - (g.ids.length - ids.length), ids: ids.map(BigInt) };
    })
    .filter((r) => r.waiting > 0);
  if (rows.length === 0) return { kind: failed ? "unknown" : "empty" };
  return { kind: "list", stale: failed, rows };
}

/** A position as read just now; null when that read failed. */
export type FreshPosition = { state: number; expiry: bigint } | null;

/** Splits freshly read ids into the next batch, from the end, and those already settled. */
export function pickBatch(ids: readonly bigint[], fresh: readonly FreshPosition[], expiry: number, size = SETTLE_BATCH) {
  const open: bigint[] = [];
  const gone: bigint[] = [];
  let unread = 0;
  ids.forEach((id, i) => {
    const p = fresh[i];
    if (!p) unread += 1;
    else if (p.state === SETTLED) gone.push(id);
    else if (p.state === OPEN && Number(p.expiry) === expiry) open.push(id);
  });
  return { batch: open.slice(-size), gone, unread };
}

/** "beaten": the transaction was sent, and someone else had settled one of its positions first. */
export type SettleResult = "settled" | "none" | "beaten" | "failed";

/**
 * Reads the candidates, sends one batch of the open ones, and says how it went.
 * When the check before the wallet opens finds one settled in between, it reads
 * and tries once more. After a transaction was sent it never does: that would
 * open the wallet a second time unasked. It only reads again, so that the list
 * stops counting what the other one settled.
 */
export async function settleNext(p: {
  ids: readonly bigint[];
  expiry: number;
  read: (ids: readonly bigint[]) => Promise<readonly FreshPosition[]>;
  send: (batch: bigint[]) => Promise<{ ok: boolean; sent: boolean; reason?: string }>;
  onGone: (ids: bigint[]) => void;
}): Promise<SettleResult> {
  for (let attempt = 0; ; attempt++) {
    const { batch, gone, unread } = pickBatch(p.ids, await p.read(p.ids), p.expiry);
    p.onGone(gone);
    if (batch.length === 0) {
      if (unread > 0) throw new Error("We could not read these positions from GIWA just now. Try again in a moment.");
      return "none";
    }
    const r = await p.send(batch);
    if (r.ok) {
      p.onGone(batch);
      return "settled";
    }
    if (r.reason !== "PositionNotOpen") return "failed";
    if (r.sent) {
      p.onGone(pickBatch(p.ids, await p.read(p.ids).catch(() => []), p.expiry).gone);
      return "beaten";
    }
    if (attempt > 0) return "failed";
  }
}
