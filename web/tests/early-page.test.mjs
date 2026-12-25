// node --test web/tests
//
// Early access as the page shows it: a first load that failed recovers by
// itself, a contest that closed is not a step still to come, and the team's
// page says which wallets a gift leaves out and offers no past closing time.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { h, mount, settle } from "./early-harness.mjs";

// Reduced motion, so figures are drawn as they are and not counted up to.
const matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.window = Object.assign(new EventTarget(), { location: new URL("http://writ.test/early"), matchMedia });
const { useEarly } = await import("../lib/early/client.ts");
const { EARLY_SIGNED_OUT } = await import("../lib/early/signOutOnDisconnect.ts");
const { AccountPanel } = await import("../components/early/AccountPanel.tsx");
const { QuestBoard } = await import("../components/early/QuestBoard.tsx");
const { listedQuests, missedContest, QUESTS } = await import("../lib/early/quests.ts");
const { default: AdminPage } = await import("../app/(desk)/early/admin/page.tsx");

const ME = {
  testnetOpen: true, followOpen: true, postOpen: true, xConnect: true,
  finalWavePost: "p1", fridayPost: "p2", settledPost: "p3", contest: null,
};
const pass = (over = {}) => ({
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", code: "ABCDEF", points: 100, rank: 1, total: 1, x: null, done: ["waitlist"],
  referrals: { counted: 0, joined: 0, points: 0, recent: [] }, invited: false, articleOpened: false, gifts: 0,
  trades: { counted: 0, extra: 0 }, contest: null, breakdown: true, pending: null, ...over,
});
/** Answers the page's own requests; a path set to an Error is a server that is down. */
let answers;
const real = globalThis.fetch;
beforeEach(() => {
  answers = {};
  globalThis.fetch = async (url, init) => {
    const a = answers[url];
    const v = typeof a === "function" ? await a(init) : a;
    return v instanceof Error ? new Response("bad gateway", { status: 502 }) : new Response(JSON.stringify(v ?? {}));
  };
});
afterEach(() => (globalThis.fetch = real));

// ---------------------------------------------------------------- a first load that failed

const early = (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now;
  const ui = mount(h(function Page() { now = useEarly(); return null; }));
  t.after(ui.unmount);
  return { get now() { return now; }, tick: async () => (t.mock.timers.tick(30_000), settle()) };
};

test("useEarly: a signed-in visitor whose first load failed gets the pass on the next refresh", async (t) => {
  answers["/api/early/me"] = new Error("down");
  const page = early(t);
  await settle();
  assert.deepEqual([page.now.account, page.now.open.post, page.now.error], [null, false, "Request failed (502)."]);
  await page.tick();
  assert.equal(page.now.error, "Request failed (502).", "still down, still said");
  answers["/api/early/me"] = { account: pass(), ...ME };
  await page.tick();
  assert.deepEqual([page.now.account?.points, page.now.open.post, page.now.error], [100, true, null]);
});

test("useEarly: signing in after a failed load clears its error and opens the steps", async (t) => {
  answers["/api/early/me"] = new Error("down");
  const page = early(t);
  await settle();
  // A read out while the sign-in lands was asked for signed out: it must not undo it.
  let answer;
  answers["/api/early/me"] = () => new Promise((r) => (answer = r));
  await page.tick();
  answers["/api/early/me"] = new Error("down");
  page.now.setAccount(pass());
  answer({ account: null, ...ME });
  await settle();
  assert.equal(page.now.account?.points, 100);
  answers["/api/early/me"] = { account: pass(), ...ME };
  await page.tick();
  assert.deepEqual([page.now.account?.points, page.now.open.post, page.now.error], [100, true, null]);
});

test("useEarly: a wallet disconnected during the first load is asked about again, not left loading", async (t) => {
  let answer;
  answers["/api/early/me"] = () => new Promise((r) => (answer = r));
  const page = early(t);
  await settle();
  globalThis.window.dispatchEvent(new Event(EARLY_SIGNED_OUT));
  answers["/api/early/me"] = { account: null, ...ME };
  answer({ account: pass(), ...ME });
  await settle();
  assert.deepEqual([page.now.loading, page.now.account, page.now.open.post], [false, null, true]);
});

