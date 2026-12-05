/**
 * Spots a raid without the privileged GUILD_MEMBERS intent: every MESSAGE_CREATE in a
 * guild carries member.joined_at, so a burst of messages from people who joined moments
 * ago is visible to the bot anyway.
 *
 * This only reports. It never deletes anything, because a burst of new members talking
 * is also what a friendly influx looks like; the alert is for a human to judge.
 */
export function createRaidWatch({
  members = 5,
  windowSeconds = 60,
  tenureHours = 24,
  cooldownSeconds = 600,
  now = Date.now,
} = {}) {
  const recent = [];
  let lastAlertAt = 0;
  const windowMs = Math.max(1, windowSeconds) * 1000;
  const tenureMs = Math.max(1, tenureHours) * 3600_000;

  /**
   * Feed one message in. Returns `{ members, windowSeconds }` when the burst is worth
   * reporting, otherwise null.
   */
  function observe(message) {
    const joinedAt = message?.member?.joined_at;
    const authorId = message?.author?.id;
    if (!joinedAt || !authorId || message.author?.bot) return null;

    const joined = Date.parse(joinedAt);
    if (!Number.isFinite(joined)) return null;

    const at = now();
    while (recent.length && recent[0].at < at - windowMs) recent.shift();
    recent.push({ id: authorId, at, fresh: at - joined <= tenureMs });

    const fresh = new Set(recent.filter((entry) => entry.fresh).map((entry) => entry.id));
    if (fresh.size < members) return null;
    // One report per burst, not one per message in it.
    if (at - lastAlertAt < Math.max(1, cooldownSeconds) * 1000) return null;
    lastAlertAt = at;
    return { members: [...fresh], windowSeconds: Math.round(windowMs / 1000) };
  }

  return { observe };
}
