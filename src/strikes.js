/**
 * How many times a member has been actioned lately, so a repeat offender gets a longer
 * timeout than a first slip.
 *
 * The counts are kept beside the state file, next to the /meret overrides, because every
 * redeploy and every crash restarts this process: in memory alone, an offender could
 * dodge the 1-day step by waiting for the next restart. Entries older than the reset
 * window are dropped on the way in and on the way out.
 */
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Somewhere that survives a redeploy: beside the state file, as the overrides are. */
function defaultFile() {
  const statePath = (process.env.STATE ?? "").trim();
  if (statePath) return path.join(path.dirname(statePath), "runtime-strikes.json");
  return path.join(ROOT, "runtime-strikes.json");
}

export function createStrikes({ resetHours = 24, now = Date.now, file = defaultFile() } = {}) {
  const windowMs = Math.max(1, resetHours) * 3600_000;
  const byUser = new Map(); // userId -> { count, at }
  let saveTimer = null;

  const withinWindow = (entry) =>
    entry && Number.isFinite(entry.at) && now() - entry.at <= windowMs;

  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      for (const [userId, entry] of Object.entries(saved ?? {})) {
        const at = Number(entry?.at);
        const total = Number(entry?.count);
        if (withinWindow({ at }) && Number.isFinite(total) && total > 0) {
          byUser.set(userId, { count: Math.min(Math.round(total), 100), at });
        }
      }
    } catch {
      // no file yet, or an unreadable one: start with no strikes rather than not start
    }
  }

  /** Strikes still within the window; an expired entry is dropped. */
  function count(userId) {
    const entry = byUser.get(userId);
    if (!entry) return 0;
    if (now() - entry.at > windowMs) {
      byUser.delete(userId);
      return 0;
    }
    return entry.count;
  }

  /** Records one more strike and returns the running total. */
  function hit(userId) {
    // A raid can bring many new ids; keep the file bounded by dropping the oldest.
    if (!byUser.has(userId) && byUser.size >= 500) {
      const oldest = [...byUser.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) byUser.delete(oldest[0]);
    }
    const next = count(userId) + 1;
    byUser.set(userId, { count: next, at: now() });
    scheduleSave();
    return next;
  }

  function prune() {
    for (const userId of [...byUser.keys()]) count(userId);
  }

  /** What goes in the file; expired members are dropped first. */
  function snapshot() {
    prune();
    return Object.fromEntries([...byUser.entries()].map(([userId, entry]) => [userId, { count: entry.count, at: entry.at }]));
  }

  /** One write a second later at most, so a burst of removals is one write. */
  function scheduleSave() {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void writeFile(file, `${JSON.stringify(snapshot(), null, 2)}\n`, "utf8").catch(() => {});
    }, 1000);
    saveTimer.unref?.();
  }

  return { hit, count, prune, snapshot };
}
