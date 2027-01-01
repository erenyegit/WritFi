/**
 * The team's own wallets: test wallets and the desk's. It is a label, not a
 * sanction: they are no users, so the weekly path gives them nothing and counts
 * them nowhere, in no limit, list, invite or total.
 *
 * Like a hold (wpHold.ts) the label lives in the database: an operator runs the
 * reviewed SQL, which keeps the wallets in its own table and adds
 * `writ_is_team_wallet(address)`. Until that function exists nobody has the label.
 */
type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

const TEAM_FN = "public.writ_is_team_wallet(text)";

/** A SQL condition on a lowercase address column: one of the team's. null while there is no label. `column` is never user input. */
export async function teamFilter(q: Q, column: string): Promise<string | null> {
  const [fn] = await q<{ ok: boolean }>(`select to_regprocedure($1) is not null as ok`, [TEAM_FN]);
  return fn?.ok ? `coalesce(public.writ_is_team_wallet(${column}), false)` : null;
}

/** Those of `addresses` (lowercase) that are the team's, read on the caller's connection. */
export async function teamAmong(q: Q, addresses: readonly string[]): Promise<Set<string>> {
  const team = await teamFilter(q, "a");
  if (!team || !addresses.length) return new Set();
  return new Set((await q<{ a: string }>(`select a from unnest($1::text[]) as a where ${team}`, [addresses])).map((r) => r.a));
}
