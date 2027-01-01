// node --test web/tests
//
// The Settlement Center: an expiry reads as completed only when every position
// opened for it is settled on the chain, a gap in the records says so, and an
// expiry nobody has read is not passed off as one without positions.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { h, mount, settle } from "./early-harness.mjs";

const { dayOf, expiryOfDay, pastExpiries, recordOf, settledShare, settlementPath, settlementStage, stepsOf, tickEvery, took } = await import("../lib/settlements.ts");
const { SettlementCenter } = await import("../components/settlements/SettlementCenter.tsx");

const at = (iso) => Date.parse(iso) / 1000;
const DEC25 = at("2026-12-25T08:00:00Z");
const WEEK = 7 * 86_400;
const tx = (c) => `0x${c.repeat(64)}`;
const record = (over = {}) => ({
  expiry: DEC25, price: "5012345000000", total: 1200, settled: 1200,
  lastSettledAt: DEC25 + 1375, firstTx: tx("a"), lastTx: tx("b"),
  steps: [[DEC25 + 61, 40], [DEC25 + 700, 610], [DEC25 + 1375, 1200]], ...over,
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

test("a chart is drawn only from steps that lead to the very figures of the record", () => {
  assert.equal(stepsOf(record()).length, 3);
  assert.equal(stepsOf(record({ steps: undefined })), null);
  assert.equal(stepsOf(record({ steps: [] })), null);
  for (const steps of [
    [[DEC25 + 61, 40]], // stops short
    [[DEC25 + 61, 40], [DEC25 + 1374, 1200]], // another time than the record's
    [[DEC25 + 61, 40], [DEC25 + 1375, 1199]], // another count
    [[DEC25 + 61, 700], [DEC25 + 700, 610], [DEC25 + 1375, 1200]], // goes back
    [[DEC25 + 700, 40], [DEC25 + 700, 610], [DEC25 + 1375, 1200]], // two counts at once
    [[DEC25 - 1, 40], [DEC25 + 1375, 1200]], // before the expiry
    [[DEC25 + 61, 0], [DEC25 + 1375, 1200]], // nothing settled is not a step
  ]) assert.equal(stepsOf(record({ steps })), null, JSON.stringify(steps));
  assert.deepEqual([96, 214, 742, 1_375, 5_000, 90_000, 9 * 86_400].map(tickEvery), [30, 60, 300, 300, 1_800, 28_800, 2 * 86_400]);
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
  assert.match(text, /Every weekly Earn expiry on GIWA Sepolia/);
  assert.match(text, /Fri, Dec 25, 2026.*Completed.*\$50,123\.45.*08:00 UTC.*Completed · local.*08:22:55 UTC.*1,200 \/ 1,200.*Time after expiry.*22m 55s/);
  assert.match(text, /Past expiries.*Dec 18, 2026.*640 \/ 640.*08:10:00 UTC.*10m 00s after expiry/);
  assert.ok(links(ui).some((l) => l.endsWith(`/tx/${tx("a")}`)) && links(ui).some((l) => l.endsWith(`/tx/${tx("b")}`)));
  assert.ok(links(ui).includes("/settlements/2026-12-18"));
  assert.ok(!text.includes("Sample data"));
});

const bars = (ui) => ui.find("div").filter((p) => p.role === "progressbar");
const charts = (ui) => ui.find("div").filter((p) => p.className === "st-plot");

test("page: a half-settled expiry says how many are left, and only what is settled moves the bar", async (t) => {
  const steps = [[DEC25 + 61, 40], [DEC25 + 500, 300]];
  const { ui } = await open(t, { current: book(record({ settled: 300, lastSettledAt: DEC25 + 500, steps })) });
  assert.match(ui.text(), /Settling.*Updated · local.*08:50:00 UTC.*300 \/ 1,200.*Remaining.*900.*25%/);
  assert.equal(bars(ui)[0]["aria-valuenow"], 300);
  assert.equal(charts(ui).length, 1);
  assert.ok(!/Completed|after expiry/.test(ui.text()));
});

test("page: with no steps to draw, or ones that do not add up, the count and the bar stand alone", async (t) => {
  const wrong = [[DEC25 + 61, 40], [DEC25 + 1375, 1100]];
  for (const steps of [undefined, [], wrong]) {
    const { ui } = await open(t, { current: book(record({ steps })) });
    assert.match(ui.text(), /1,200 \/ 1,200/);
    assert.deepEqual([charts(ui).length, bars(ui).length], [0, 1]);
    t.mock.timers.reset();
  }
  const { ui } = await open(t, { current: book(record()) });
  assert.deepEqual([charts(ui).length, bars(ui).length], [1, 0]);
});

test("page: missing records are said to be missing, with no bar, chart or completion time", async (t) => {
  const { ui } = await open(t, { current: book(record({ total: null })) });
  assert.match(ui.text(), /Unconfirmed.*Data incomplete.*missing or inconsistent.*can’t be confirmed.*1,200 \/ —/);
  assert.deepEqual([charts(ui).length, bars(ui).length], [0, 0]);
  assert.ok(!ui.text().includes("08:22:55"));
});

test("page: one expiry at its own address, and what a day without one says", async (t) => {
  const { ui } = await open(t, { current: book(older, record()) }, { expiry: DEC25 - WEEK });
  assert.match(ui.text(), /All settlements.*Fri, Dec 18, 2026.*Other expiries.*Latest expiry.*Dec 25, 2026/);
  assert.ok(!ui.text().includes("Past expiries") && !links(ui).includes("/settlements/2026-12-18"));
  const say = (expiry) => mount(h(SettlementCenter, { expiry }));
  const [unread, ahead] = [say(DEC25 - 9 * WEEK), say(DEC25 + WEEK)];
  await settle();
  assert.match(unread.text(), /Oct 23, 2026.*Not read yet.*hasn’t been read from the chain yet.*Other expiries/);
  assert.ok(!/No positions|Completion|Positions settled \d/.test(unread.text().split("Other expiries")[0]));
  assert.match(ahead.text(), /Jan 1, 2027 has not expired yet/);
  unread.unmount();
  ahead.unmount();
});

test("page: a Friday without positions says that, with no figures, price or bar", async (t) => {
  const { ui } = await open(t, { current: book(older, record({ ...NOTHING, total: 0, settled: 0, steps: [] })) });
  const top = ui.text().split("Past expiries")[0];
  assert.match(top, /Dec 25, 2026.*No positions.*No positions were opened, so there was nothing to settle/);
  assert.ok(!/Not read yet|BTC settlement price|Completed/.test(top));
  assert.deepEqual([charts(ui).length, bars(ui).length], [0, 0]);
});

test("page: in the list a Friday without positions has one 0, and one not read yet has none", async (t) => {
  const empty = record({ ...NOTHING, expiry: DEC25 - 2 * WEEK, total: 0, settled: 0, steps: [] });
  const { ui } = await open(t, { current: book(empty, record()) });
  const rows = ui.text().split("Past expiries")[1];
  assert.match(rows, /Dec 18, 2026.*Positions settled\s*—\s*Completed\s*—\s*Not read yet.*Dec 11, 2026.*Positions settled\s*0\s*Completed\s*—\s*No positions/);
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
  assert.match(ui.text(), /1,200 \/ 1,200.*could not be refreshed\. Shown as of Dec 25, 2026/);
});
