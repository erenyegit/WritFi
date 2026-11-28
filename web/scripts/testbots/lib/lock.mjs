// One bot process per state directory, so two never send from the same
// wallets: a lock file with the process's id, its machine and a heartbeat it
// renews. A second process refuses to start while the first is alive on this
// machine, however late its heartbeat (a process slowed down by a loaded
// machine is still alive), or while its heartbeat is fresh on another machine
// (another container on a shared volume). Only a lock whose process is gone, or
// whose heartbeat stopped, is taken over. A lock with this process's own id on
// this machine cannot be told apart from another container's with the same
// hostname (in a container every start is pid 1): its heartbeat decides, as
// for another machine. The owner checks, by a token of its own, that it still
// holds the lock before every transaction, and stops once it does not.
// Two processes with different state directories are not stopped here; the
// bot pauses a wallet when another sender shows on chain (lib/engine.mjs).
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { atomicWrite } from "./pending.mjs";

/** A heartbeat older than this is a process that has stopped. */
export const STALE_AFTER_MS = 90_000;
export const BEAT_EVERY_MS = 20_000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/** A lock held on this machine by another process id: its process can be looked up. */
const sameMachine = (other, { host, pid }) => other.host === host && other.pid !== pid;

/**
 * Whether the lock `other` still belongs to a running process: on this
 * machine, while its process exists, heartbeat or not; otherwise while its
 * heartbeat is fresh, as nothing else can be seen from here. A lock with this
 * process's own id (`pid`) on this machine is either an earlier run's or
 * another container's: only its heartbeat tells.
 */
export function isLive(other, { now, host, pid = process.pid }) {
  if (!other || typeof other.pid !== "number" || typeof other.beat !== "number") return false;
  if (sameMachine(other, { host, pid })) return alive(other.pid);
  return now - other.beat < STALE_AFTER_MS;
}

/**
 * Takes the lock, waiting up to `waitMs` for a heartbeat that may be stopping
 * (a redeploy, a restart after a crash). Throws when another process holds it.
 */
export async function takeLock(stateDir, { waitMs = STALE_AFTER_MS + 10_000, host = os.hostname(), pid = process.pid } = {}) {
  const file = path.join(stateDir, "bot.lock");
  const startedAt = new Date().toISOString();
  // Ownership is this token's, not the process id's: two containers can both be pid 1 on one hostname.
  const token = randomUUID();
  const body = () => JSON.stringify({ pid, host, startedAt, token, beat: Date.now() });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        writeSync(fd, body());
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const owns = () => {
        try {
          return JSON.parse(readFileSync(file, "utf8")).token === token;
        } catch {
          return false;
        }
      };
      return {
        file,
        /** Still this process's lock. Checked before every transaction. */
        owns,
        /** Renews the heartbeat; false once the lock is someone else's. */
        beat: () => {
          if (!owns()) return false;
          atomicWrite(file, body());
          return true;
        },
        release: () => owns() && unlinkSync(file),
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    let other = null;
    try {
      other = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // cut short by a crash: nobody's
    }
    if (isLive(other, { now: Date.now(), host, pid })) {
      const why = `Another bot process runs the wallets in ${stateDir}: pid ${other.pid} on ${other.host}, since ${other.startedAt}. Stop it first; two would send over each other's transactions. If no bot runs, delete ${file}.`;
      // A process alive on this machine stays; a heartbeat may still stop within the wait.
      if (sameMachine(other, { host, pid }) || Date.now() >= until) throw new Error(why);
      await new Promise((r) => setTimeout(r, Math.min(1_000, Math.max(50, until - Date.now()))));
      continue;
    }
    try {
      unlinkSync(file);
    } catch {
      // someone else took it over first: try again
    }
  }
}
