/**
 * How many times a member has been actioned lately, so a repeat offender gets a longer
 * timeout than a first slip.
 *
 * In memory on purpose: a restart forgives, which is the friendlier direction to be
 * wrong in for a small server.
 */
export function createStrikes({ resetHours = 24, now = Date.now } = {}) {
  const windowMs = Math.max(1, resetHours) * 3600_000;
  const byUser = new Map(); // userId -> { count, at }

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
    const next = count(userId) + 1;
    byUser.set(userId, { count: next, at: now() });
    return next;
  }

  function prune() {
    for (const userId of [...byUser.keys()]) count(userId);
  }

  return { hit, count, prune };
}
