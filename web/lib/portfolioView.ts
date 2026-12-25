/**
 * What Portfolio shows while it reads a wallet's positions from the chain: the
 * position ids first, then each position's details. A failed read says so
 * instead of looking like a slow one, and a failed refresh keeps the last good
 * read on screen with a note.
 *
 * No imports on purpose: the tests run this file directly.
 */

export type PortfolioView =
  | { kind: "reading" }
  | { kind: "ids_failed" }
  | { kind: "details_failed" }
  | { kind: "empty" }
  | { kind: "list"; stale: boolean };

export function portfolioView(s: {
  /** The wallet's position ids, once read. */
  ids: readonly unknown[] | undefined;
  /** The last ids read failed. */
  idsFailed: boolean;
  /** The positions' details, once read. */
  rows: readonly unknown[] | null;
  /** The last details read failed. */
  rowsFailed: boolean;
}): PortfolioView {
  if (s.ids === undefined) return { kind: s.idsFailed ? "ids_failed" : "reading" };
  if (s.rows === null) return { kind: s.rowsFailed ? "details_failed" : "reading" };
  if (s.rows.length === 0) return { kind: "empty" };
  return { kind: "list", stale: s.idsFailed || s.rowsFailed };
}

/** PositionState.Settled on the contract: a position in it never changes again. */
const SETTLED = 2;

type Known<P> = ReadonlyMap<bigint, P>;

/** The ids whose details have to be read: all but those already seen settled. */
export const idsToRead = (ids: readonly bigint[], known: Known<{ state: number }>) =>
  ids.filter((id) => known.get(id)?.state !== SETTLED);

/**
 * The rows to show, newest first, from every detail read so far. A position
 * whose latest read failed keeps its previous one; `missing` counts those never
 * read, which would otherwise be left out of the list and the totals unsaid.
 */
export function rowsFrom<P>(ids: readonly bigint[], known: Known<P>) {
  const rows: { id: bigint; pos: P }[] = [];
  for (let i = ids.length - 1; i >= 0; i--) {
    const pos = known.get(ids[i]);
    if (pos !== undefined) rows.push({ id: ids[i], pos });
  }
  return { rows, missing: ids.length - rows.length };
}

export const missingText = (n: number) =>
  `We could not read ${n} of these positions from GIWA just now, so the list and the totals leave ${
    n === 1 ? "it" : "them"
  } out. Trying again every 15 seconds.`;

export const PORTFOLIO_TEXT = {
  reading: "Reading positions…",
  ids_failed: "We could not read your positions from GIWA just now. Trying again every 15 seconds.",
  details_failed:
    "We found your positions but could not read their details from GIWA just now. Trying again every 15 seconds.",
  stale: "The last refresh from GIWA failed, so this is the previous read. Trying again every 15 seconds.",
} as const;

/**
 * The key a details read runs on. "No ids read yet" and "no positions" must
 * differ: with one key for both, the read never ran again for a wallet that had
 * none, and the page stayed on "Reading positions…".
 */
export const positionsKey = (ids: readonly bigint[] | undefined) =>
  ids === undefined ? "unread" : ids.map(String).join(",");
