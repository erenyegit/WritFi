// node --test web/tests  (Node 22.6+ strips the TypeScript types itself)
//
// A contest entry is kept exactly as sent (contest.ts). Pages link it only
// when it is an absolute http(s) URL; the CSV carries it unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import { contestCsv, csvCell, safeHref } from "../lib/early/entryLink.ts";

test("an absolute http or https link is linked", () => {
  assert.equal(
    safeHref("https://x.com/someone/status/2127000000000000101?s=20"),
    "https://x.com/someone/status/2127000000000000101?s=20",
  );
  assert.equal(safeHref("http://example.com/a?b=1"), "http://example.com/a?b=1");
  assert.equal(safeHref("HTTPS://X.COM/someone/status/1"), "https://x.com/someone/status/1");
  // Spaces around the link stay out of the href; the text shown is the text as sent.
  assert.equal(safeHref("  https://x.com/someone/status/1  "), "https://x.com/someone/status/1");
});

test("anything else is plain text: no scheme, another scheme, not a link", () => {
  for (const text of [
    // With no scheme a link would open as a path inside writ.fi.
    "x.com/someone/status/2127000000000000101",
    "  x.com/someone/status/2127000000000000101  ",
    "www.x.com/someone/status/1",
    "//x.com/someone/status/1",
    "/early",
    // Another scheme could run or open something else.
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "ftp://example.com/file",
    "mailto:someone@example.com",
    // Not a link at all.
    "https://",
    "https//x.com/someone/status/1",
    "https:\\\\x.com\\someone",
    "my quote post is pinned on my profile",
    "",
  ]) {
    assert.equal(safeHref(text), null, JSON.stringify(text));
  }
});

/** An RFC 4180 reader, to read the file back as a spreadsheet would. */
function readCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

const HEADER = ["n", "x_handle", "x_id", "wallet", "quote_post", "submitted_at"];

test("the CSV reads back to every entry exactly as sent", () => {
  const entries = [
    ["https://x.com/one/status/2127000000000000101?s=20"],
    ["  x.com/two/status/2127000000000000201  "],
    ['my post, "the best one"\nhttps://x.com/three/status/3'],
    ["=HYPERLINK(\"https://example.com\")"],
    ["javascript:alert(1)"],
    ["line\r\nbreak"],
  ].map(([url], i) => ({
    x: `writer_${i + 1}`,
    xId: `19770000000000000${i + 1}`,
    address: `0x${String(i + 1).repeat(40)}`,
    url,
    submittedAt: `2026-11-28T1${i}:00:00.000Z`,
  }));
  const rows = readCsv(contestCsv(entries));
  assert.deepEqual(rows[0], HEADER);
  assert.deepEqual(
    rows.slice(1),
    entries.map((e, i) => [String(i + 1), e.x, e.xId, e.address, e.url, e.submittedAt]),
  );
});

test("with no entries the CSV is its header", () => {
  assert.equal(contestCsv([]), HEADER.join(","));
});

test("a CSV field is quoted only when it has to be, and otherwise left as it is", () => {
  assert.equal(csvCell("https://x.com/one/status/1"), "https://x.com/one/status/1");
  assert.equal(csvCell("  spaced  "), "  spaced  ");
  assert.equal(csvCell("=1+1"), "=1+1");
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("line\nbreak"), '"line\nbreak"');
  assert.equal(csvCell("cr\rhere"), '"cr\rhere"');
  assert.equal(csvCell(7), "7");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
});
