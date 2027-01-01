// node --test web/tests
//
// Early access as the page shows it: a first load that failed recovers by
// itself, a contest that closed is not listed, and the team's
// page says which wallets a gift leaves out and offers no past closing time.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { h, mount, settle } from "./early-harness.mjs";

// Reduced motion, so figures are drawn as they are and not counted up to.
const matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
globalThis.window = Object.assign(new EventTarget(), { location: new URL("http://writ.test/early"), matchMedia });
const { useEarly } = await import("../lib/early/client.ts");
const { EARLY_SIGNED_OUT } = await import("../lib/early/signOutOnDisconnect.ts");
const { sourcesOf, stepsView, waitingWp } = await import("../lib/early/passView.ts");
const { PassStats } = await import("../components/early/AccountPanel.tsx");
const { InvitePanel } = await import("../components/early/InvitePanel.tsx");
const { Leaderboard } = await import("../components/early/Leaderboard.tsx");
const { PointsCard } = await import("../components/early/PointsCard.tsx");
const { QuestBoard } = await import("../components/early/QuestBoard.tsx");
const { listedQuests, QUESTS } = await import("../lib/early/quests.ts");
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
const stats = (account, c) => mount(h(PassStats, { account, steps: stepsView(account, open(c), null), onTasks() {}, onFriends() {} }));
const panel = (done, c) => stats(pass({ done }), c).text();

test("a contest is listed only while it takes entries: once closed it is gone for everyone, and in no count", () => {
  const rest = steps.filter((id) => id !== "explain_option");
  const listed = (c, done = []) => listedQuests(open(c), done).map((q) => q.id);
  assert.deepEqual(listed(contest(true)), steps);
  assert.deepEqual([listed(contest(false)), listed(null)], [rest, rest]);
  assert.deepEqual(listed(contest(false), steps), rest, "also for a wallet that entered");
  assert.match(panel(rest, contest(true)), new RegExp(`Tasks done${rest.length} / ${steps.length}`), "while it is open it is a step to do");
  for (const done of [rest, steps]) assert.match(panel(done, contest(false)), new RegExp(`Tasks done${rest.length} / ${rest.length}`));
  const stripes = stats(pass({ done: rest.slice(1) }), contest(false)).find("i").filter((p) => p.children === undefined);
  assert.deepEqual([stripes.length, stripes.filter((p) => p.className === "pts-on").length], [rest.length, rest.length - 1], "a stripe for each");
});

const board = (c, account = pass({ done: [] })) =>
  mount(h(QuestBoard, { loading: false, account, open: open(c), steps: stepsView(account, open(c), null), inviteUrl: "", auth: {} }));

test("steps board: Start, On-chain, Social, numbered 1 to the last with no gap", () => {
  const ui = board(contest(false));
  assert.deepEqual(ui.find("section").map((p) => p["aria-labelledby"]), ["tasks", "steps-start", "steps-onchain", "steps-social"]);
  const numbers = ui.find("span").filter((p) => p.className === "pts-num").map((p) => p.children);
  assert.deepEqual(numbers, Array.from({ length: steps.length - 1 }, (_, i) => String(i + 1).padStart(2, "0")));
  assert.ok(/Start · Writ0\/1 · 0 \/ 100 WP/.test(ui.text()) && !ui.text().includes("New"));
  assert.ok(!ui.text().includes(QUESTS.find((x) => x.id === "explain_option").title));
});

test("friends: how many joined and how many of them qualified, the same words on the pass", () => {
  const account = pass({ referrals: { counted: 2, joined: 5, points: 240, recent: [] } });
  assert.match(stats(account, null).text(), /Friends5 joined · 2 qualified/);
  const invite = mount(h(InvitePanel, { account, inviteUrl: "https://writ.fi/r/ABCDEF" })).text();
  assert.match(invite, /5 joined · 2 qualified3 not qualified yet/);
  assert.doesNotMatch(invite, /waiting|refused|rejected/i, "why they have not is not known, so not said");
});

test("steps board: a group with every step done is folded, and a pass shown by its total alone names no WP on it", () => {
  const lists = (ui) => Object.fromEntries(ui.find("ol").map((p) => [p.id, !!p.hidden]));
  const ui = board(contest(false), pass({ done: ["waitlist"] }));
  assert.deepEqual(lists(ui), { "list-start": true, "list-onchain": false, "list-social": false });
  assert.match(ui.text(), /Start · Writ1\/1 · 100 WP/);
  ui.find("button").find((p) => p["aria-controls"] === "list-start").onClick();
  const held = board(contest(false), pass({ done: ["waitlist"], breakdown: false })).text();
  assert.match(held, /Start · Writ1\/1(?! ·)/);
});

