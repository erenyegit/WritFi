/** Operator report only: validated logins since installation, accepted orders,
 * and confirmed positive-lot fills. UTC-day retention means fills on >=2 days.
 * Existing trading records are usable; absent historical login records are not zero. */
import type { Db } from "./db.ts";

export type LogRow = { seq: number; kind: string; data: any; at: Date | string };
export type WalletRow = { account: string; first_login: string | null; first_order: string | null; first_fill: string | null; trade_days: string[] };
export type Funnel = { as_of: string; login_tracking_since: string; rows: WalletRow[]; log_seq: number };
const address = /^0x[0-9a-f]{40}$/i;
const iso = (x: string | Date) => new Date(x).toISOString();

/** Do not trust X-Forwarded-For. No CORS headers are sent for this endpoint. */
export function localReportAllowed(method: string | undefined, peer: string | undefined, h: Record<string, string | string[] | undefined>) {
  return method === "GET" && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer ?? "") &&
    h.origin === undefined && h["x-forwarded-for"] === undefined && h.forwarded === undefined &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$/i.test(String(h.host ?? "")) && h["x-writ-local-report"] === "1";
}

export function buildTraderFunnel(log: LogRow[], logins: { account: string; first_login: string | Date }[], since: string, asOf: string): Funnel {
  const wallets = new Map<string, WalletRow>();
  const wallet = (account: string) => {
    const a = account.toLowerCase();
    if (!address.test(a)) throw new Error("Invalid wallet in report input");
    if (!wallets.has(a)) wallets.set(a, { account: a, first_login: null, first_order: null, first_fill: null, trade_days: [] });
    return wallets.get(a)!;
  };
  for (const r of logins) wallet(r.account).first_login = iso(r.first_login);
  const orders = new Map<string, string>();
  const fills = new Map<string, { taker: string; legs: any[] }>();
  const confirmed = new Set<string>();
  let logSeq = 0;
  for (const r of [...log].sort((a, b) => a.seq - b.seq)) {
    logSeq = Math.max(logSeq, r.seq);
    const d = r.data;
    if (r.kind === "order_accepted") {
      const a = d.order.account.toLowerCase();
      orders.set(`${a}:${d.order.nonce}`, a);
      const w = wallet(a);
      w.first_order ??= iso(r.at);
    } else if (r.kind === "fill_matched") {
      fills.set(d.id, { taker: d.takerId.toLowerCase(), legs: d.legs });
    } else if (r.kind === "fill_amended") {
      const f = fills.get(d.id);
      if (f) f.legs = f.legs.filter(l => d.keep.includes(l.makerId));
    } else if (r.kind === "fill_confirmed" && !confirmed.has(d.id)) {
      const f = fills.get(d.id);
      if (!f) throw new Error("Confirmed fill missing its match record");
      confirmed.add(d.id);
      const actual = Array.isArray(d.actual) ? new Map<string, bigint>(d.actual.map((x: any) => [x.makerId.toLowerCase(), BigInt(x.lots)])) : null;
      for (const leg of f.legs) {
        if ((actual ? actual.get(leg.makerId.toLowerCase()) ?? 0n : BigInt(leg.lots)) <= 0n) continue;
        for (const id of [f.taker, leg.makerId.toLowerCase()]) {
          const a = orders.get(id);
          if (!a) throw new Error("Filled order missing its accepted record");
          const w = wallet(a), at = iso(r.at), day = at.slice(0, 10);
          w.first_fill ??= at;
          if (!w.trade_days.includes(day)) w.trade_days.push(day);
        }
      }
    }
  }
  return { as_of: asOf, login_tracking_since: since, log_seq: logSeq, rows: [...wallets.values()].sort((a,b)=>a.account.localeCompare(b.account)) };
}

/** One read-only database transaction. Never open the live PGlite data directory
 * from another process; this runs inside the existing matcher's connection. */
export async function readTraderFunnel(db: Db): Promise<Funnel> {
  return db.pg.transaction(async tx => {
    await tx.exec("SET TRANSACTION READ ONLY");
    const meta = await tx.query<{ since: string; at: string }>("select value #>> '{}' as since, now()::text as at from meta where key = 'trader_login_tracking_since'");
    const logins = await tx.query<{ account: string; first_login: Date }>("select account, min(first_login_at) as first_login from trader_login_days group by account");
    // No signatures, tokens, relay payloads, IP hashes or signed transactions.
    const logs = await tx.query<LogRow>(`select seq::int, kind, at, case
      when kind = 'order_accepted' then jsonb_build_object('order', jsonb_build_object('account', data->'order'->>'account', 'nonce', data->'order'->>'nonce'))
      when kind = 'fill_matched' then data - 'sig'
      else data end as data from log
      where kind in ('order_accepted','fill_matched','fill_amended','fill_confirmed') order by seq`);
    if (!meta.rows[0]) throw new Error("Login tracking metadata is missing");
    return buildTraderFunnel(logs.rows, logins.rows, iso(meta.rows[0].since), iso(meta.rows[0].at));
  });
}

export type Category = "external" | "team" | "bot" | "test" | "unclassified";
export function classifyFunnel(report: Funnel, lists: unknown, teamMaker?: string | null) {
  if (!lists || typeof lists !== "object" || Array.isArray(lists)) throw new Error("Classes must be a JSON object");
  const classes = new Map<string, Category>();
  for (const [category, values] of Object.entries(lists)) {
    if (!["external", "team", "bot", "test"].includes(category) || !Array.isArray(values)) throw new Error("Invalid wallet class");
    for (const value of values) {
      if (typeof value !== "string" || !address.test(value)) throw new Error("Invalid class address");
      const a = value.toLowerCase(), prev = classes.get(a);
      if (prev && prev !== category) throw new Error("Wallet belongs to conflicting classes");
      classes.set(a, category as Category);
    }
  }
  if (teamMaker) {
    const a = teamMaker.toLowerCase(), prev = classes.get(a);
    if (!address.test(a) || (prev && prev !== "bot")) throw new Error("Team maker must be classified as bot");
    classes.set(a, "bot");
  }
  const rows = report.rows.map(r => ({ ...r, category: classes.get(r.account) ?? "unclassified" as Category }));
  const summary = (["external", "team", "bot", "test", "unclassified"] as Category[]).map(category => {
    const rs = rows.filter(r=>r.category===category);
    return { category, wallets: rs.length, logged_in_observed: rs.filter(r=>r.first_login).length, first_order: rs.filter(r=>r.first_order).length, first_fill: rs.filter(r=>r.first_fill).length, traded_on_another_utc_day: rs.filter(r=>r.trade_days.length>=2).length };
  });
  return { ...report, rows, summary };
}

export function funnelCsv(report: ReturnType<typeof classifyFunnel>) {
  const cell = (v: unknown) => `"${String(v ?? "").replaceAll('"','""')}"`;
  return [["account","category","first_login_observed_utc","first_accepted_order_utc","first_confirmed_fill_utc","trade_days_utc","returned_on_another_day","login_tracking_since_utc","as_of_utc"],
    ...report.rows.map(r=>[r.account,r.category,r.first_login,r.first_order,r.first_fill,r.trade_days.join(";"),r.trade_days.length>=2,report.login_tracking_since,report.as_of])].map(r=>r.map(cell).join(",")).join("\n")+"\n";
}
