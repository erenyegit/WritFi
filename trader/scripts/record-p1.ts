/**
 * P1 evidence: drive the terminal in a headless Chrome (throwaway profile) and
 * record the page continuously through the DevTools screencast, with a UTC
 * clock overlay on every frame. Then assemble an MP4 with ffmpeg and save the
 * matcher's time-ordered service log for the same account.
 *
 *   node scripts/record-p1.ts <out-dir>
 *
 * Needs: the local stack (anvil, matcher, maker, trader on :3100) running.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const OUT = resolve(process.argv[2] ?? "p1-recording");
const APP = process.env.APP_URL ?? "http://localhost:3100";
const MATCHER = process.env.MATCHER_URL ?? "http://127.0.0.1:8790";
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9333;
const frames = resolve(OUT, "frames");
const profile = resolve(process.env.PROFILE_DIR ?? resolve(tmpdir(), `writ-p1-profile-${Date.now()}`));
mkdirSync(frames, { recursive: true });

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    "--window-size=1440,900",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let target: any;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try {
    const list = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()) as any[];
    target = list.find((t) => t.type === "page");
  } catch {
    /* not up yet */
  }
}
if (!target) throw new Error("chrome did not start");

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map<number, (v: any) => void>();
const frameLog: { file: string; ts: number }[] = [];
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)!(msg.result ?? msg.error);
    pending.delete(msg.id);
  } else if (msg.method === "Page.screencastFrame") {
    const n = frameLog.length;
    const file = resolve(frames, `f${String(n).padStart(6, "0")}.jpg`);
    writeFileSync(file, Buffer.from(msg.params.data, "base64"));
    frameLog.push({ file, ts: msg.params.metadata.timestamp });
    void send("Page.screencastFrameAck", { sessionId: msg.params.sessionId });
  }
});
function send(method: string, params: unknown = {}): Promise<any> {
  const i = ++id;
  ws.send(JSON.stringify({ id: i, method, params }));
  return new Promise((r) => pending.set(i, r));
}
async function js<T = any>(expr: string): Promise<T> {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r?.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r?.result?.value as T;
}
async function until(expr: string, what: string, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    if (await js<boolean>(`(() => { try { return !!(${expr}); } catch { return false; } })()`)) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const q = (sel: string) => `document.querySelector(${JSON.stringify(sel)})`;
async function caption(text: string) {
  await js(`window.__p1 && window.__p1(${JSON.stringify(text)})`);
}
async function click(sel: string, label: string) {
  await until(`${q(sel)} && !${q(sel)}.disabled`, label);
  await js(`(() => { const el = ${q(sel)}; el.scrollIntoView({block:'center'}); el.style.outline='2px solid #ffffff'; el.style.outlineOffset='2px'; setTimeout(()=>{el.style.outline='';},900); })()`);
  await sleep(700);
  await js(`${q(sel)}.click()`);
}
async function type(sel: string, value: string) {
  await js(`(() => { const el = ${q(sel)}; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await sleep(400);
}
async function approve(label: string) {
  await until(q('[data-testid="prompt-approve"]'), `wallet prompt: ${label}`);
  await sleep(900);
  await click('[data-testid="prompt-approve"]', label);
}
const text = (sel: string) => js<string>(`(${q(sel)}?.innerText ?? '')`);

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.addEventListener('DOMContentLoaded', () => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9999;background:rgba(10,15,30,.92);border:1px solid #2a3a5f;color:#e9edf7;font:12px ui-monospace,Menlo,monospace;padding:6px 10px;border-radius:4px;pointer-events:none';
    document.body.appendChild(d);
    let step = 'start';
    window.__p1 = (s) => { step = s; };
    setInterval(() => { d.textContent = 'P1 recording · ' + new Date().toISOString().replace('T',' ').slice(0,23) + ' UTC · ' + step; }, 100);
  });`,
});
await send("Page.startScreencast", { format: "jpeg", quality: 72, everyNthFrame: 1 });
const t0 = Date.now();
await send("Page.navigate", { url: APP });
await until(q('[data-testid="connect-dev"]'), "terminal");
await sleep(1500);

const summary: Record<string, unknown> = { started_at: new Date(t0).toISOString(), app: APP };
try {
  await caption("create local test wallet");
  await click('[data-testid="connect-dev"]', "create wallet");
  await caption("gas for the new wallet (team-provided on the local chain)");
  await click('[data-testid="get-gas"]', "get gas");
  await caption("1/3 main wallet: faucet transaction");
  await click('[data-testid="get-usdc"]', "get usdc");
  await approve("faucet tx");
  await caption("2/3 permit signature, 3/3 deposit + session key transaction");
  await click('[data-testid="deposit-session"]', "deposit");
  await approve("permit");
  await approve("deposit tx");
  await until(`document.querySelector('[data-testid="hdr-free"]')?.innerText?.includes('25,000')`, "session and balance", 45_000);
  const requestsAfterOnboarding = await text('[data-testid="wallet-requests"]');
  summary.main_wallet_requests_after_onboarding = requestsAfterOnboarding;
  await sleep(1500);

  // The P1 demo series: its tab is the last short expiry before the weekly.
  await caption("select the P1 demo series and its ask");
  const tabs = await js<string[]>(`[...document.querySelector('.panel .tabs').querySelectorAll('button')].map(b => b.innerText)`);
  summary.expiry_tabs = tabs;
  const p1Tab = process.env.P1_TAB ?? tabs[1];
  await js(`[...document.querySelector('.panel .tabs').querySelectorAll('button')].find(b => b.innerText === ${JSON.stringify(p1Tab)}).click()`);
  await sleep(2500);
  const askSel = await js<string>(`(() => { const c = [...document.querySelectorAll('[data-testid^="chain-ask-"]')].find(x => x.innerText.trim() !== '—'); return c ? c.getAttribute('data-testid') : ''; })()`);
  if (!askSel) throw new Error("no ask quoted in the P1 series");
  summary.instrument = askSel.replace("chain-ask-", "");
  await click(`[data-testid="${askSel}"]`, "ask cell");
  await until(q('[data-testid="ticket-submit"]'), "ticket");
  const askPrice = (await text(`[data-testid="${askSel}"]`)).trim().replace(/,/g, "");
  summary.ask_price = askPrice;
  await caption(`buy 3 lots GTC at ${askPrice}: the book offers 1 lot`);
  await type('[data-testid="ticket-lots"]', "3");
  await type('[data-testid="ticket-price"]', askPrice);
  await sleep(1200);
  await click('[data-testid="ticket-submit"]', "submit buy");
  await click('[data-testid="tab-open"]', "open orders tab");
  await until(`document.querySelector('.account').innerText.includes('0.01\\t0.00')`, "1 lot filled, 2 resting", 30_000);
  summary.after_buy = await text(".account");
  await sleep(2500);

  await caption("cancel the remaining 2 lots (no wallet)");
  await click('[data-testid^="cancel-"]', "cancel");
  await until(`document.querySelector('[data-testid="tab-open"]').innerText.includes('(0)')`, "order cancelled");
  await sleep(1500);

  await caption("close the 1 lot before expiry (reduce-only IOC inside the band)");
  await click('[data-testid="tab-positions"]', "positions tab");
  // The positions table's Close (the banner's Close session shares the prefix).
  const closeSel = '.account [data-testid^="close-BTC-"]';
  await until(q(closeSel), "close button");
  await sleep(1200);
  await click(closeSel, "close");
  await until(`!!document.querySelector('[data-testid="close-confirm"]') && !document.querySelector('[data-testid="close-confirm"]').disabled`, "close dialog ready", 20_000);
  await sleep(1500);
  summary.close_dialog = await text('[data-testid="close-modal"]');
  await click('[data-testid="close-confirm"]', "confirm close");
  await until(q('[data-testid="close-result"]'), "close result", 40_000);
  await sleep(2500);
  summary.close_result = await text('[data-testid="close-modal"]');
  await click('[data-testid="close-done"]', "close dialog");
  await until(`!document.querySelector(${JSON.stringify(closeSel)})`, "position closed", 40_000);
  await sleep(1500);
  await caption("history and trades");
  await click('[data-testid="tab-history"]', "history tab");
  await sleep(2500);
  summary.history = await text(".account");
  await click('[data-testid="tab-trades"]', "trades tab");
  await sleep(2500);
  summary.trades = await text(".account");
  summary.main_wallet_requests_at_end = await text('[data-testid="wallet-requests"]');
  await caption("done");
  await sleep(2000);
} finally {
  await send("Page.stopScreencast");
  summary.finished_at = new Date().toISOString();
  summary.frames = frameLog.length;
  ws.close();
  chrome.kill();
}

const log = await fetch(MATCHER, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "dev/log", params: { limit: 400 } }),
}).then((r) => r.json());
writeFileSync(resolve(OUT, "service-log.json"), JSON.stringify(log.result, null, 2));
writeFileSync(resolve(OUT, "summary.json"), JSON.stringify(summary, null, 2));

// Assemble with real frame timing (screencast frames arrive only on change).
const list = frameLog
  .map((f, i) => {
    const next = frameLog[i + 1]?.ts ?? f.ts + 2;
    return `file '${f.file}'\nduration ${Math.max(0.04, next - f.ts).toFixed(3)}`;
  })
  .join("\n");
writeFileSync(resolve(OUT, "frames.txt"), `${list}\nfile '${frameLog[frameLog.length - 1].file}'\n`);
execFileSync(
  "ffmpeg",
  ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", resolve(OUT, "frames.txt"), "-vf", "fps=25,scale=1440:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "26", resolve(OUT, "p1-local.mp4")],
  { stdio: "inherit" },
);
rmSync(frames, { recursive: true, force: true });
rmSync(profile, { recursive: true, force: true });
console.log(`recorded ${summary.frames} frames → ${resolve(OUT, "p1-local.mp4")}`);
