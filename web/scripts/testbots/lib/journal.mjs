// What the bots did, one JSON line per event, appended as it happens: every
// position written (with its transaction), every settlement (with the keeper's
// transaction and the outcome), every refusal and failure with its reason. The
// status page and the report read it; after a restart the bots read it again,
// and the chain stays the authority on which positions are open.
//
// Each line is flushed to disk before the bot goes on. A crash can still cut
// the last line short: on opening, such a line is ended with a newline, so it
// is skipped on its own and the next record starts a line of its own.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";

const KEEP_ERRORS = 500;
const plain = (_, v) => (typeof v === "bigint" ? v.toString() : v);

export function openJournal(stateDir) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "journal.jsonl");
  /** Position records by id, as strings. */
  const positions = new Map();
  const errors = [];
  const notes = [];
  let skipped = 0;

  const apply = (e) => {
    if (e.type === "opened" || e.type === "found") {
      positions.set(e.id, { ...positions.get(e.id), ...e, state: positions.get(e.id)?.state === "settled" ? "settled" : "open" });
    } else if (e.type === "settled") {
      positions.set(e.id, { ...positions.get(e.id), ...e, openedAt: positions.get(e.id)?.t ?? null, state: "settled" });
    } else if (e.type === "error") {
      errors.push(e);
      if (errors.length > KEEP_ERRORS) errors.shift();
    } else {
      notes.push(e);
      if (notes.length > KEEP_ERRORS) notes.shift();
    }
  };

  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        apply(JSON.parse(line));
      } catch {
        skipped++; // a line cut short by a crash
      }
    }
    if (text.length && !text.endsWith("\n")) appendFileSync(file, "\n", { mode: 0o600 });
  }

  return {
    file,
    positions,
    errors,
    notes,
    /** Lines that could not be read, cut short by a crash. */
    skipped,
    append(event) {
      const e = JSON.parse(JSON.stringify({ t: new Date().toISOString(), ...event }, plain));
      const fd = openSync(file, "a", 0o600);
      try {
        writeSync(fd, JSON.stringify(e) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      apply(e);
      return e;
    },
  };
}
