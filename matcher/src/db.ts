import { mkdirSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";

/**
 * The matcher's own database (PGlite locally). Never the production database.
 *
 *   log             append-only, strictly increasing seq; every book event
 *   submissions     signed raw fill transactions, written before they are broadcast
 *   relay_requests  sponsored grants and revokes, one row per signed struct (id = its
 *                   EIP-712 digest), written before the API call returns
 *   relay_txs       signed raw relayer transactions, written before they are broadcast
 *   meta            cursors and small settings
 *   series_holders  every (series, account) seen on either side of an on-chain Trade,
 *                   the keeper's source of who to settle; rebuilt from the chain, not
 *                   from the log, so a lost or partial log cannot hide a holder
 */
export class Db {
  readonly pg: PGlite;

  private constructor(pg: PGlite) {
    this.pg = pg;
  }

  static async open(dir: string | null): Promise<Db> {
    if (dir) mkdirSync(dir, { recursive: true });
    const pg = dir ? new PGlite(dir) : new PGlite();
    await pg.exec(`
      create table if not exists log (
        seq bigserial primary key,
        kind text not null,
        data jsonb not null,
        at timestamptz not null default now()
      );
      create table if not exists trader_login_days (
        account text not null,
        day date not null,
        first_login_at timestamptz not null default now(),
        primary key (account, day)
      );
      create table if not exists submissions (
        id text primary key,
        fill_id text not null,
        raw text not null,
        hash text not null,
        nonce integer not null,
        status text not null,
        reason text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create table if not exists meta (
        key text primary key,
        value jsonb not null
      );
      create table if not exists relay_requests (
        id text primary key,
        kind text not null,
        account text not null,
        action_nonce text not null,
        deadline bigint not null,
        payload jsonb not null,
        ip_hash text,
        status text not null,
        error text,
        tx_hash text,
        reserve_wei text not null default '0',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create index if not exists relay_requests_account on relay_requests (account, kind, created_at);
      create index if not exists relay_requests_ip on relay_requests (ip_hash, kind, created_at);
      create table if not exists relay_txs (
        hash text primary key,
        relay_id text not null,
        sender text not null,
        nonce integer not null,
        raw text not null,
        status text not null,
        reserved_wei text not null,
        spent_wei text,
        reason text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        settled_at timestamptz
      );
      create index if not exists relay_txs_relay on relay_txs (relay_id, created_at);
      create index if not exists relay_txs_settled on relay_txs (settled_at);
      create table if not exists series_holders (
        series_id integer not null,
        account text not null,
        primary key (series_id, account)
      );
    `);
    await pg.query("insert into meta (key, value) values ('trader_login_tracking_since', to_jsonb(now())) on conflict (key) do nothing");
    return new Db(pg);
  }

  /** Only a validated API login. HTTP/WS re-login counts once per wallet / UTC day.
   * No bearer token, signature, key, IP or browser identifier is recorded. */
  async recordTraderLogin(account: string) {
    await this.pg.query(
      "insert into trader_login_days (account, day) values ($1, (now() at time zone 'UTC')::date) on conflict (account, day) do nothing",
      [account.toLowerCase()],
    );
  }

  async append(kind: string, data: unknown): Promise<number> {
    const r = await this.pg.query<{ seq: string }>("insert into log (kind, data) values ($1, $2) returning seq", [
      kind,
      JSON.stringify(data),
    ]);
    return Number(r.rows[0].seq);
  }

  async readLog(): Promise<{ seq: number; kind: string; data: any; at: Date }[]> {
    const r = await this.pg.query<{ seq: string; kind: string; data: any; at: Date }>(
      "select seq, kind, data, at from log order by seq asc",
    );
    return r.rows.map((x) => ({ seq: Number(x.seq), kind: x.kind, data: x.data, at: x.at }));
  }

  async putSubmission(s: { id: string; fillId: string; raw: string; hash: string; nonce: number; status: string }) {
    await this.pg.query(
      `insert into submissions (id, fill_id, raw, hash, nonce, status) values ($1,$2,$3,$4,$5,$6)
       on conflict (id) do update set raw = excluded.raw, hash = excluded.hash, nonce = excluded.nonce,
         status = excluded.status, updated_at = now()`,
      [s.id, s.fillId, s.raw, s.hash, s.nonce, s.status],
    );
  }

  async setSubmissionStatus(id: string, status: string, reason?: string) {
    await this.pg.query("update submissions set status = $2, reason = $3, updated_at = now() where id = $1", [
      id,
      status,
      reason ?? null,
    ]);
  }

  /** Submissions that may still land. "refused": a node that took the transaction once would not take it again. */
  async openSubmissions(): Promise<{ id: string; fill_id: string; raw: string; hash: string; nonce: number; status: string }[]> {
    const r = await this.pg.query<any>(
      "select id, fill_id, raw, hash, nonce, status from submissions where status in ('signed','broadcast','refused') order by created_at asc",
    );
    return r.rows;
  }

  /** Every submission of a fill, oldest first, with the signed bytes and nonce needed to rebroadcast. */
  async submissionsForFill(fillId: string) {
    const r = await this.pg.query<any>(
      "select id, fill_id, raw, hash, nonce, status, reason from submissions where fill_id = $1 order by created_at asc, id asc",
      [fillId],
    );
    return r.rows as { id: string; fill_id: string; raw: string; hash: string; nonce: number; status: string; reason: string | null }[];
  }

  // ------------------------------------------------------------ relayer

  async putRelayRequest(r: Omit<RelayRequestRow, "created_at" | "updated_at" | "error" | "tx_hash">) {
    await this.pg.query(
      `insert into relay_requests (id, kind, account, action_nonce, deadline, payload, ip_hash, status, reserve_wei)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [r.id, r.kind, r.account, r.action_nonce, r.deadline, JSON.stringify(r.payload), r.ip_hash, r.status, r.reserve_wei],
    );
  }

  async relayRequest(id: string): Promise<RelayRequestRow | null> {
    const r = await this.pg.query<any>("select * from relay_requests where id = $1", [id]);
    return r.rows[0] ? relayRow(r.rows[0]) : null;
  }

  /** Requests that are not finished, oldest first (restart recovery). */
  async openRelayRequests(): Promise<RelayRequestRow[]> {
    const r = await this.pg.query<any>(
      `select * from relay_requests where status not in (${RELAY_TERMINAL.map((x) => `'${x}'`).join(",")}) order by created_at asc, id asc`,
    );
    return r.rows.map(relayRow);
  }

  async setRelayStatus(id: string, status: string, f: { error?: string | null; txHash?: string | null } = {}) {
    await this.pg.query(
      `update relay_requests set status = $2, error = case when $3::boolean then $4 else error end,
         tx_hash = case when $5::boolean then $6 else tx_hash end, updated_at = now() where id = $1`,
      [id, status, f.error !== undefined, f.error ?? null, f.txHash !== undefined, f.txHash ?? null],
    );
  }

  /** How many requests of a kind an account (or an IP hash) made since `since`. */
  async countRelayRequests(kind: string, by: { account?: string; ipHash?: string }, since: Date): Promise<number> {
    const r = by.account
      ? await this.pg.query<{ n: number }>("select count(*)::int as n from relay_requests where kind = $1 and account = $2 and created_at >= $3", [kind, by.account, since.toISOString()])
      : await this.pg.query<{ n: number }>("select count(*)::int as n from relay_requests where kind = $1 and ip_hash = $2 and created_at >= $3", [kind, by.ipHash, since.toISOString()]);
    return Number(r.rows[0]?.n ?? 0);
  }

  async putRelayTx(t: { hash: string; relayId: string; sender: string; nonce: number; raw: string; status: string; reservedWei: bigint }) {
    await this.pg.query(
      `insert into relay_txs (hash, relay_id, sender, nonce, raw, status, reserved_wei) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (hash) do update set status = excluded.status, updated_at = now()`,
      [t.hash, t.relayId, t.sender, t.nonce, t.raw, t.status, t.reservedWei.toString()],
    );
  }

  async setRelayTxStatus(hash: string, status: string, f: { reason?: string; spentWei?: bigint } = {}) {
    const settled = status === "confirmed" || status === "reverted";
    await this.pg.query(
      `update relay_txs set status = $2, reason = coalesce($3, reason), spent_wei = coalesce($4, spent_wei),
         settled_at = case when $5::boolean then coalesce(settled_at, now()) else settled_at end, updated_at = now() where hash = $1`,
      [hash, status, f.reason ?? null, f.spentWei !== undefined ? f.spentWei.toString() : null, settled],
    );
  }

  /** Every transaction signed for a request, oldest first, with the bytes needed to rebroadcast. */
  async relayTxs(relayId: string): Promise<RelayTxRow[]> {
    const r = await this.pg.query<any>("select * from relay_txs where relay_id = $1 order by created_at asc, nonce asc, hash asc", [relayId]);
    return r.rows.map((x: any) => ({ ...x, nonce: Number(x.nonce) }));
  }

  /** Gas paid for relayer transactions that landed since `since`, by request kind. */
  async relaySpentSince(since: Date): Promise<{ kind: string; spent_wei: string }[]> {
    const r = await this.pg.query<any>(
      `select q.kind, t.spent_wei from relay_txs t join relay_requests q on q.id = t.relay_id
       where t.settled_at >= $1 and t.spent_wei is not null`,
      [since.toISOString()],
    );
    return r.rows;
  }

  /** The most recent landed relayer transaction of a kind: its cost guides the next reservation. */
  async lastRelaySpent(kind: string): Promise<bigint | null> {
    const r = await this.pg.query<any>(
      `select t.spent_wei from relay_txs t join relay_requests q on q.id = t.relay_id
       where q.kind = $1 and t.spent_wei is not null order by t.settled_at desc limit 1`,
      [kind],
    );
    return r.rows[0] ? BigInt(r.rows[0].spent_wei) : null;
  }

  /** Record traders of a series; a pair already recorded is left as it is. */
  async addHolders(rows: { seriesId: number; account: string }[]) {
    const uniq = new Map<string, { seriesId: number; account: string }>();
    for (const r of rows) {
      const account = r.account.toLowerCase();
      uniq.set(`${r.seriesId}:${account}`, { seriesId: r.seriesId, account });
    }
    if (uniq.size === 0) return;
    const values: unknown[] = [];
    const tuples = [...uniq.values()].map((r, i) => {
      values.push(r.seriesId, r.account);
      return `($${2 * i + 1}, $${2 * i + 2})`;
    });
    await this.pg.query(`insert into series_holders (series_id, account) values ${tuples.join(", ")} on conflict do nothing`, values);
  }

  async allHolders(): Promise<{ seriesId: number; account: string }[]> {
    const r = await this.pg.query<{ series_id: number; account: string }>("select series_id, account from series_holders");
    return r.rows.map((x) => ({ seriesId: Number(x.series_id), account: x.account }));
  }

  async holdersOf(seriesId: number): Promise<string[]> {
    const r = await this.pg.query<{ account: string }>("select account from series_holders where series_id = $1 order by account", [seriesId]);
    return r.rows.map((x) => x.account);
  }

  async getMeta<T>(key: string): Promise<T | null> {
    const r = await this.pg.query<{ value: T }>("select value from meta where key = $1", [key]);
    return r.rows[0]?.value ?? null;
  }

  async setMeta(key: string, value: unknown) {
    await this.pg.query(
      "insert into meta (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value",
      [key, JSON.stringify(value)],
    );
  }

  async close() {
    await this.pg.close();
  }
}

/** Request states after which nothing more is sent for it. */
export const RELAY_TERMINAL = ["confirmed", "reverted", "superseded", "expired", "failed"] as const;

export interface RelayRequestRow {
  id: string;
  kind: "grant" | "revoke";
  account: string;
  action_nonce: string;
  deadline: number;
  payload: any;
  ip_hash: string | null;
  status: string;
  error: string | null;
  tx_hash: string | null;
  reserve_wei: string;
  created_at: Date;
  updated_at: Date;
}

export interface RelayTxRow {
  hash: string;
  relay_id: string;
  sender: string;
  nonce: number;
  raw: string;
  status: string;
  reserved_wei: string;
  spent_wei: string | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
  settled_at: Date | null;
}

function relayRow(x: any): RelayRequestRow {
  return { ...x, deadline: Number(x.deadline) };
}
