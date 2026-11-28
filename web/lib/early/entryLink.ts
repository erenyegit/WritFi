/**
 * Showing and exporting a contest entry, which is kept exactly as sent
 * (contest.ts): any text, a link or not.
 *
 * - On a page the text is a link only when it is an absolute http(s) URL.
 *   Anything else is plain text: a scheme-less "x.com/…" would otherwise open
 *   as a path inside writ.fi, and javascript: and the like would run.
 * - The CSV carries the text as it was sent, quoted only as CSV needs (a
 *   comma, a quote, a line break), so reading the file back gives every field
 *   unchanged.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** The href to link the text with, or null to show it as plain text. */
export function safeHref(text: string): string | null {
  const t = text.trim();
  if (!/^https?:\/\//i.test(t)) return null;
  try {
    const url = new URL(t);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** One CSV field, RFC 4180: quoted, with quotes doubled, when it holds a comma, a quote or a line break. */
export function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export interface CsvEntry {
  x: string;
  xId: string;
  address: string;
  url: string;
  submittedAt: string;
}

/** The entries as CSV, oldest first as given, one row each, the text as sent. */
export function contestCsv(entries: readonly CsvEntry[]): string {
  const header = ["n", "x_handle", "x_id", "wallet", "quote_post", "submitted_at"];
  const rows = entries.map((e, i) => [i + 1, e.x, e.xId, e.address, e.url, e.submittedAt].map(csvCell).join(","));
  return [header.join(","), ...rows].join("\n");
}
