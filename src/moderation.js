/**
 * The rule checks behind live moderation, with no Discord calls in them, so the
 * gateway stays about the socket and these stay readable (and testable) on their own.
 *
 * A verdict is `{ rule, reason }` or null; the caller decides what to do with it.
 */

const INVITE = /(?:discord(?:app)?\.(?:gg|me)|discord(?:app)?\.com\/invite)\/[A-Za-z0-9-]{2,}/i;
const CUSTOM_EMOJI = /<a?:[A-Za-z0-9_]{2,}:\d{15,25}>/g;
const UNICODE_EMOJI = /\p{Extended_Pictographic}/gu;
const MENTION = /<@[!&]?\d{15,25}>/g;

function count(text, pattern) {
  const found = text.match(pattern);
  return found ? found.length : 0;
}

/** Lowercased and whitespace-collapsed, so "Hi  there" and "hi there" count as repeats. */
export function normalize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Remembers what each member said recently, to spot the same message posted over and over. */
export class FloodTracker {
  constructor({ repeatCount = 4, windowSeconds = 20 } = {}) {
    this.repeatCount = repeatCount;
    this.windowMs = windowSeconds * 1000;
    this.byUser = new Map();
  }

  /** How many times this member sent this same text inside the window, including now. */
  record(userId, text, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const recent = (this.byUser.get(userId) ?? []).filter((entry) => entry.at >= cutoff);
    recent.push({ text, at: now });
    // A burst of distinct messages should not grow this without limit.
    while (recent.length > 50) recent.shift();
    this.byUser.set(userId, recent);
    return recent.filter((entry) => entry.text === text).length;
  }

  /** Drops members who have gone quiet; safe to call now and then. */
  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [userId, entries] of this.byUser) {
      const kept = entries.filter((entry) => entry.at >= cutoff);
      if (kept.length) this.byUser.set(userId, kept);
      else this.byUser.delete(userId);
    }
  }
}

/**
 * What the gateway has actually read since it started, so /meret status can say whether
 * messages arrive with text. A bot whose Message Content intent is off sees empty
 * messages, and the only symptom of that is silence.
 */
export const readStats = { messages: 0, withText: 0, lastAt: null };

/** Counts one guild message from a person; bots do not count. */
export function noteMessage(message) {
  if (!message || message.author?.bot) return;
  readStats.messages += 1;
  readStats.lastAt = new Date().toISOString();
  if (typeof message.content === "string" && message.content.trim()) readStats.withText += 1;
}

/**
 * The first broken rule for one message, or null. `rules` is config.json's moderation
 * block as normalised by src/config.js; `flood` tracks repeats and may be omitted.
 * `staff` is an optional src/staff.js watch: it answers whether the sender runs the
 * server, so those messages are left alone without any list in config.json.
 */
export function checkMessage(message, rules, flood, staff) {
  const content = typeof message?.content === "string" ? message.content : "";
  const authorId = message?.author?.id ?? "";
  if (authorId) noteMessage(message);
  if (!rules?.enabled || !authorId || !content.trim()) return null;
  // Never act on other bots (that includes this one's own alerts), on exempt members,
  // on members holding an exempt role, or in exempt channels.
  if (message.author?.bot) return null;
  if (rules.exemptUsers.includes(authorId)) return null;
  // Administrators, Manage Guild holders and the guild owner: the server says who runs
  // it, so nobody has to keep those role ids in config.json.
  if (staff?.skips(message)) return null;
  // The gateway sends message.member.roles for guild messages, so staff are recognised
  // by role and stay exempt even after they change nickname or add another role.
  const roles = Array.isArray(message.member?.roles) ? message.member.roles : [];
  const exemptRoles = rules.exemptRoles ?? [];
  if (exemptRoles.length && roles.some((roleId) => exemptRoles.includes(roleId))) return null;
  if (rules.exemptChannels.includes(message.channel_id)) return null;

  if (rules.blockInvites && INVITE.test(content)) {
    return { rule: "invite link", reason: "posted a Discord invite" };
  }

  const lower = content.toLowerCase();
  if (rules.blockedWords.some((word) => lower.includes(word))) {
    return { rule: "blocked word", reason: "used a word on the blocklist" };
  }

  for (const { source, regex } of rules.regex) {
    if (regex.test(content)) return { rule: "blocked pattern", reason: `matched /${source}/` };
  }

  const mentions = count(content, MENTION);
  if (mentions > rules.maxMentions) {
    return { rule: "mention spam", reason: `${mentions} mentions in one message` };
  }

  const letters = content.match(/\p{L}/gu) ?? [];
  if (letters.length >= rules.maxCapsLength) {
    const capitals = letters.filter((letter) => letter !== letter.toLowerCase() && letter === letter.toUpperCase()).length;
    const percent = Math.round((capitals / letters.length) * 100);
    if (percent >= rules.maxCapsPercent) {
      return { rule: "shouting", reason: `${percent}% of ${letters.length} letters are capitals` };
    }
  }

  const emoji = count(content, CUSTOM_EMOJI) + count(content, UNICODE_EMOJI);
  if (emoji > rules.maxEmoji) {
    return { rule: "emoji spam", reason: `${emoji} emoji in one message` };
  }

  if (flood) {
    const repeats = flood.record(authorId, normalize(content));
    if (repeats >= rules.spam.repeatCount) {
      return {
        rule: "spam",
        reason: `same message ${repeats}× in ${Math.round(rules.spam.windowSeconds)}s`,
      };
    }
  }

  return null;
}
