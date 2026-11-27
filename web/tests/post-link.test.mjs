// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
import assert from "node:assert/strict";
import { test } from "node:test";

import { postIdFromSetting } from "../lib/early/postLink.ts";

// EARLY_FINAL_WAVE_POST is read with this. It checks the text only and never asks
// X: a link naming another account is refused, but who wrote the post is not checked.
const ID = "2126000000000000001";

test("a link naming Writ_Fi, or X's i/status form, gives its id", () => {
  for (const link of [
    `https://x.com/Writ_Fi/status/${ID}`,
    `https://x.com/writ_fi/status/${ID}?s=20`,
    `https://twitter.com/Writ_Fi/status/${ID}`,
    `https://mobile.twitter.com/Writ_Fi/status/${ID}/`,
    `x.com/Writ_Fi/status/${ID}#m`,
    `https://x.com/i/status/${ID}`,
    `https://x.com/i/web/status/${ID}`,
    `  https://x.com/Writ_Fi/status/${ID}\n`,
  ]) {
    assert.equal(postIdFromSetting(link, "Writ_Fi"), ID, link);
  }
});

test("a bare id is taken as given: its author is not checked", () => {
  assert.equal(postIdFromSetting(ID, "Writ_Fi"), ID);
  assert.equal(postIdFromSetting(` ${ID} `, "Writ_Fi"), ID);
});

test("a link naming another account, or anything that is not a status link, gives nothing", () => {
  for (const raw of [
    `https://x.com/someone/status/${ID}`,
    `https://x.com/Writ_Fi_fan/status/${ID}`,
    "https://x.com/Writ_Fi",
    `https://evilx.com/Writ_Fi/status/${ID}`,
    "https://x.com/Writ_Fi/status/abc",
    "",
    "soon",
  ]) {
    assert.equal(postIdFromSetting(raw, "Writ_Fi"), null, raw);
  }
});
