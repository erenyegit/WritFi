/**
 * Wallets that earn no new Writ Points, by rule and wallet, each with its
 * reason. Unlike a hold (wpHold.ts), a stop never touches a balance: what the
 * wallet has stays, and from the stop on no step, position, gift or referral
 * adds to it. Earn and the Trader do not read any of this.
 *
 * The points watch finds the wallets on chain and sends them here
 * (api/early/stops); it has no write access to this database. A stop is
 * one row per wallet and rule, kept for good: releasing one sets released_at,
 * and the same finding sent again does not open it again. A wallet earns again
 * when none of its stops is open. An exempt wallet (the team's, a load test's)
 * is never stopped.
 *
 * Stops are recorded always and block only while EARLY_WP_STOPS=on, so they can
 * be looked at on production before they do anything.
 *
 * Tested through the store itself, on PGlite (tests/wp-stop.test.mjs).
 */
import { wpHeld } from "./wpHold";

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export const STOP_SCHEMA = [
  `create table if not exists early_wp_stops (
    address      text not null,
    rule         text not null,
    version      text not null,
    source       text not null,
    evidence     jsonb not null,
    evidence_txs text[] not null default '{}',
    final_block  bigint not null,
    detected_at  timestamptz not null,
    created_at   timestamptz not null default now(),
    released_at  timestamptz,
    released_by  text,
    release_note text,
    primary key (address, rule)
  )`,
  `create index if not exists early_wp_stops_open on early_wp_stops (address) where released_at is null`,
  `create table if not exists early_wp_stop_exempt (
    address    text primary key,
    reason     text not null,
    added_by   text not null,
    created_at timestamptz not null default now()
  )`,
  // Every change, in order; rows are only ever added.
  `create table if not exists early_wp_stop_log (
    id      bigint generated always as identity primary key,
    at      timestamptz not null default now(),
    address text not null,
    action  text not null,
    rule    text,
    by      text not null,
    note    text
  )`,
  `create index if not exists early_wp_stop_log_address on early_wp_stop_log (address)`,
];

export const stopsEnforced = () => process.env.EARLY_WP_STOPS === "on";

const LOCK_CLASS = 7240120;
const lower = (a: string) => a.toLowerCase();

/**
 * Credits take their wallets' locks shared, a stop or a release exclusive, all
 * until the transaction ends: a credit that read "not stopped" is committed
 * before the stop is, never after. Taken in one order, so they cannot deadlock.
 */
async function lock(q: Q, addresses: readonly string[], exclusive: boolean) {
  const fn = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  const keys = await q<{ k: number }>(`select distinct hashtext(a) as k from unnest($1::text[]) as a order by k`, [
    addresses.map(lower),
  ]);
  for (const { k } of keys) await q(`select ${fn}($1::int, $2::int)`, [LOCK_CLASS, k]);
}

export interface WpState {
  /** On a reviewed hold (wpHold.ts): its balance is fixed. */
  held: boolean;
  /** An open stop, while stops are enforced. */
  stopped: boolean;
  /** Either: nothing may be credited to it, or to its inviter through it. */
  blocked: boolean;
}

/** Whether a wallet may earn, as of now: for what the page shows. A credit uses lockWpState. */
export async function wpState(q: Q, address: string): Promise<WpState> {
  const held = await wpHeld(q, address);
  let stopped = false;
  if (stopsEnforced()) {
    const [row] = await q<{ stopped: boolean }>(
      `select exists (select 1 from early_wp_stops where address = $1 and released_at is null) as stopped`,
      [lower(address)],
    );
    stopped = row?.stopped === true;
  }
  return { held, stopped, blocked: held || stopped };
}

/** wpState for every wallet a credit depends on, inside the credit's own transaction. */
export async function lockWpState(q: Q, ...addresses: string[]): Promise<WpState[]> {
  if (stopsEnforced()) await lock(q, addresses, false);
  const out: WpState[] = [];
  for (const a of addresses) out.push(await wpState(q, a));
  return out;
}

