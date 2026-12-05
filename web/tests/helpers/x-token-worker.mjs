// One server process asking for the wallet's X sign-in, as two app servers (or
// two dev reloads) would: used by x-tokens.test.mjs on a real Postgres. Prints
// the access token it got, or null. Not a test by itself.
import postgres from "postgres";

import { xAccessFor, XTokenGone } from "../../lib/early/xtokens.ts";

const { DB_URL, SCHEMA, KEY_HEX, REFRESH_URL, ADDRESS, X_ID, START_AT } = process.env;
const sql = postgres(DB_URL, { max: 2, prepare: false, onnotice: () => {}, connection: { search_path: SCHEMA } });
const run = (c) => (text, params = []) => c.unsafe(text, params);
const tx = (fn) => sql.begin((t) => fn(run(t)));

async function refresh(token) {
  const res = await fetch(REFRESH_URL, { method: "POST", body: token });
  if (res.status === 400) throw new XTokenGone("refused");
  const t = await res.json();
  return { access: t.access, refresh: t.refresh, expiresAt: new Date(Date.now() + 7200_000) };
}

// All the workers start together, so their transactions overlap.
await new Promise((r) => setTimeout(r, Math.max(0, Number(START_AT) - Date.now())));
try {
  const got = await xAccessFor(tx, Buffer.from(KEY_HEX, "hex"), ADDRESS, X_ID, refresh);
  console.log(JSON.stringify({ got }));
} finally {
  await sql.end();
}
