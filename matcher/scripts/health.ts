/**
 * Post-deploy health check for the preview. Read-only: it calls public API
 * methods, opens one WebSocket, reads the chain and loads the terminal page.
 * It needs no key and prints nothing secret.
 *
 *   MATCHER_URL=https://… [TRADER_URL=https://…] [RPC_URL=…] node matcher/scripts/health.ts [--json]
 *
 * Every check states what it saw. Every check is required, as in the runbook
 * ("every line must be PASS"): a WARN, a SKIP (for example TRADER_URL not
 * given) or a check that could not run is not met, and the exit code is 1.
 */
import { createPublicClient, formatEther, http, type Address } from "viem";

import { CHAIN_ID } from "../shared/orders.ts";
import { giwa } from "../src/chain.ts";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const matcherUrl = (process.env.MATCHER_URL ?? "").replace(/\/$/, "");
const traderUrl = (process.env.TRADER_URL ?? "").replace(/\/$/, "");
const rpcUrl = process.env.RPC_URL || "https://sepolia-rpc.giwa.io";
if (!matcherUrl) {
  console.error("MATCHER_URL is required");
  process.exit(2);
}

type Level = "PASS" | "WARN" | "FAIL" | "SKIP";
const results: { check: string; level: Level; detail: string }[] = [];
const origin = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return "(invalid URL)";
  }
};
/** Every URL in a printed line becomes its origin: no path, query or credentials. */
const hideQuery = (t: string) =>
  t.replace(/\b(https?|wss?):\/\/[^\s"'<>)]+/g, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return "(url)";
    }
  });
const REQUIRED = ["health", "feeds", "submitter", "keeper", "series", "book", "websocket", "dev hooks", "chain", "filler gas", "keeper gas", "relayer gas", "trader"];
function report(check: string, level: Level, detail: string) {
  results.push({ check, level, detail: hideQuery(detail) });
  if (!asJson) console.log(`[${level}] ${check.padEnd(14)} ${hideQuery(detail)}`);
}
function why(err: unknown): string {
  const e = err as any;
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError") return "timed out";
  if (code) return `network error ${code}`;
  return String(e?.shortMessage ?? e?.message ?? e).split("\n")[0].slice(0, 200);
}
const now = () => Math.floor(Date.now() / 1000);

async function rpc(method: string, params: unknown = {}) {
  const r = await fetch(matcherUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(8_000),
  });
  return (await r.json()) as any;
}

/** A fill, or a relayed request, without a verdict for longer than this blocks everything behind it. */
const STUCK_AFTER_S = 300;
/** A series settles within seconds of its expiry; its fallback tick is 5 minutes after it. */
const UNFINALIZED_AFTER_S = 600;
/** Settling the holders of a finalized series: minutes at most. */
const SETTLING_AFTER_S = 1_800;

// ----------------------------------------------------------------- matcher

let status: any = null;
try {
  const r = await fetch(`${matcherUrl}/health`, { signal: AbortSignal.timeout(8_000) });
  status = await r.json();
  if (r.status !== 200 || !status.ok) report("health", "FAIL", `HTTP ${r.status}${status.down?.length ? ` · down: ${status.down.join(", ")}` : ""}`);
  else if (status.local) report("health", "FAIL", "the matcher runs against a local chain (local: true)");
  else report("health", "PASS", `${origin(matcherUrl)} · clearing ${status.clearing} · filler ${status.filler}`);
} catch (err) {
  report("health", "FAIL", `${origin(matcherUrl)}/health: ${why(err)}`);
}

