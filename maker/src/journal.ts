/**
 * The maker's durable record of its own orders. Every order is written here
 * (nonce and client order id) before it is sent, so an order on the book is
 * the maker's only if this file, or the operator's transition list, says so.
 * The file sits next to the session key (MAKER_SESSION_FILE), on the same
 * volume, and survives a maker restart; the matcher keeps the client order id
 * in its own log, so it survives a matcher restart too.
 *
 * The maker signs each order to expire at the series cutoff or 24 h after it
 * is placed, whichever is first, so entries older than KEEP_MS are dropped when
 * the file is opened.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { OpenOrder, Owns } from "./plan.ts";

export const KEEP_MS = 8 * 86_400_000;

export interface JournalEntry {
  account: string;
  nonce: string;
  tag: string;
  instrument: string;
  at: number;
}

export class OrderJournal {
  readonly file: string;
  readonly account: string;
  private readonly byNonce = new Map<string, JournalEntry>();
  /** Lines that could not be read (a write cut short by a crash). */
  skipped = 0;

  constructor(file: string, account: string, now = Date.now()) {
    this.file = file;
    this.account = account.toLowerCase();
    if (!existsSync(file)) return;
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    const keep: string[] = [];
    for (const line of lines) {
      let e: JournalEntry;
      try {
        e = JSON.parse(line);
      } catch {
        this.skipped++;
        continue;
      }
      if (typeof e?.nonce !== "string" || typeof e.tag !== "string" || typeof e.account !== "string" || !Number.isFinite(e.at)) {
        this.skipped++;
        continue;
      }
      if (now - e.at > KEEP_MS) continue;
      keep.push(line);
      if (e.account.toLowerCase() === this.account) this.byNonce.set(e.nonce, e);
    }
    // Rewrite without old or unreadable lines (a line cut short by a crash).
    if (keep.length !== lines.length) {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, keep.map((l) => l + "\n").join(""));
      renameSync(tmp, file);
    }
  }

  /** Record an order before it is sent. Throws if the file cannot be written: then the order is not sent. */
  record(nonce: bigint | string, tag: string, instrument: string, at = Date.now()) {
    const e: JournalEntry = { account: this.account, nonce: String(nonce), tag, instrument, at };
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify(e) + "\n");
    this.byNonce.set(e.nonce, e);
  }

  /** Did the maker place this order: is its nonce recorded here with the same client order id? */
  has(o: Pick<OpenOrder, "nonce" | "client_order_id">): boolean {
    const e = this.byNonce.get(o.nonce);
    return !!e && o.client_order_id === e.tag;
  }

  get size() {
    return this.byNonce.size;
  }
}

/**
 * The operator's transition list: nonces of orders placed by the maker
 * before it kept a journal, comma or space separated (MAKER_ADOPT_NONCES).
 * Anything that is not a whole number is refused, so a typo stops the maker
 * instead of adopting the wrong order.
 */
export function parseAdoptList(text: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (text ?? "").split(/[\s,]+/).filter(Boolean)) {
    if (!/^\d+$/.test(part)) throw new Error(`MAKER_ADOPT_NONCES: "${part}" is not an order nonce`);
    out.add(part);
  }
  return out;
}

/** The maker's orders: recorded in its journal, or listed for adoption by the operator. */
export function ownership(journal: OrderJournal, adopt: Set<string>): Owns {
  return (o) => journal.has(o) || adopt.has(o.nonce);
}