/**
 * Credits a step or a gift once, with its WP, inside the caller's transaction.
 * For a blocked wallet it goes on record at 0 WP instead ("blocked"), so that
 * asking again, a retry or a release never pays for it. While stops are off, a
 * held wallet's step is not recorded, as before stops existed.
 */
export async function creditOnce(
  q: Q,
  step: { address: string; quest: string; points: number; detail: string | null },
  state?: WpState,
): Promise<"credited" | "already" | "blocked"> {
  const wp = state ?? (await lockWpState(q, step.address))[0];
  if (wp.blocked && !stopsEnforced()) return "blocked";
  const added = await q(
    `insert into early_quests (address, quest, points, detail) values ($1, $2, $3, $4)
     on conflict do nothing returning quest`,
    [step.address, step.quest, wp.blocked ? 0 : step.points, step.detail],
  );
  if (!added.length) return "already";
  if (wp.blocked) return "blocked";
  await q(`update early_users set points = points + $2 where address = $1`, [step.address, step.points]);
  return "credited";
}

/** Why a referral pays nothing, as its status on record; null when neither side is blocked. */
export function referralBlock(friend: WpState, inviter: WpState, enforced: boolean): string | null {
  if (inviter.held) return "inviter_held";
  if (inviter.stopped) return "inviter_stopped";
  if (friend.stopped) return "referred_stopped";
  // Only with stops on, so that turning this version on changes nothing by itself.
  return friend.held && enforced ? "referred_held" : null;
}

export interface StopInput {
  address: string;
  rule: string;
  version: string;
  source: string;
  evidence: Record<string, unknown>;
  evidenceTxs: string[];
  finalBlock: number;
  detectedAt: Date;
}

export class StopRefused extends Error {}

export const MAX_STOPS_PER_CALL = 200;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const TX = /^0x[0-9a-f]{64}$/;
/** The rules this build knows; a finding for any other is refused, not stored. */
export const STOP_RULES = ["A", "B", "C"] as const;

/** Reads the watch's findings, all or nothing: one malformed row refuses the call. */
export function readStops(raw: unknown): StopInput[] {
  const list = (raw as { stops?: unknown } | null)?.stops;
  if (!Array.isArray(list) || !list.length) throw new StopRefused("There are no stops in the request.");
  if (list.length > MAX_STOPS_PER_CALL) throw new StopRefused(`At most ${MAX_STOPS_PER_CALL} stops at a time.`);
  return list.map((x, i) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const bad = (what: string) => new StopRefused(`Stop ${i + 1}: ${what}.`);
    const address = typeof r.address === "string" ? lower(r.address) : "";
    if (!ADDRESS.test(address)) throw bad("not a wallet address");
    if (!STOP_RULES.includes(r.rule as "A")) throw bad("unknown rule");
    if (typeof r.version !== "string" || !/^[a-z0-9./_-]{1,40}$/i.test(r.version)) throw bad("no rule version");
    if (typeof r.source !== "string" || !/^[a-z0-9:./_-]{1,80}$/i.test(r.source)) throw bad("no source");
    const evidence = r.evidence;
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) || JSON.stringify(evidence).length > 4000) {
      throw bad("no evidence, or too much");
    }
    const txs = Array.isArray(r.evidenceTxs) ? r.evidenceTxs : [];
    if (!txs.length || txs.length > 10 || !txs.every((t) => typeof t === "string" && TX.test(t))) {
      throw bad("evidence transactions are missing or malformed");
    }
    const finalBlock = Number(r.finalBlock);
    if (!Number.isSafeInteger(finalBlock) || finalBlock < 1) throw bad("no final block");
    const at = Number(r.detectedAt);
    if (!Number.isSafeInteger(at) || at < 1_700_000_000 || at > Date.now() / 1000 + 60) throw bad("detection time out of range");
    return {
      address,
      rule: r.rule as string,
      version: r.version,
      source: r.source,
      evidence: evidence as Record<string, unknown>,
      evidenceTxs: txs as string[],
      finalBlock,
      detectedAt: new Date(at * 1000),
    };
  });
}