if (status) {
  const idx = status.index;
  const idxAge = idx ? now() - Number(idx.time) : null;
  const ivAge = status.iv_fetched_at ? now() - Number(status.iv_fetched_at) : null;
  // IV refreshes every 60 s and a mark stays valid for 300 s of IV age.
  const idxOk = status.index_source === "pyth" && idxAge != null && idxAge <= 10;
  const ivLevel: Level = ivAge == null || ivAge > 300 ? "FAIL" : ivAge > 120 ? "WARN" : "PASS";
  report(
    "feeds",
    !idxOk || ivLevel === "FAIL" ? "FAIL" : status.feed_error || ivLevel === "WARN" ? "WARN" : "PASS",
    `index ${status.index_source} ${idx ? Number(idx.value).toFixed(2) : "none"} · ${idxAge ?? "?"} s old (limit 10) · IV fetched ${ivAge ?? "never"} s ago (refresh 60)` +
      (status.feed_error ? ` · last error: ${String(status.feed_error).split("\n")[0].slice(0, 160)}` : ""),
  );
  const stuck = Object.keys(status.stuck ?? {});
  // One transaction at a time: an old fill holds up every later one, also when the
  // node keeps answering that it knows its transaction and nothing is "stuck".
  const oldest = Number(status.oldest_fill_age_s ?? 0);
  report(
    "submitter",
    status.recovering || stuck.length || oldest > STUCK_AFTER_S ? "FAIL" : status.queue > 5 ? "WARN" : "PASS",
    `queue ${status.queue} · in flight ${status.in_flight ?? 0} · recovering ${status.recovering} · stuck ${stuck.length ? stuck.join(", ") : "none"}` +
      (oldest > 0 ? ` · oldest fill without a result ${oldest} s (fail above ${STUCK_AFTER_S})` : ""),
  );
  const k = status.keeper;
  if (!k) report("keeper", "FAIL", "no keeper (KEEPER_PRIVATE_KEY and PROOF_SOURCE=hermes)");
  else {
    const over = (ages: Record<string, number> | undefined, limit: number) => Object.entries(ages ?? {}).filter(([, s]) => Number(s) > limit);
    const unfinalized = over(k.unfinalized, UNFINALIZED_AFTER_S);
    const settling = over(k.settling_age_s, SETTLING_AFTER_S);
    const notes = [
      ...unfinalized.map(([id, s]) => `series ${id} not finalized ${s} s after its expiry (fail above ${UNFINALIZED_AFTER_S})`),
      ...settling.map(([id, s]) => `series ${id} still settling its holders after ${s} s`),
      k.last_error ? `last error: ${String(k.last_error).split("\n")[0].slice(0, 160)}` : null,
    ].filter(Boolean);
    report(
      "keeper",
      k.proof_source !== "hermes" || unfinalized.length ? "FAIL" : settling.length || k.last_error ? "WARN" : "PASS",
      `${k.address} · proofs from ${k.proof_source}${notes.length ? ` · ${notes.join(" · ")}` : ""}`,
    );
  }
}

// Series, marks and the book.
let firstLive: string | null = null;
try {
  const all = ((await rpc("public/get_all_instruments")).result ?? []) as any[];
  const open = all.filter((i) => i.state === "open" && now() < i.cutoff);
  const bad: string[] = [];
  let quoted = 0;
  // Series whose bids and asks each include depth the matcher marks as the team maker's.
  let labelled = 0;
  // A level without a team_lots number: the matcher has no team maker set (or is older).
  let unknown = false;
  const team = (side: any[] | undefined) => (side ?? []).some((l) => typeof l.team_lots === "number" && l.team_lots > 0);
  for (const inst of open) {
    const t = (await rpc("public/get_ticker", { instrument_name: inst.instrument_name })).result;
    const fine = t?.mark_status === "ok" && String(t.iv_source).startsWith("deribit_") && t.index_source === "pyth";
    if (!fine) bad.push(`${inst.instrument_name} (${t?.mark_status}, ${t?.iv_source}, ${t?.index_source})`);
    else firstLive ??= inst.instrument_name;
    const book = (await rpc("public/get_order_book", { instrument_name: inst.instrument_name })).result;
    if (book?.bids?.length && book?.asks?.length) quoted++;
    if (team(book?.bids) && team(book?.asks)) labelled++;
    if ([...(book?.bids ?? []), ...(book?.asks ?? [])].some((l: any) => typeof l.team_lots !== "number")) unknown = true;
  }
  // The matcher's own list says so too, whatever its keeper reports (or an older one does not).
  const late = all.filter((i) => i.state === "open" && now() > i.expiry + UNFINALIZED_AFTER_S);
  if (late.length) report("series", "FAIL", `expired and not finalized: ${late.slice(0, 4).map((i) => `${i.instrument_name} (${now() - i.expiry} s)`).join("; ")}${late.length > 4 ? ` and ${late.length - 4} more` : ""}`);
  else if (!open.length) report("series", "FAIL", "no open series before its cut-off");
  else report("series", bad.length === open.length ? "FAIL" : bad.length ? "WARN" : "PASS", `${open.length} open · ${open.length - bad.length} with a valid Pyth/Deribit mark${bad.length ? ` · not valid: ${bad.slice(0, 4).join("; ")}` : ""}`);
  if (open.length) {
    const state = !quoted ? "FAIL" : !labelled ? "WARN" : "PASS";
    const note = labelled
      ? ` · team maker depth labelled on ${labelled}`
      : unknown
        ? " · team maker not identified: TEAM_MAKER_ADDRESS is not set on the matcher (or the matcher is older)"
        : " · none of the depth is TEAM_MAKER_ADDRESS's: it must be the maker's main account, not its session key";
    report("book", state, `${quoted} of ${open.length} open series have both bids and asks${note}`);
  }
} catch (err) {
  report("series", "FAIL", why(err));
}