// ---------------------------------------------------------------- the steps, and what a pass is made of

const states = (account, o = open(contest(false)), beta = null) =>
  Object.fromEntries(stepsView(account, o, beta).map((s) => [s.quest.id, s.state]));

test("steps: the first one still to do is the one pointed at, and only that one", () => {
  const s = states(pass({ done: ["waitlist", "follow_x"] }));
  assert.deepEqual([s.waitlist, s.testnet, s.follow_x, s.post_x], ["done", "current", "done", "open"], "the first position comes before X");
  assert.equal(Object.values(s).filter((x) => x === "current").length, 1);
  assert.equal(states(null).waitlist, "current", "signed out, it is the sign-in");
});

test("steps: a first position waiting for its check is pending, and never the next step", () => {
  const rest = steps.filter((id) => id !== "testnet");
  const waiting = pass({ done: rest, pending: { firstOption: 200, after: null, friends: 0, friendsPoints: 0 } });
  assert.equal(states(waiting).testnet, "pending");
  assert.equal(states(pass({ done: rest })).testnet, "current");
});

test("steps: a desk open to the beta group alone is closed to everyone else, and says whom", () => {
  for (const beta of ["signin", "outside"]) {
    const step = stepsView(pass(), open(null), beta).find((s) => s.quest.id === "testnet");
    assert.deepEqual([step.state, step.betaOnly], ["closed", beta]);
  }
  const shut = stepsView(pass(), { ...open(null), testnet: false }, "outside").find((s) => s.quest.id === "testnet");
  assert.deepEqual([shut.state, shut.betaOnly], ["closed", null], "closed to all, no group to name");
  assert.equal(states(pass({ done: ["testnet"] }), open(null), "outside").testnet, "done");
});

const rich = { points: 1735, done: ["waitlist", "testnet"], gifts: 250, trades: { counted: 9, extra: 420 }, referrals: { counted: 2, joined: 5, points: 765, recent: [] } };
const card = (account) => mount(h(PointsCard, { account, steps: stepsView(account, open(null), null) })).text();

test("your points: the sources add up to the total, and what is pending is outside it", () => {
  const account = pass(rich);
  const sources = sourcesOf(account, stepsView(account, open(null), null));
  assert.deepEqual(sources.map((s) => [s.id, s.wp]), [["steps", 300], ["friends", 765], ["positions", 420], ["gifts", 250]]);
  assert.equal(sources.reduce((n, s) => n + s.wp, 0), account.points);
  const waiting = pass({ pending: { firstOption: 200, after: null, friends: 1, friendsPoints: 120 } });
  assert.equal(waitingWp(waiting), 320);
  assert.match(card(waiting), /Tasks100 WPFriends0 WPPending, not in your total320 WPTotal points100 WP$/);
});

test("your points: a pass shown by its total alone names no source and nothing pending", () => {
  const account = pass({ ...rich, breakdown: false, pending: { firstOption: 200, after: null, friends: 1, friendsPoints: 120 } });
  assert.equal(sourcesOf(account, stepsView(account, open(null), null)), null);
  assert.equal(waitingWp(account), 0);
  assert.equal(card(account), "Your pointsTotal points1,735 WP");
});

test("leaderboard: rank, wallet and points only, with the visitor's own line once", () => {
  const row = (rank, wallet, points) => ({ rank, wallet, points, referrals: 7 });
  const board = { total: 40, top: [row(1, "0x1111…1111", 900), row(2, "0x7099…79C8", 800)] };
  const text = (over) => mount(h(Leaderboard, { board, account: over && pass(over) })).text();
  const top = "10x1111…111190020x7099…79C8";
  assert.ok(text(null).endsWith(`RankWalletWP${top}800`));
  assert.ok(text({ rank: 2, points: 800 }).endsWith(`RankWalletWP${top}You800`), "on the board: marked, not repeated");
  const below = pass({ address: "0x2222000000000000000000000000000000002222", rank: 31, points: 40 });
  assert.ok(mount(h(Leaderboard, { board, account: below })).text().endsWith(`RankWalletWP310x2222…2222You40Top 2${top}800`));
  const unranked = mount(h(Leaderboard, { board, account: { ...below, rank: null } })).text();
  assert.ok(unranked.endsWith(`RankWalletWP${top}800`), "no rank, no line");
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