test("useEarly: a signed-out visitor whose load worked is not asked about again", async (t) => {
  let asked = 0;
  answers["/api/early/me"] = () => (asked++, { account: null, ...ME });
  const page = early(t);
  await settle();
  await page.tick();
  await page.tick();
  assert.deepEqual([asked, page.now.error], [1, null]);
});

// ---------------------------------------------------------------- a closed contest

const contest = (isOpen) => ({ post: "p", closesAt: "2026-11-29T21:00:00.000Z", open: isOpen });
const open = (c) => ({ testnet: true, follow: true, post: true, connect: true, finalWavePost: "p1", fridayPost: "p2", settledPost: "p3", contest: c });
const steps = QUESTS.map((x) => x.id);
const panel = (done, c) => mount(h(AccountPanel, { loading: false, account: pass({ done }), invited: false, open: open(c), auth: {} })).text();

test("account panel: a contest that closed without an entry does not keep the steps from being all done", () => {
  const rest = steps.filter((id) => id !== "explain_option");
  assert.match(panel(rest, contest(false)), new RegExp(`${rest.length} / ${rest.length}All done`));
  assert.match(panel(rest, contest(true)), new RegExp(`${rest.length} / ${steps.length}Keep going`), "while it is open it is a step to do");
  assert.match(panel(steps, contest(false)), new RegExp(`${steps.length} / ${steps.length}All done`), "an entry sent counts");
  assert.match(panel(rest.slice(1), contest(false)), /Keep going/);
});

test("steps board: its total leaves the missed contest out, as the account panel's does, and still lists it", () => {
  const board = (c) =>
    mount(h(QuestBoard, { loading: false, account: pass({ done: [] }), open: open(c), testnetBetaOnly: null, inviteUrl: "", auth: {} })).text();
  const title = QUESTS.find((x) => x.id === "explain_option").title;
  assert.ok(board(contest(false)).includes(`0 / ${steps.length - 1}`) && board(contest(false)).includes(title));
  assert.ok(board(contest(true)).includes(`0 / ${steps.length}`));
});

test("a missed contest stays listed", () => {
  assert.ok(listedQuests(open(contest(false)), []).some((x) => x.id === "explain_option"));
  assert.deepEqual(steps.filter((id) => missedContest(id, open(contest(false)), [])), ["explain_option"]);
  assert.equal(missedContest("explain_option", open(null), []), false);
});

// ---------------------------------------------------------------- the team's page

const admin = async (t, plan) => {
  globalThis.window.sessionStorage = { getItem: () => "token", setItem: () => undefined };
  answers["/api/early/export"] = { rows: [] };
  answers["/api/early/admin/contest"] = (init) => {
    if (init.method === "POST") answers.saved = JSON.parse(init.body);
    return { contest: { id: "c", post: null, closesAt: null, open: false, entries: [] } };
  };
  answers["/api/early/admin/gift"] = { plan };
  const ui = mount(h(AdminPage));
  t.after(ui.unmount);
  await settle();
  return ui;
};
const press = async (ui, label) => {
  const [b] = ui.find("button").filter((p) => p.children === label);
  await b.onClick();
  await settle();
};

test("admin: a gift's preview names the held wallets it leaves out, once", async (t) => {
  const [w, held] = ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"];
  const ui = await admin(t, { id: "g_one", points: 10, credit: [w], already: [], missing: [], held: [held] });
  ui.find("textarea")[0].onChange({ target: { value: `${w} ${held}` } });
  await settle();
  await press(ui, "Preview");
  assert.ok(ui.text().includes("for the 2 wallets previewed. 0 already had it; 0 not in Early access; 1 held and given nothing."));
  assert.equal(ui.text().split(held).length - 1, 1, "named once, in its own list");
});

test("admin: with no closing time set the contest form offers none, so saving the post closes nothing", async (t) => {
  const ui = await admin(t);
  assert.deepEqual(ui.find("input").filter((p) => p.type === "datetime-local").map((p) => p.value), [""]);
  await press(ui, "Save");
  assert.equal(answers.saved.closesAt, "");
});