// The WebSocket through the proxy.
try {
  const ws = new WebSocket(matcherUrl.replace(/^http/, "ws") + "/ws");
  const got = await new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no snapshot within 5 s")), 5_000);
    ws.onerror = () => reject(new Error("WebSocket error (is the upgrade passed on /ws?)"));
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "public/subscribe", params: { channels: [firstLive ? `orderbook.${firstLive}` : "instruments"] } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method === "subscription" || (m.id === 1 && !firstLive)) {
        clearTimeout(timer);
        resolve(m);
      }
    };
  });
  ws.close();
  report("websocket", "PASS", `${origin(matcherUrl.replace(/^http/, "ws"))}/ws · ${got.params?.channel ?? "subscribed"}${got.params?.data?.publish_id != null ? ` · publish_id ${got.params.data.publish_id}` : ""}`);
} catch (err) {
  report("websocket", "FAIL", why(err));
}

// Test hooks must be closed on the preview.
try {
  const r = await rpc("dev/set_feed", { index: 1 });
  report("dev hooks", r.error ? "PASS" : "FAIL", r.error ? `refused (${r.error.message})` : "dev/set_feed answered: this is a local configuration");
} catch (err) {
  report("dev hooks", "WARN", why(err));
}

// ------------------------------------------------------------------- chain

// Zero-ETH participation needs the relayer, both of its keys funded, and both
// queues moving: recovering or a last error warns, a request in flight on one
// key for more than STUCK_AFTER_S fails.
const relayer = status?.relayer;
if (status && !relayer?.enabled) report("relayer gas", "FAIL", "relayer disabled (RELAYER_JOIN_PRIVATE_KEY and RELAYER_REVOKE_PRIVATE_KEY): zero-ETH join and sponsored revoke are off");

if (status) {
  try {
    const chain = { ...giwa, rpcUrls: { default: { http: [rpcUrl] } } } as const;
    const pub = createPublicClient({ chain: chain as any, transport: http(rpcUrl, { retryCount: 1, timeout: 8_000 }) });
    const id = await pub.getChainId();
    const head = await pub.getBlockNumber();
    const code = status.clearing ? await pub.getCode({ address: status.clearing as Address }) : undefined;
    const lag = status.indexer_cursor ? Number(head) - Number(status.indexer_cursor) : null;
    report(
      "chain",
      id !== CHAIN_ID || !code || code === "0x" ? "FAIL" : lag != null && lag > 100 ? "WARN" : "PASS",
      `chain ${id} · clearing ${code && code !== "0x" ? "has code" : "has NO code"} · indexer ${lag ?? "?"} blocks behind`,
    );
    for (const [label, address] of [
      ["filler gas", status.filler],
      ["keeper gas", status.keeper?.address],
    ] as const) {
      if (!address) continue; // reported as not run below
      try {
        const bal = await pub.getBalance({ address: address as Address });
        // Measured on GIWA Sepolia (30 Nov 2026): a fill costs about 0.000008 ETH and a
        // settlement record about 0.000005 ETH, L1 data fee included. 0.001 ETH is
        // about 120 fills, 0.002 about 250.
        report(label, bal < 2n * 10n ** 15n ? (bal < 10n ** 15n ? "FAIL" : "WARN") : "PASS", `${address} · ${formatEther(bal)} ETH (warn below 0.002, fail below 0.001)`);
      } catch (err) {
        report(label, "FAIL", `${address}: ${why(err)}`);
      }
    }
    if (relayer?.enabled && relayer.join_sender && relayer.revoke_sender) {
      try {
        const keys = [
          ["join", relayer.join_sender],
          ["revoke", relayer.revoke_sender],
        ] as const;
        const bals = await Promise.all(keys.map(([, a]) => pub.getBalance({ address: a as Address })));
        const low = bals.reduce((m, b) => (b < m ? b : m));
        // A request in flight on one key for over 5 minutes is stuck: every later
        // request of that kind (for the revoke key, every sponsored revoke) waits behind it.
        const ages = relayer.in_flight_age_s ?? {};
        const stuck = keys.filter(([k]) => Number(ages[k] ?? 0) > STUCK_AFTER_S).map(([k]) => `${k} request in flight for ${ages[k]} s (fail above ${STUCK_AFTER_S})`);
        // A sponsored grant costs about as much as a fill (one storage-heavy call plus
        // the L1 data fee), so the same thresholds apply to each key.
        const level: Level =
          low < 10n ** 15n || stuck.length ? "FAIL" : low < 2n * 10n ** 15n || relayer.recovering || relayer.last_error ? "WARN" : "PASS";
        const queued = keys.filter(([k]) => Number(relayer.queue?.[k] ?? 0) > 0).map(([k]) => `${k} queue ${relayer.queue[k]} (oldest ${relayer.oldest_queued_age_s?.[k] ?? "?"} s)`);
        const extra = [
          ...stuck,
          ...queued,
          relayer.recovering ? "recovering" : null,
          relayer.last_error ? `last error: ${String(relayer.last_error).split("\n")[0].slice(0, 120)}` : null,
          relayer.budget ? `budget ${relayer.budget.used_eth} of ${relayer.budget.total_eth} ETH used today` : null,
        ].filter(Boolean);
        report(
          "relayer gas",
          level,
          keys.map(([k, a], i) => `${k} ${a} ${formatEther(bals[i])} ETH`).join(" · ") + ` (warn below 0.002, fail below 0.001)${extra.length ? ` · ${extra.join(" · ")}` : ""}`,
        );
      } catch (err) {
        report("relayer gas", "FAIL", why(err));
      }
    }
  } catch (err) {
    report("chain", "FAIL", `${origin(rpcUrl)}: ${why(err)}`);
  }
}

