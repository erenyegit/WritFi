// One app process for admission-store.test.mjs: connects to the Postgres in
// HOLDS_URL (schema HOLDS_SCHEMA), waits until HOLDS_START (ms), then asks for
// every quote in HOLDS_ASKS at once, as concurrent requests to one app process
// do, and prints what was admitted and refused as JSON.
import postgres from "postgres";

import { AdmissionRefused, admitShared, migrateHolds } from "../../lib/desk/admission.ts";

const env = process.env;
const sql = postgres(env.HOLDS_URL, { max: 4, onnotice: () => {}, prepare: false, connection: { search_path: env.HOLDS_SCHEMA } });
const run = (conn) => (text, params = []) => conn.unsafe(text, params);
const db = { query: run(sql), tx: (fn) => sql.begin((t) => fn(run(t))) };

const id = Number(env.HOLDS_ID ?? 0);
const asks = (env.HOLDS_ASKS ?? "150,170,190,210,230,250,270,290").split(",").map(Number);
const nowS = Math.floor(Number(env.HOLDS_START) / 1000);
const view = {
  at: nowS,
  makerUsdcFree: 1_000_000_000_000n,
  makerBtcFree: 100_000_000_00n,
  writerOpen: 0,
  writerOpenNotional: 0n,
  used: new Set(),
};
const limits = { floorUsdc: 250_000_000n, floorBtc: 5_000_000n, walletCapUsdc: 2_000_000_000n };
let n = 0n;
const nonce = () => BigInt(id) * 1_000_000n + ++n;

await migrateHolds(db);
await new Promise((r) => setTimeout(r, Math.max(0, Number(env.HOLDS_START) - Date.now())));
const out = { admitted: [], refused: [], errors: [] };
await Promise.all(
  asks.map(async (usdc, i) => {
    const notional = BigInt(usdc) * 1_000_000n;
    try {
      const a = await admitShared(
        db,
        { writer: env.HOLDS_WRITER, maker: "0x" + "9".repeat(40), ticket: `p${id}-${i}`, btc: 10_000n, usdc: 1_000_000n, deadline: nowS + 60, notional },
        view,
        limits,
        Date.now(),
        nonce,
      );
      out.admitted.push({ id: a.id, notional: notional.toString() });
    } catch (err) {
      if (err instanceof AdmissionRefused) out.refused.push(err.reason);
      else out.errors.push(String(err));
    }
  }),
);
await sql.end();
process.stdout.write(JSON.stringify(out));
