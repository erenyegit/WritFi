// node --test web/tests
//
// The Settlement Center: an expiry reads as completed only when every position
// opened for it is settled on the chain, a gap in the records says so, and an
// expiry nobody has read is not passed off as one without positions.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { h, mount, settle } from "./early-harness.mjs";

const { dayOf, expiryOfDay, pastExpiries, recordOf, settledShare, settlementPath, settlementStage, took } = await import("../lib/settlements.ts");
const { SettlementCenter } = await import("../components/settlements/SettlementCenter.tsx");

const at = (iso) => Date.parse(iso) / 1000;
const DEC25 = at("2026-12-25T08:00:00Z");
const WEEK = 7 * 86_400;
const tx = (c) => `0x${c.repeat(64)}`;
const record = (over = {}) => ({
  expiry: DEC25, price: "5012345000000", total: 1200, settled: 1200,
  lastSettledAt: DEC25 + 1375, firstTx: tx("a"), lastTx: tx("b"), ...over,
});

// ---------------------------------------------------------------- the rules

const READ = DEC25 + 3000;
const stage = (over, asOf = READ) => settlementStage(record(over), asOf);
const NOTHING = { price: null, total: null, settled: null, lastSettledAt: null, firstTx: null, lastTx: null };

test("completed takes a price, every position settled and the time of the last one", () => {
  assert.equal(stage(), "completed");
  assert.equal(stage({ settled: 1199 }), "settling");
  assert.equal(stage({ settled: 0, lastSettledAt: null }), "settling", "a fixed price alone has paid nobody");
  assert.equal(stage({ price: null, settled: 0, lastSettledAt: null }), "waiting");
});

test("anything missing, or that does not add up, is incomplete and never completed", () => {
  const gaps = [
    { total: null },
    { settled: null },
    { price: null },
    { lastSettledAt: null },
    { settled: 1201 },
    { settled: 0 }, // yet a settlement has a time
    { settled: 500, lastSettledAt: null },
    { total: 0 }, // yet some were settled
    { lastSettledAt: DEC25 - 1 },
    { lastSettledAt: READ + 1 }, // later than anything read
  ];
  for (const gap of gaps) assert.equal(stage(gap), "incomplete", JSON.stringify(gap));
});

test("not read yet and no positions are two different things", () => {
  assert.equal(stage(NOTHING), "unread");
  const none = { price: null, total: 0, settled: 0, lastSettledAt: null };
  assert.equal(stage(none), "none");
  assert.equal(stage({ ...none, price: "5012345000000" }), "none");
  assert.equal(stage(none, DEC25 - 60), "unread", "a zero from before the expiry says nothing about it");
  const book = { asOf: READ, records: [] };
  assert.equal(settlementStage(recordOf(book, DEC25), book.asOf), "unread", "no record is not a zero");
});

test("past expiries: every Friday from the first in the book to the latest passed, none skipped", () => {
  const now = DEC25 + 3600;
  const book = {
    asOf: now,
    records: [
      record({ expiry: DEC25 - 3 * WEEK, lastSettledAt: DEC25 - 3 * WEEK + 60 }),
      record({ expiry: DEC25 - 2 * WEEK, ...NOTHING, total: 0, settled: 0 }),
      record(),
      record({ expiry: DEC25 + WEEK }), // still to come
      record({ expiry: DEC25 - 900 }), // a short test expiry
      record({ expiry: DEC25 - 20 * WEEK + 900 }),
    ],
  };
  assert.deepEqual(
    pastExpiries(book, now).map((r) => [dayOf(r.expiry), settlementStage(r, book.asOf)]),
    [["2026-12-25", "completed"], ["2026-12-18", "unread"], ["2026-12-11", "none"], ["2026-12-04", "completed"]],
  );
  assert.deepEqual(pastExpiries({ asOf: now, records: [] }, now).map((r) => r.expiry), [DEC25]);
});

test("the share settled is never rounded up, and the time taken reads in hours, minutes and seconds", () => {
  assert.deepEqual([[0, 1200], [1, 1200], [12, 1200], [1199, 1200], [1200, 1200]].map((a) => settledShare(...a)), ["0%", "<1%", "1%", "99%", "100%"]);
  assert.deepEqual([1375, 45, 600, 3849, 90_000].map(took), ["22m 55s", "45s", "10m 00s", "1h 04m 09s", "25h 00m 00s"]);
});

test("an expiry's address is its day, and only a Friday has one", () => {
  assert.equal(settlementPath(DEC25), "/settlements/2026-12-25");
  assert.equal(expiryOfDay("2026-12-25"), DEC25);
  assert.equal(expiryOfDay("2026-09-25"), DEC25 - 13 * WEEK);
  for (const day of ["2026-09-18", "2026-12-24", "2026-02-31", "2026-13-01", "2026-12-25x", "", "latest"]) assert.equal(expiryOfDay(day), null, day);
});

