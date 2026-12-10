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

/** Discord's own epoch, which every snowflake counts its milliseconds from. */
const DISCORD_EPOCH_MS = 1420070400000n;

function count(text, pattern) {
  const found = text.match(pattern);
  return found ? found.length : 0;
}

/** Lowercased and whitespace-collapsed, so "Hi  there" and "hi there" count as repeats. */
function normalize(text) {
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
 * Blocklist matching starts at a word boundary and then runs on, so "damn" also catches
 * "damned" and "damning" but not "condemn", and "ass" never fires on "class". A plain
 * substring test would delete innocent messages, and a word added with /meret word must
 * not need a regex to be safe.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

let wordCache = { key: null, patterns: [] };

function wordPatterns(words) {
  const key = words.join("\u0000");
  if (wordCache.key === key) return wordCache.patterns;
  const patterns = words.map((word) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}`, "iu"));
  wordCache = { key, patterns };
  return patterns;
}

/**
 * True when a link in the text points at a blocked domain. The image check only sees
 * attachments, so a bare link to an adult site needs this rule of its own.
 * A host matches its own domain and any subdomain (de.pornhub.com), never a lookalike
 * that merely ends in the same letters (notpornhub.com), because the dot is required.
 */
function hasBlockedDomain(content, domains) {
  const list = Array.isArray(domains) ? domains : [];
  const text = String(content ?? "").toLowerCase();
  if (!list.length || !text) return false;
  const hosts = text.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? [];
  return hosts.some((host) => list.some((domain) => host === domain || host.endsWith(`.${domain}`)));
}

/** True when the text uses a blocklisted word. */
function hasBlockedWord(content, words) {
  const list = Array.isArray(words) ? words : [];
  const text = String(content ?? "");
  if (!list.length || !text) return false;
  return wordPatterns(list).some((pattern) => pattern.test(text));
}

/** When a Discord account was made, read from its id; null when the id is not a snowflake. */
function accountCreatedAt(userId) {
  try {
    const id = BigInt(String(userId ?? ""));
    if (id <= 0n) return null;
    return new Date(Number((id >> 22n) + DISCORD_EPOCH_MS));
  } catch {
    return null;
  }
}

/** Account age in days, or null. */
function accountAgeDays(userId, now = Date.now()) {
  const created = accountCreatedAt(userId);
  if (!created) return null;
  return (now - created.getTime()) / 86400000;
}

/** "6 hours" or "2 days", for the reason line a moderator reads. */
function ageText(days) {
  if (days < 2) {
    const hours = Math.max(1, Math.round(days * 24));
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const whole = Math.floor(days);
  return `${whole} day${whole === 1 ? "" : "s"}`;
}

/**
 * What the gateway has actually read since it started, so /meret status can say whether
 * messages arrive with text. A bot whose Message Content intent is off sees empty
 * messages, and the only symptom of that is silence.
 */
export const readStats = { messages: 0, withText: 0 };

/** Counts one guild message from a person; bots do not count. */
export function noteMessage(message) {
  if (!message || message.author?.bot) return;
  readStats.messages += 1;
  if (typeof message.content === "string" && message.content.trim()) readStats.withText += 1;
}

/**
 * True when this message must not be judged at all: other bots (that includes this one's
 * own alerts), exempt members, members holding an exempt role, staff, exempt channels.
 * The image check asks the same question, so a picture from an admin is left alone just
 * like their words are.
 */
export function isExempt(message, rules, staff) {
  const authorId = message?.author?.id ?? "";
  if (!rules?.enabled || !authorId) return true;
  if (message.author?.bot) return true;
  if (rules.exemptUsers.includes(authorId)) return true;
  // Administrators, Manage Guild holders and the guild owner: the server says who runs
  // it, so nobody has to keep those role ids in config.json.
  if (staff?.skips(message)) return true;
  // The gateway sends message.member.roles for guild messages, so staff are recognised
  // by role and stay exempt even after they change nickname or add another role.
  const roles = Array.isArray(message.member?.roles) ? message.member.roles : [];
  const exemptRoles = rules.exemptRoles ?? [];
  if (exemptRoles.length && roles.some((roleId) => exemptRoles.includes(roleId))) return true;
  return rules.exemptChannels.includes(message.channel_id);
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
  if (isExempt(message, rules, staff)) return null;
  const roles = Array.isArray(message.member?.roles) ? message.member.roles : [];

  if (rules.blockInvites && INVITE.test(content)) {
    return { rule: "invite link", reason: "posted a Discord invite" };
  }

  if (hasBlockedDomain(content, rules.blockedDomains)) {
    return { rule: "blocked domain", reason: "posted a link to a blocked domain" };
  }

  if (hasBlockedWord(content, rules.blockedWords)) {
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

  // Last, so a message that breaks a stated rule is reported as that rule. A gate on new
  // accounts is what turns a raid of brand-new logins into a short timeout instead of a
  // night of cleanup; 0 in config.json turns it off.
  const minAccountDays = Number(rules.minAccountDays ?? 0);
  if (minAccountDays > 0) {
    // A member who already holds a role was let in by someone, so the gate is for the
    // stranger with a brand-new account. @everyone is on every member and does not count.
    const holdsRole = roles.some((roleId) => roleId !== message.guild_id);
    const age = holdsRole ? null : accountAgeDays(authorId);
    if (age !== null && age < minAccountDays) {
      return {
        rule: "young account",
        reason: `account is ${ageText(age)} old; the server asks for at least ${minAccountDays} day${minAccountDays === 1 ? "" : "s"}`,
      };
    }
  }

  return null;
}
