/**
 * Wallets whose Writ Points are held at their current balance after a review.
 *
 * The hold lives in the database, not here: an operator runs the reviewed SQL,
 * which keeps the wallets and their earlier balances in its own table and adds
 * `writ_wp_held_20261218(address)`. Until that function exists nothing is held,
 * so this code can ship before the SQL runs (and must: a database trigger then
 * refuses any WP change for a held wallet, which would fail the whole write).
 *
 * A held wallet keeps its account, its positions and everything on Earn and the
 * Trader; it only earns no WP, from any step, position, gift or referral.
 */

type Q = <T extends Record<string, unknown> = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

const HOLD_FN = "public.writ_wp_held_20261218(text)";

/** True when `address` (any case) is held. Runs on the caller's connection, so inside its transaction. */
export async function wpHeld(q: Q, address: string): Promise<boolean> {
  const [fn] = await q<{ ok: boolean }>(`select to_regprocedure($1) is not null as ok`, [HOLD_FN]);
  if (!fn?.ok) return false;
  const [row] = await q<{ held: boolean }>(`select public.writ_wp_held_20261218($1) as held`, [address.toLowerCase()]);
  return row?.held === true;
}

/** A SQL condition on a lowercase address column: not held. `column` is never user input. */
export async function heldFilter(q: Q, column: string): Promise<string> {
  const [fn] = await q<{ ok: boolean }>(`select to_regprocedure($1) is not null as ok`, [HOLD_FN]);
  return fn?.ok ? `not public.writ_wp_held_20261218(${column})` : "true";
}
