import type { Db, Query } from "./early/db";
import { DAY, isGridExpiry, lastExpiry, WEEK } from "./expiry";
import type { ExpiryRecord, SettlementBook } from "./settlements";

/**
 * The records behind the Settlement Center: every Friday position's opening and
 * settlement, read from the contract's own events in block order and kept in
 * the database. Visitors are answered from there; none of them reads the chain.
 *
 * What is kept is whole up to the cursor's block. A stretch is stored together
 * with the block to go on from, or not at all, and one whose position numbers
 * do not follow on from the last is refused. So a record can be behind, and
 * says how far it was read, but it cannot have a hole in it.
 */
export const SETTLEMENT_SCHEMA = [
  `create table if not exists earn_expiry_positions (
    id          bigint primary key,
    expiry      bigint not null,
    price       bigint,
    settled_at  bigint,
    settled_log integer,
    settled_tx  text
  )`,
  `create index if not exists earn_expiry_positions_expiry on earn_expiry_positions (expiry)`,
  `create table if not exists earn_expiry_cursor (
    one        integer primary key check (one = 1),
    next_block bigint not null,
    next_time  bigint not null,
    last_id    bigint not null
  )`,
];

export interface Written {
  id: number;
  expiry: number;
}
export interface Settled {
  id: number;
  price: bigint;
  block: number;
  log: number;
  tx: string;
}

/** What the reader needs of the chain (settlementChain.ts). */
export interface Chain {
  head(): Promise<{ block: number; time: number }>;
  timeOf(block: number): Promise<number>;
  events(from: number, to: number): Promise<{ written: Written[]; settled: Settled[] }>;
}

/** A block is read once this many are on top of it. */
export const BEHIND = 30;
/** GIWA's public endpoints answer at most this many blocks at once. */
export const MAX_RANGE = 10_000;
const MIN_RANGE = 50;
const GIVE_UP_AFTER = 5;
/** Read this little ahead of its expiry, a week's positions are all in: the desk stops writing them days before. */
const ALL_WRITTEN_SEC = 600;

interface Cursor {
  block: number;
  time: number;
  lastId: number;
}

async function readCursor(q: Query): Promise<Cursor | null> {
  const [row] = await q(`select next_block, next_time, last_id from earn_expiry_cursor where one = 1`);
  return row ? { block: Number(row.next_block), time: Number(row.next_time), lastId: Number(row.last_id) } : null;
}

/** The weekly settlement itself comes first: an old stretch waits while Friday's positions are being settled. */
const fridayRush = (now: number) => now - lastExpiry(now) < 5_400 || lastExpiry(now) + WEEK - now < 1_800;