export interface StopReport {
  /** Rows this call added. */
  added: number;
  /** Wallets with no open stop before this call that have one now. */
  wallets: number;
  /** Of those, the ones with a Writ Points account, on a reviewed hold already, and the WP they keep. */
  accounts: number;
  held: number;
  points: number;
  /** Findings already on record and open; released by the team (left released); exempt wallets. */
  known: number;
  released: number;
  exempt: number;
  enforced: boolean;
}

/** Records stops, in the caller's transaction. Asking again changes nothing. */
export async function recordStops(q: Q, stops: readonly StopInput[]): Promise<StopReport> {
  const addresses = [...new Set(stops.map((s) => s.address))];
  await lock(q, addresses, true);
  const exempt = new Set(
    (await q<{ address: string }>(`select address from early_wp_stop_exempt where address = any($1::text[])`, [addresses])).map((r) => r.address),
  );
  const open = new Set(
    (
      await q<{ address: string }>(`select distinct address from early_wp_stops where address = any($1::text[]) and released_at is null`, [
        addresses,
      ])
    ).map((r) => r.address),
  );
  const report: StopReport = { added: 0, wallets: 0, accounts: 0, held: 0, points: 0, known: 0, released: 0, exempt: 0, enforced: stopsEnforced() };
  const fresh = new Set<string>();
  for (const s of stops) {
    if (exempt.has(s.address)) {
      report.exempt++;
      continue;
    }
    const added = await q(
      `insert into early_wp_stops (address, rule, version, source, evidence, evidence_txs, final_block, detected_at)
       values ($1, $2, $3, $4, $5::text::jsonb, $6::text[], $7, $8) on conflict (address, rule) do nothing returning address`,
      [s.address, s.rule, s.version, s.source, JSON.stringify(s.evidence), s.evidenceTxs, s.finalBlock, s.detectedAt.toISOString()],
    );
    if (!added.length) {
      const [row] = await q<{ released: boolean }>(
        `select released_at is not null as released from early_wp_stops where address = $1 and rule = $2`,
        [s.address, s.rule],
      );
      if (row?.released) report.released++;
      else report.known++;
      continue;
    }
    report.added++;
    if (!open.has(s.address)) fresh.add(s.address);
    await q(`insert into early_wp_stop_log (address, action, rule, by) values ($1, 'stop', $2, $3)`, [s.address, s.rule, s.source]);
  }
  report.wallets = fresh.size;
  for (const address of fresh) {
    const [user] = await q<{ points: number }>(`select points from early_users where address = $1`, [address]);
    if (!user) continue;
    report.accounts++;
    report.points += user.points;
    if (await wpHeld(q, address)) report.held++;
  }
  return report;
}

const who = (by: unknown) => {
  const s = typeof by === "string" ? by.trim() : "";
  if (s.length < 2 || s.length > 60) throw new StopRefused("Say who is asking (2 to 60 characters).");
  return s;
};
const why = (note: unknown) => {
  const s = typeof note === "string" ? note.trim() : "";
  if (s.length < 3 || s.length > 500) throw new StopRefused("Give the reason (3 to 500 characters).");
  return s;
};
const wallet = (raw: unknown) => {
  const s = typeof raw === "string" ? lower(raw.trim()) : "";
  if (!ADDRESS.test(s)) throw new StopRefused("That is not a wallet address.");
  return s;
};

/** Checks a release or an exemption before anything is read or written. */
export const readDecision = (raw: Record<string, unknown>) => ({ address: wallet(raw.address), by: who(raw.by), note: why(raw.note) });
export type Decision = ReturnType<typeof readDecision>;

/**
 * Releases every open stop of one wallet, in the caller's transaction. The WP
 * it did not earn meanwhile are not given: those events are on record at 0.
 */
export async function releaseStops(q: Q, d: Decision): Promise<string[]> {
  await lock(q, [d.address], true);
  const rows = await q<{ rule: string }>(
    `update early_wp_stops set released_at = now(), released_by = $2, release_note = $3
      where address = $1 and released_at is null returning rule`,
    [d.address, d.by, d.note],
  );
  for (const r of rows) {
    await q(`insert into early_wp_stop_log (address, action, rule, by, note) values ($1, 'release', $2, $3, $4)`, [d.address, r.rule, d.by, d.note]);
  }
  return rows.map((r) => r.rule).sort();
}

