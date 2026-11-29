import { mkdirSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";

/**
 * The matcher's own database (PGlite locally). Never the production database.
 *
 *   log          append-only, strictly increasing seq; every book event
 *   submissions  signed raw transactions, written before they are broadcast
 *   meta         cursors and small settings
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
    `);
    return new Db(pg);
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

  async openSubmissions(): Promise<{ id: string; fill_id: string; raw: string; hash: string; nonce: number; status: string }[]> {
    const r = await this.pg.query<any>(
      "select id, fill_id, raw, hash, nonce, status from submissions where status in ('signed','broadcast') order by created_at asc",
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
