// A read-only page of what the test wallets are doing: each wallet's balances
// and open positions, every position with its transaction links and how it
// ended, and every failure with its reason. /status.json is the same as data.
// It shows no key and changes nothing. Bound to this machine unless told
// otherwise; anywhere else it needs TESTBOTS_STATUS_TOKEN.
import http from "node:http";

import { addressUrl, txUrl } from "./chain.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
const tx = (h) => (h ? link(txUrl(h), short(h)) : "");
const usd = (v) => (v == null ? "" : `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
const ago = (iso, now) => {
  if (!iso) return "";
  const s = Math.round((now - Date.parse(iso)) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
const until = (unix, now) => {
  const s = Math.round(unix - now / 1000);
  return s > 0 ? `in ${Math.round(s / 60)}m` : `${Math.round(-s / 60)}m ago`;
};
const time = (unix) => new Date(unix * 1000).toISOString().slice(11, 16) + " UTC";

function page(snap) {
  const now = Date.now();
  const w = snap.wallets
    .map(
      (b) => `<tr>
  <td>${link(addressUrl(b.address), short(b.address))}</td><td>${esc(b.profile)}</td>
  <td class="n">${esc(b.eth)}</td><td class="n">${esc(b.usdc)}</td><td class="n">${esc(b.btc)}</td><td class="n">${b.points == null ? "" : esc(b.points)}</td>
  <td class="n">${b.open.length}/${b.slots}${b.serverMaxOpen != null && b.serverMaxOpen < b.slots ? ` <span class="warn">(server ${b.serverMaxOpen})</span>` : ""}</td>
  <td>${esc(b.state)}${b.pending ? ` · pending ${tx(b.pending)}` : ""}</td>
  <td class="muted">${esc(b.lastError ?? "")}</td></tr>`,
    )
    .join("");
  const p = snap.positions
    .map((r) => {
      const leg = r.isPut ? "put" : "call";
      const state =
        r.state === "settled"
          ? `<span class="${r.assigned ? "warn" : "ok"}">${esc(r.outcome ?? "settled")}</span>`
          : r.expiry * 1000 < now
            ? `<span class="warn">expired, waiting for the keeper</span>`
            : `open, expires ${until(r.expiry, now)}`;
      return `<tr>
  <td class="n">#${esc(r.id)}</td><td>${link(addressUrl(r.wallet), short(r.wallet))}</td><td>${leg}</td>
  <td class="n">${usd(r.strikeUsd)}</td><td class="n">${esc(r.qtyBtc)}</td><td class="n">${esc(r.premiumUsdc ?? "")}</td>
  <td class="n">${time(r.expiry)}</td><td>${tx(r.openTx)}</td><td>${tx(r.settleTx)}</td><td>${state}</td></tr>`;
    })
    .join("");
  const e = snap.errors
    .map(
      (x) => `<tr><td class="muted">${ago(x.t, now)}</td><td>${link(addressUrl(x.wallet), short(x.wallet))}</td>
  <td>${esc(x.step)}</td><td>${esc(x.reason)}</td><td>${tx(x.tx)}</td></tr>`,
    )
    .join("");
  const t = snap.totals;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>Writ test wallets</title><style>
:root{--bg:#f6f7fb;--sheet:#fff;--ink:#141a33;--muted:#6b7190;--line:#e2e5f0;--brand:#243eb0;--ok:#108262;--warn:#9a4bd0}
@media (prefers-color-scheme:dark){:root{--bg:#0e1020;--sheet:#161a2e;--ink:#e8eaf6;--muted:#9096b8;--line:#272c48;--brand:#8ca5f5;--ok:#62c8a0;--warn:#c9a2f2}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 48px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
.muted{color:var(--muted)}.ok{color:var(--ok)}.warn{color:var(--warn)}.n{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;white-space:nowrap}
.sheet{background:var(--sheet);border:1px solid var(--line);border-radius:10px;overflow-x:auto}
table{border-collapse:collapse;width:100%;min-width:720px}th,td{padding:7px 10px;border-top:1px solid var(--line);text-align:left;vertical-align:top}
th{border-top:0;font:500 11px ui-monospace,Menlo,monospace;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
a{color:var(--brand);text-decoration:none}a:hover{text-decoration:underline}
.stats{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.stat{background:var(--sheet);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.stat b{display:block;font:600 18px ui-monospace,Menlo,monospace}
</style></head><body><main>
<h1>Writ test wallets</h1>
<div class="muted">Internal test wallets on GIWA Sepolia: they earn Writ Points like any wallet, kept out of user metrics and off the public WP board. ${esc(snap.site)} · updated ${ago(snap.at, now)} · refreshes every 30s</div>
<div class="stats">
<div class="stat"><b>${t.wallets}</b>wallets</div><div class="stat"><b>${t.open}</b>open now</div>
<div class="stat"><b>${t.written}</b>written</div><div class="stat"><b>${t.settled}</b>settled</div>
<div class="stat"><b>${t.assigned}</b>assigned</div><div class="stat"><b>${t.errors24h}</b>errors, 24h</div>
<div class="stat"><b>${usd(snap.market?.spot)}</b>spot</div><div class="stat"><b>${esc(snap.capacity?.makerUsdcFree ?? "?")}</b>maker USDC free</div>
<div class="stat"><b>${esc(snap.capacity?.makerBtcFree ?? "?")}</b>maker BTC free</div>
</div>
<p class="muted">Shared by all wallets: the maker keeps at least ${esc(snap.reserve?.usdc)} USDC and ${esc(snap.reserve?.btc)} BTC free for real users, and at most ${esc(snap.capacity?.maxOpen)} positions are open or being written. In flight now: ${esc(snap.capacity?.heldPositions ?? 0)} positions holding ${esc(snap.capacity?.heldUsdc ?? 0)} USDC and ${esc(snap.capacity?.heldBtc ?? 0)} BTC.</p>
${snap.pausedReason ? `<p class="warn">New positions held: ${esc(snap.pausedReason)}</p>` : ""}
<h2>Wallets</h2><div class="sheet"><table><tr><th>Wallet</th><th>Profile</th><th>ETH</th><th>USDC</th><th>BTC</th><th>WP</th><th>Open</th><th>Now</th><th>Last problem</th></tr>${w}</table></div>
<h2>Positions</h2><div class="sheet"><table><tr><th>#</th><th>Wallet</th><th>Leg</th><th>Strike</th><th>BTC</th><th>Premium</th><th>Expiry</th><th>Written</th><th>Settled</th><th>Outcome</th></tr>${p || `<tr><td colspan="10" class="muted">None yet.</td></tr>`}</table></div>
<h2>Problems</h2><div class="sheet"><table><tr><th>When</th><th>Wallet</th><th>Step</th><th>Reason</th><th>Transaction</th></tr>${e || `<tr><td colspan="5" class="muted">None.</td></tr>`}</table></div>
</main></body></html>`;
}

/** Serves the page until the process ends. Returns the server, or null when port is 0. */
export function serveStatus({ host, port, token, snapshot }) {
  if (!port) return null;
  const local = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!local && !token) throw new Error(`The status page on ${host} needs TESTBOTS_STATUS_TOKEN: it would be open to anyone.`);
  // Whatever a request holds, the page answers it and never takes the bot down with it.
  const server = http.createServer((req, res) => {
    try {
      let u;
      try {
        u = new URL(req.url, "http://x");
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        return res.end("Bad request.\n");
      }
      const given = u.searchParams.get("token") ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      if (token && given !== token) {
        res.writeHead(401, { "content-type": "text/plain" });
        return res.end("Add ?token=<TESTBOTS_STATUS_TOKEN>.\n");
      }
      const snap = snapshot();
      if (u.pathname === "/status.json") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify(snap, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
      }
      if (u.pathname !== "/") {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(page(snap));
    } catch {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end("The status page failed; the bots run on.\n");
    }
  });
  server.on("error", (err) => console.error(`status page: ${err.message}; the bots run on without it`));
  server.listen(port, host);
  return server;
}