/** Takes a release back: the wallet's released stops are open again. */
export async function reopenStops(q: Q, d: Decision): Promise<string[]> {
  await lock(q, [d.address], true);
  if ((await q(`select 1 from early_wp_stop_exempt where address = $1`, [d.address])).length) {
    throw new StopRefused("This wallet is exempt. End the exemption first.");
  }
  const rows = await q<{ rule: string }>(
    `update early_wp_stops set released_at = null, released_by = null, release_note = null
      where address = $1 and released_at is not null returning rule`,
    [d.address],
  );
  for (const r of rows) {
    await q(`insert into early_wp_stop_log (address, action, rule, by, note) values ($1, 'reopen', $2, $3, $4)`, [d.address, r.rule, d.by, d.note]);
  }
  return rows.map((r) => r.rule).sort();
}

/** Exempts a wallet (or ends its exemption): no finding stops it. Open stops are released with it. */
export async function exemptWallet(q: Q, d: Decision, on: boolean): Promise<string[]> {
  await lock(q, [d.address], true);
  const changed = on
    ? await q(
        `insert into early_wp_stop_exempt (address, reason, added_by) values ($1, $2, $3) on conflict do nothing returning address`,
        [d.address, d.note, d.by],
      )
    : await q(`delete from early_wp_stop_exempt where address = $1 returning address`, [d.address]);
  if (changed.length) {
    await q(`insert into early_wp_stop_log (address, action, by, note) values ($1, $2, $3, $4)`, [d.address, on ? "exempt" : "unexempt", d.by, d.note]);
  }
  return on ? releaseStops(q, d) : [];
}

export interface WalletStops {
  address: string;
  exempt: { reason: string; by: string; at: string } | null;
  held: boolean;
  enforced: boolean;
  stops: {
    rule: string;
    version: string;
    source: string;
    evidence: unknown;
    txs: string[];
    finalBlock: number;
    detectedAt: string;
    since: string;
    releasedAt: string | null;
    releasedBy: string | null;
    note: string | null;
  }[];
  log: { at: string; action: string; rule: string | null; by: string; note: string | null }[];
}

const iso = (d: Date | string) => new Date(d).toISOString();

/** Everything on record about one wallet, for the team. */
export async function walletStops(q: Q, raw: unknown): Promise<WalletStops> {
  const address = wallet(raw);
  const [exempt] = await q<{ reason: string; added_by: string; created_at: Date }>(`select * from early_wp_stop_exempt where address = $1`, [address]);
  const stops = await q<{
    rule: string;
    version: string;
    source: string;
    evidence: unknown;
    evidence_txs: string[];
    final_block: string | number;
    detected_at: Date;
    created_at: Date;
    released_at: Date | null;
    released_by: string | null;
    release_note: string | null;
  }>(`select * from early_wp_stops where address = $1 order by created_at, rule`, [address]);
  const log = await q<{ at: Date; action: string; rule: string | null; by: string; note: string | null }>(
    `select at, action, rule, by, note from early_wp_stop_log where address = $1 order by id`,
    [address],
  );
  return {
    address,
    exempt: exempt ? { reason: exempt.reason, by: exempt.added_by, at: iso(exempt.created_at) } : null,
    held: await wpHeld(q, address),
    enforced: stopsEnforced(),
    stops: stops.map((s) => ({
      rule: s.rule,
      version: s.version,
      source: s.source,
      evidence: s.evidence,
      txs: s.evidence_txs,
      finalBlock: Number(s.final_block),
      detectedAt: iso(s.detected_at),
      since: iso(s.created_at),
      releasedAt: s.released_at ? iso(s.released_at) : null,
      releasedBy: s.released_by,
      note: s.release_note,
    })),
    log: log.map((l) => ({ ...l, at: iso(l.at) })),
  };
}
