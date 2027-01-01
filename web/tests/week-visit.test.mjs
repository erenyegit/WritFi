// node --test web/tests
//
// Portfolio's visit for the weekly path, said once a day while it is looked at.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { h, mount, settle } from "./early-harness.mjs";

process.env.NEXT_PUBLIC_EARLY_WEEKLY = "on"; // read when weekVisit.ts loads
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
const { useWeekVisit } = await import("../lib/early/weekVisit.ts");

const real = globalThis.fetch;
let calls, answers;
beforeEach(() => {
  calls = [];
  answers = {};
  globalThis.fetch = async (url, init) => {
    calls.push([url, init?.body ? JSON.parse(init.body) : null]);
    const v = answers[url];
    if (v instanceof Error) throw v;
    return new Response(JSON.stringify(v ?? {}), { status: 200 });
  };
});
afterEach(() => (globalThis.fetch = real));

test("Portfolio's visit: told once, only while it is looked at, and again if it did not arrive", async () => {
  const visits = () => calls.filter(([u]) => u === "/api/early/week/visit").length;
  const show = (seen, day = 1) => mount(h(function P() { useWeekVisit("0xA1", seen, day); return null; }));
  show(false).unmount();
  assert.equal(visits(), 0, "not the wallet's own positions");
  document.visibilityState = "hidden";
  const ui = show(true);
  assert.equal(visits(), 0);
  document.visibilityState = "visible";
  answers["/api/early/week/visit"] = new Error("offline");
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  answers["/api/early/week/visit"] = { recorded: true };
  for (let i = 0; i < 3; i++) document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(visits(), 2);
  assert.deepEqual(calls.at(-1)[1], { address: "0xA1" });
  ui.unmount();
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(visits(), 2);
});
