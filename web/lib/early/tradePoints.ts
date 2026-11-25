/**
 * Writ Points for positions written on the desk during the beta. The first
 * position is the "Write your first option" step (its 200 WP, quests.ts); every
 * position after it adds EXTRA_POSITION_WP, puts and calls alike. A position
 * counts once, by chain, contract and position id (early_trades), so these
 * numbers follow from how many positions are counted, never from how often
 * anyone asked.
 *
 * No imports on purpose: the tests run this file directly, database part
 * included (tests/trade-count.test.mjs runs it on PGlite).
 */

export const EXTRA_POSITION_WP = 50;

/** WP beyond the first-position step for a wallet with `counted` positions. */
export const extraTradePoints = (counted: number) => EXTRA_POSITION_WP * Math.max(0, counted - 1);

/** What counting `added` more positions, on top of `before` already counted, adds. */
export const extraTradeDelta = (before: number, added: number) =>
  extraTradePoints(before + added) - extraTradePoints(before);

/**
 * The positions table, part of lib/early/db.ts's schema. Creating it is a
 * write to the production database, done once when a version with it first
 * connects (if not exists: nothing else changes).
 */
export const TRADE_SCHEMA = [
  // tx_hash is set when the count came from the opening's own OptionWritten log.
  `create table if not exists early_trades (
    chain_id    integer not null,
    contract    text not null,
    position    text not null,
    address     text not null references early_users (address),
    tx_hash     text,
    counted_at  timestamptz not null default now(),
    primary key (chain_id, contract, position)
  )`,
  `create index if not exists early_trades_address on early_trades (address)`,
];

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export interface TradeCount {
  /** The wallet's positions counted, all told. */
  counted: number;
  /** The positions this call counted, oldest first, each with the WP it brought. */
  added: { position: string; points: number }[];
  /** WP this call added in all, the first-position step's included. */
  points: number;
}

/**
 * Counts positions for one wallet inside the caller's transaction. It locks
 * the wallet's early_users row first, so two counts for the same wallet run one
 * after the other: the second sees the first's positions, and two positions
 * found at once by two requests still come to 200 + 50, not 200 twice over a
 * lost 50. The key on early_trades keeps a position from counting twice.
 *
 * `firstStep` credits the first-position step once and returns the WP it
 * added (0 when it was already credited, as for a wallet that took it before
 * positions were counted here). Of the positions counted now, the wallet's
 * first ever brings that step; every other brings EXTRA_POSITION_WP.
 */
export async function countTrades(
  q: Q,
  input: {
    /** Lowercase. */
    address: string;
    chainId: number;
    /** Lowercase. */
    contract: string;
    ids: readonly string[];
    /** The opening this call checked, set on the positions its log showed. */
    tx?: { hash: string; ids: readonly string[] } | null;
    firstStep: (q: Q, firstPosition: string) => Promise<number>;
  },
): Promise<TradeCount> {
  const { address, chainId, contract } = input;
  const [me] = await q(`select address from early_users where address = $1 for update`, [address]);
  if (!me) throw new Error("no early access account for this wallet");

  const ids = [...new Set(input.ids)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  const added: string[] = [];
  for (const id of ids) {
    const fromTx = input.tx && input.tx.ids.includes(id) ? input.tx.hash : null;
    const rows = await q(
      `insert into early_trades (chain_id, contract, position, address, tx_hash) values ($1, $2, $3, $4, $5)
       on conflict do nothing returning position`,
      [chainId, contract, id, address, fromTx],
    );
    if (rows.length) added.push(id);
  }

  const mine = await q<{ position: string }>(
    `select position from early_trades where address = $1 and chain_id = $2 and contract = $3
      order by position::numeric`,
    [address, chainId, contract],
  );
  const counted = mine.length;
  const before = counted - added.length;
  const step = counted > 0 ? await input.firstStep(q, mine[0].position) : 0;
  const extra = extraTradeDelta(before, added.length);
  if (extra > 0) await q(`update early_users set points = points + $2 where address = $1`, [address, extra]);

  return {
    counted,
    added: added.map((position, i) => ({ position, points: before + i === 0 ? step : EXTRA_POSITION_WP })),
    points: step + extra,
  };
}