// ---------------------------------------------------------------- the page

const real = { fetch: globalThis.fetch, now: Date.now, document: globalThis.document };
afterEach(() => {
  globalThis.fetch = real.fetch;
  Date.now = real.now;
  globalThis.document = real.document;
});
const open = async (t, answer, props = {}, now = DEC25 + 3600) => {
  globalThis.document = { hidden: false };
  Date.now = () => now * 1000;
  globalThis.fetch = async (url) => {
    assert.equal(url, "/api/settlements");
    return answer.current ? new Response(JSON.stringify(answer.current)) : new Response("{}", { status: 503 });
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = mount(h(SettlementCenter, props));
  t.after(ui.unmount);
  await settle();
  return { ui, refresh: async () => (t.mock.timers.tick(30_000), settle()) };
};
const book = (...records) => ({ asOf: DEC25 + 3000, records });
const older = record({ expiry: DEC25 - WEEK, lastSettledAt: DEC25 - WEEK + 600, total: 640, settled: 640 });
const links = (ui) => ui.find("a").map((p) => p.href).filter(Boolean);

test("page: the latest expiry on top with its figures and proof, the earlier ones below with addresses of their own", async (t) => {
  const { ui } = await open(t, { current: book(older, record()) });
  const text = ui.text();
  assert.match(text, /Friday, Dec 25, 2026/);
  assert.match(text, /Completed.*\$50,123\.45.*1,200 \/ 1,200.*08:22:55 UTC.*22m 55s after expiry/);
  assert.match(text, /Every weekly Earn expiry/);
  assert.match(text, /Past expiries.*Dec 18, 2026.*640 \/ 640.*08:10:00 UTC.*10m 00s after expiry/);
  assert.ok(links(ui).some((l) => l.endsWith(`/tx/${tx("a")}`)) && links(ui).some((l) => l.endsWith(`/tx/${tx("b")}`)));
  assert.ok(links(ui).includes("/settlements/2026-12-18"));
  assert.ok(!text.includes("Sample data"));
});

test("page: a half-settled expiry says how many are left, and only what is settled moves the bar", async (t) => {
  const { ui } = await open(t, { current: book(record({ settled: 300, lastSettledAt: DEC25 + 500 })) });
  assert.match(ui.text(), /Settling.*300 \/ 1,200.*Not yet.*25%.*900 positions are still to be settled\. As of 08:50:00 UTC/);
  assert.equal(ui.find("div").find((p) => p.role === "progressbar")["aria-valuenow"], 300);
  assert.ok(!ui.text().includes("Every position") && !ui.text().includes("after expiry"));
});

test("page: missing records are said to be missing, with no bar and no completion time", async (t) => {
  const { ui } = await open(t, { current: book(record({ total: null })) });
  assert.match(ui.text(), /Data incomplete.*1,200 \/ —.*Not confirmed.*are missing or do not match each other/);
  assert.equal(ui.find("div").filter((p) => p.role === "progressbar").length, 0);
});

test("page: one expiry at its own address, and what a day without one says", async (t) => {
  const { ui } = await open(t, { current: book(older, record()) }, { expiry: DEC25 - WEEK });
  assert.match(ui.text(), /All settlements.*Friday, Dec 18, 2026/);
  assert.ok(!ui.text().includes("Past expiries") && !ui.text().includes("Dec 25"));
  const say = (expiry) => mount(h(SettlementCenter, { expiry }));
  const [unread, ahead] = [say(DEC25 - 9 * WEEK), say(DEC25 + WEEK)];
  await settle();
  assert.match(unread.text(), /Oct 23, 2026.*Not read yet.*have not been read from the chain yet/);
  assert.ok(!unread.text().includes("No positions") && !unread.text().includes("Completed"));
  assert.match(ahead.text(), /Jan 1, 2027 has not expired yet/);
  unread.unmount();
  ahead.unmount();
});

test("page: a Friday without positions says that, with no figures, price or bar", async (t) => {
  const { ui } = await open(t, { current: book(older, record({ ...NOTHING, total: 0, settled: 0 })) });
  assert.match(ui.text(), /Dec 25, 2026.*No positions.*No position was opened for this expiry.*Past expiries/);
  assert.ok(!/Not read yet|BTC settlement price.*Past expiries/.test(ui.text()));
  assert.equal(ui.find("div").filter((p) => p.role === "progressbar").length, 0);
});

test("page: a failed read says so, keeps the last good records, and recovers", async (t) => {
  const answer = { current: null };
  const { ui, refresh } = await open(t, answer);
  assert.match(ui.text(), /cannot be read right now/);
  answer.current = book(record());
  await refresh();
  assert.match(ui.text(), /1,200 \/ 1,200/);
  assert.ok(!ui.text().includes("cannot be read"));
  answer.current = null;
  await refresh();
  assert.match(ui.text(), /could not be refreshed\. Shown as of Dec 25, 2026.*1,200 \/ 1,200/);
});