export interface ReaderOptions {
  firstBlock: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export function settlementReader(chain: Chain, db: () => Promise<Db>, opts: ReaderOptions) {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let range = MAX_RANGE;
  let running: Promise<void> | null = null;

  /** Reads and stores the next stretch. False when there is nothing left to read. */
  async function step(): Promise<boolean> {
    const { query, tx } = await db();
    const head = await chain.head();
    const top = head.block - BEHIND;
    const stored = await readCursor(query);
    const at = stored ?? { block: opts.firstBlock, time: await chain.timeOf(opts.firstBlock), lastId: 0 };
    if (at.block > top) return false;
    // A block a second, checked over the whole way to the head rather than taken for granted.
    if (head.time - at.time !== head.block - at.block) throw new Error("Blocks are not one second apart: settlement times would be wrong.");
    if (head.time - at.time > DAY && fridayRush(now())) return false;

    const to = Math.min(top, at.block + range - 1);
    const { written, settled } = await chain.events(at.block, to);
    written.sort((a, b) => a.id - b.id);
    written.forEach((w, i) => {
      if (w.id !== at.lastId + 1 + i) throw new Error(`Position ${at.lastId + 1 + i} is missing from blocks ${at.block} to ${to}.`);
    });
    const weekly = written.filter((w) => isGridExpiry(w.expiry));
    const lastId = at.lastId + written.length;

    await tx(async (q) => {
      // Two servers run for a moment in a deploy: the one that comes second drops its stretch.
      if (!stored) {
        await q(`insert into earn_expiry_cursor (one, next_block, next_time, last_id) values (1, $1, $2, 0) on conflict do nothing`, [at.block, at.time]);
      }
      const [kept] = await q(`select next_block from earn_expiry_cursor where one = 1 for update`);
      if (Number(kept.next_block) !== at.block) return;
      if (weekly.length) {
        await q(`insert into earn_expiry_positions (id, expiry) select * from unnest($1::text[]::bigint[], $2::text[]::bigint[])`, [
          weekly.map((w) => String(w.id)),
          weekly.map((w) => String(w.expiry)),
        ]);
      }
      if (settled.length) {
        await q(
          `update earn_expiry_positions p set price = s.price, settled_at = s.at, settled_log = s.log, settled_tx = s.tx
           from unnest($1::text[]::bigint[], $2::text[]::bigint[], $3::text[]::bigint[], $4::text[]::integer[], $5::text[]) as s(id, price, at, log, tx)
           where p.id = s.id`,
          [
            settled.map((s) => String(s.id)),
            settled.map((s) => String(s.price)),
            settled.map((s) => String(at.time + s.block - at.block)),
            settled.map((s) => String(s.log)),
            settled.map((s) => s.tx),
          ],
        );
      }
      await q(`update earn_expiry_cursor set next_block = $1, next_time = $2, last_id = $3 where one = 1`, [
        to + 1,
        at.time + to + 1 - at.block,
        lastId,
      ]);
    });
    range = Math.min(MAX_RANGE, range * 2);
    return to < top;
  }

  /** Reads on to the head. A stretch no endpoint will answer is halved and tried again a little later. */
  async function catchUp(): Promise<void> {
    for (let failed = 0; ; ) {
      try {
        if (!(await step())) return;
        failed = 0;
        await wait(250);
      } catch (err) {
        range = Math.max(MIN_RANGE, Math.floor(range / 2));
        if (++failed >= GIVE_UP_AFTER) throw err; // the next request goes on, with the smaller stretch
        await wait(6_000);
      }
    }
  }

  return {
    /** One run at a time; whoever asks meanwhile gets the one under way. */
    run(): Promise<void> {
      running ??= catchUp().finally(() => (running = null));
      return running;
    },
  };
}

/** A settlement's chart gets at most this many stretches: finer than its lines are drawn. */
const STEPS = 80;

/** The first Friday 08:00 UTC at or after `time`. */
const fridayFrom = (time: number) => (isGridExpiry(time) ? time : lastExpiry(time) + WEEK);

/**
 * The book as it was last read; null before anything has been. A Friday the
 * reading has not reached is left out (the page says "Not read yet"), and one
 * reached without positions is there with a total of 0.
 */
export async function readBook(q: Query, firstTime: number, now: number): Promise<SettlementBook | null> {
  // One statement, so the figures and the time they are of belong together.
  // `steps` is the running count at the moments positions settled: the first
  // one, and the last of each stretch of a long settlement. None is in between.
  const rows = await q(
    `with moments as (
       select expiry, settled_at, sum(count(*)) over (partition by expiry order by settled_at) as done,
              ${STEPS} * (settled_at - min(settled_at) over (partition by expiry))
                / greatest(1, max(settled_at) over (partition by expiry) - min(settled_at) over (partition by expiry)) as stretch
       from earn_expiry_positions where settled_at is not null group by expiry, settled_at
     ), marked as (
       select expiry, settled_at, done, stretch is distinct from lead(stretch) over w as closes, row_number() over w = 1 as opens
       from moments window w as (partition by expiry order by settled_at)
     )
     select c.next_time, e.*, f.settled_tx as first_tx, l.settled_tx as last_tx, s.steps from earn_expiry_cursor c left join (
       select expiry, count(*) as total, count(settled_at) as settled, min(price) as price, min(price) = max(price) as one_price,
              max(settled_at) as last_at,
              min(array[settled_at, settled_log, id]) filter (where settled_at is not null) as first,
              max(array[settled_at, settled_log, id]) filter (where settled_at is not null) as last
       from earn_expiry_positions group by expiry
     ) e on true left join earn_expiry_positions f on f.id = e.first[3] left join earn_expiry_positions l on l.id = e.last[3]
     left join (
       select expiry, string_agg(settled_at || ':' || done, ' ' order by settled_at) as steps from marked where opens or closes group by expiry
     ) s on s.expiry = e.expiry where c.one = 1`,
  );
  if (!rows.length) return null;
  const asOf = Number(rows[0].next_time) - 1;
  const byExpiry = new Map(rows.filter((r) => r.expiry !== null).map((r) => [Number(r.expiry), r]));
  const records: ExpiryRecord[] = [];
  for (let expiry = fridayFrom(firstTime); expiry <= asOf + ALL_WRITTEN_SEC; expiry += WEEK) {
    const r = byExpiry.get(expiry);
    const total = Number(r?.total ?? 0);
    const settled = Number(r?.settled ?? 0);
    // Still far behind, on the first read: this week's settlement is only part read, not part done.
    if (settled < total && now - asOf > DAY) continue;
    records.push({
      expiry,
      price: r?.one_price ? String(r.price) : null,
      total,
      settled,
      lastSettledAt: r?.last_at == null ? null : Number(r.last_at),
      firstTx: (r?.first_tx as string | null) ?? null,
      lastTx: (r?.last_tx as string | null) ?? null,
      steps: r?.steps ? String(r.steps).split(" ").map((step) => step.split(":").map(Number) as [number, number]) : [],
    });
  }
  return { asOf, records };
}