// ------------------------------------------------------------------ trader

if (!traderUrl) report("trader", "SKIP", "TRADER_URL not set: the terminal was not checked");
else {
  try {
    const r = await fetch(traderUrl, { signal: AbortSignal.timeout(10_000) });
    const html = await r.text();
    if (r.status !== 200 || !html.includes("Writ Trader")) report("trader", "FAIL", `HTTP ${r.status}${html.includes("Writ Trader") ? "" : " · not the terminal page"}`);
    else {
      // The matcher URL and the local flag are baked into the bundle at build time.
      const chunks = [...html.matchAll(/src="([^"]*\/_next\/static\/chunks\/[^"]+\.js)"/g)].map((m) => new URL(m[1], traderUrl).toString()).slice(0, 25);
      let bundle = "";
      for (const c of chunks) bundle += await (await fetch(c, { signal: AbortSignal.timeout(10_000) })).text();
      const pointsAtMatcher = bundle.includes(origin(matcherUrl));
      const pointsAtLocal = /127\.0\.0\.1:8790|localhost:8790/.test(bundle);
      report(
        "trader",
        pointsAtLocal ? "FAIL" : pointsAtMatcher ? "PASS" : "WARN",
        `${origin(traderUrl)} · ${chunks.length} scripts · ` +
          (pointsAtLocal ? "built with a local matcher URL" : pointsAtMatcher ? `built for ${origin(matcherUrl)}` : `matcher URL ${origin(matcherUrl)} not found in the bundle`),
      );
    }
  } catch (err) {
    report("trader", "FAIL", `${origin(traderUrl)}: ${why(err)}`);
  }
}

// A check that never ran (the matcher did not answer, no keeper address) is not met.
for (const name of REQUIRED) if (!results.some((r) => r.check === name)) report(name, "FAIL", "not run: an earlier check failed");
const unmet = results.filter((r) => r.level !== "PASS");
if (asJson) console.log(JSON.stringify({ at: new Date().toISOString(), healthy: !unmet.length, unmet: unmet.map((r) => `${r.check} ${r.level}`), results }, null, 2));
else
  console.log(
    unmet.length
      ? `\n${results.length - unmet.length} of ${results.length} checks PASS · not met: ${unmet.map((r) => `${r.check} ${r.level}`).join(", ")}.\nResult: NOT HEALTHY (exit 1).`
      : `\nAll ${results.length} checks PASS.\nResult: healthy (exit 0).`,
  );
process.exit(unmet.length ? 1 : 0);
