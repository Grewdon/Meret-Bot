import { readFile } from "node:fs/promises";
import { ROOM_EVENTS, parseRoomUrl } from "./archipelago.js";

export const KINDS = ["youtube", "twitch", "social", "rss"];

function mentionsOf(value, where) {
  const raw = Array.isArray(value) ? value : [value ?? ""];
  const mentions = raw.map((entry) => String(entry ?? "").trim()).filter(Boolean);
  for (const mention of mentions) {
    if (mention === "@everyone" || mention === "@here") continue;
    if (!/^<@&\d{5,25}>$/.test(mention) && !/^<@!?\d{5,25}>$/.test(mention)) {
      throw new Error(
        `${where}.mention must be "@everyone", "@here", "<@&ROLE_ID>" or "<@USER_ID>"; an array is allowed for several pings.`,
      );
    }
  }
  return mentions;
}

function channelOf(value, where) {
  const channel = String(value ?? "").trim();
  if (channel && !/^\d{5,25}$/.test(channel)) {
    throw new Error(
      `${where}.channel must be the numeric channel id (Discord → right-click the channel → Copy Channel ID).`,
    );
  }
  return channel;
}

function eventsOf(value, where) {
  if (value === undefined) return [...ROOM_EVENTS];
  const raw = Array.isArray(value) ? value : [value];
  const events = raw.map((entry) => String(entry ?? "").trim().toLowerCase()).filter(Boolean);
  if (!events.length) {
    throw new Error(`${where}.events must name at least one of: ${ROOM_EVENTS.join(", ")}.`);
  }
  for (const event of events) {
    if (!ROOM_EVENTS.includes(event)) {
      throw new Error(`${where}.events has "${event}"; allowed values are ${ROOM_EVENTS.join(", ")}.`);
    }
  }
  return [...new Set(events)];
}

function roomOf(room, where) {
  if (!room || typeof room !== "object") throw new Error(`${where} must be an object.`);

  const id = String(room.id ?? "").trim();
  if (!id) throw new Error(`${where} needs an "id", a short unique name such as "grewdon-room".`);

  let target;
  try {
    target = parseRoomUrl(room.url);
  } catch (error) {
    throw new Error(`${where}.url ${error.message}`);
  }

  // Rooms must name their channel: unlike a feed source, they never fall back to
  // DISCORD_CHANNEL_ID, so multiworld traffic cannot land in the media channel by
  // accident just because the room block forgot its "channel".
  const channel = channelOf(room.channel, where);
  if (!channel) {
    throw new Error(
      `${where} needs "channel": the id of the channel this room posts in. Archipelago rooms never post to DISCORD_CHANNEL_ID, so pick a channel explicitly.`,
    );
  }

  return {
    id,
    url: target.url,
    name: String(room.name ?? id).trim() || id,
    mentions: mentionsOf(room.mention, where),
    channel,
    events: eventsOf(room.events, where),
  };
}

const MODERATION_ACTIONS = ["delete", "timeout", "shadow"];
// How the SFW API treats drawn pictures; see github.com/sfwbot/sfwapi-js.
const ART_POLICIES = ["same_as_photos", "allow", "block_from_1", "block_from_2", "block_from_3"];

function idsOf(value, where) {
  const raw = Array.isArray(value) ? value : [value ?? ""];
  return raw
    .map((entry) => String(entry ?? "").trim())
    .filter(Boolean)
    .map((id) => {
      if (!/^\d{5,25}$/.test(id)) throw new Error(`${where} must contain numeric ids only.`);
      return id;
    });
}

/**
 * The optional "moderation" block: the rules the gateway applies to each message.
 * Returns null when the block is absent, which leaves the bot reading nothing.
 */
function moderationOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("moderation must be an object.");

  const words = (Array.isArray(raw.blockedWords) ? raw.blockedWords : [])
    .map((word) => String(word ?? "").trim().toLowerCase())
    .filter(Boolean);
  if (words.length > 200) throw new Error("moderation.blockedWords can have at most 200 entries.");
  for (const word of words) {
    if (word.length > 60) {
      throw new Error(`moderation.blockedWords has an entry longer than 60 characters: "${word.slice(0, 20)}…".`);
    }
  }

  const patterns = [];
  for (const [index, entry] of (Array.isArray(raw.regex) ? raw.regex : []).entries()) {
    const source = String(entry ?? "").trim();
    if (!source) continue;
    try {
      // Kept without the g flag: a stateful lastIndex would make .test() skip matches.
      patterns.push({ source, regex: new RegExp(source, "i") });
    } catch (error) {
      throw new Error(`moderation.regex[${index}] is not a valid pattern: ${error.message}`);
    }
  }

  const action = String(raw.action ?? "delete").trim().toLowerCase();
  if (!MODERATION_ACTIONS.includes(action)) {
    throw new Error(`moderation.action must be one of: ${MODERATION_ACTIONS.join(", ")}.`);
  }

  const number = (value, fallback, min, max) =>
    Number.isFinite(Number(value)) ? Math.min(Math.max(Math.round(Number(value)), min), max) : fallback;

  const spam = raw.spam && typeof raw.spam === "object" ? raw.spam : {};
  // Escalation only turns on when it has steps to escalate through; each is minutes.
  const escalation = raw.escalation && typeof raw.escalation === "object" ? raw.escalation : null;
  const steps = (Array.isArray(escalation?.steps) ? escalation.steps : [])
    .map((minutes) => Number(minutes))
    .filter((minutes) => Number.isFinite(minutes) && minutes > 0)
    .slice(0, 5)
    .map((minutes) => Math.min(Math.max(Math.round(minutes), 1), 10080));
  const raid = raw.raid && typeof raw.raid === "object" ? raw.raid : {};
  const nsfw = raw.nsfw && typeof raw.nsfw === "object" ? raw.nsfw : {};
  const art = String(nsfw.art ?? "same_as_photos").trim().toLowerCase();
  if (!ART_POLICIES.includes(art)) {
    throw new Error(`moderation.nsfw.art must be one of: ${ART_POLICIES.join(", ")}.`);
  }

  return {
    enabled: raw.enabled !== false,
    logChannel: channelOf(raw.logChannel, "moderation"),
    action,
    timeoutMinutes: number(raw.timeoutMinutes, 10, 1, 10080),
    blockInvites: raw.blockInvites !== false,
    blockedWords: words,
    regex: patterns,
    maxMentions: number(raw.maxMentions, 6, 1, 50),
    maxCapsPercent: number(raw.maxCapsPercent, 70, 50, 100),
    maxCapsLength: number(raw.maxCapsLength, 12, 4, 200),
    maxEmoji: number(raw.maxEmoji, 12, 1, 50),
    spam: {
      repeatCount: number(spam.repeatCount, 4, 2, 20),
      windowSeconds: number(spam.windowSeconds, 20, 5, 600),
    },
    dmOffender: raw.dmOffender === true,
    escalation: {
      enabled: steps.length > 0 && escalation?.enabled !== false,
      steps,
      resetHours: number(escalation?.resetHours, 24, 1, 8760),
    },
    raid: {
      enabled: raid.enabled === true,
      members: number(raid.members, 5, 2, 50),
      windowSeconds: number(raid.windowSeconds, 60, 10, 600),
      tenureHours: number(raid.tenureHours, 24, 1, 720),
    },
    // Image checks cost one API credit each, so the hour is capped. 0 keeps them off
    // without deleting the block, and "blockLevel" 2 is "implied nudity and worse".
    nsfw: {
      enabled: nsfw.enabled === true,
      blockLevel: number(nsfw.blockLevel, 2, 1, 3),
      blockObjects: nsfw.blockObjects === true,
      art,
      maxPerMessage: number(nsfw.maxPerMessage, 3, 1, 6),
      maxPerHour: number(nsfw.maxPerHour, 60, 1, 500),
    },
    // 0 turns the new-account gate off; any other value is the age in days a member's
    // account needs before their messages are judged like everyone else's.
    minAccountDays: number(raw.minAccountDays, 0, 0, 365),
    exemptUsers: idsOf(raw.exemptUsers, "moderation.exemptUsers"),
    exemptRoles: idsOf(raw.exemptRoles, "moderation.exemptRoles"),
    exemptChannels: idsOf(raw.exemptChannels, "moderation.exemptChannels"),
  };
}

const RULE_NOTES = ["blocklist", "automod", "raid", "invites", "nsfw"];

/**
 * The optional "rules" block: the server's rules as text, plus which Meret lines belong
 * under each one. /meret rules renders it, so the published rules and the real limits
 * come from the same file.
 */
function rulesOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("rules must be an object.");
  const list = Array.isArray(raw.list) ? raw.list : [];
  if (!list.length) return null;

  const normalized = list.map((entry, index) => {
    const where = `rules.list[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${where} must be an object with "name" and "text".`);
    }
    const name = String(entry.name ?? "").trim();
    const text = String(entry.text ?? "").trim();
    if (!name) throw new Error(`${where} needs a "name", such as "Be Nice"`);
    if (!text) throw new Error(`${where} needs a "text": what the rule says.`);
    const notes = (Array.isArray(entry.notes) ? entry.notes : [entry.notes ?? ""])
      .map((note) => String(note ?? "").trim().toLowerCase())
      .filter(Boolean);
    for (const note of notes) {
      if (!RULE_NOTES.includes(note)) {
        throw new Error(`${where}.notes has "${note}"; allowed notes are ${RULE_NOTES.join(", ")}.`);
      }
    }
    return { name, text, notes: [...new Set(notes)] };
  });

  return {
    title: String(raw.title ?? "Rules").trim() || "Rules",
    color: Number.isInteger(raw.color) && raw.color >= 0 && raw.color <= 0xffffff ? raw.color : 0x5865f2,
    channel: channelOf(raw.channel, "rules"),
    list: normalized,
  };
}

export async function loadConfig(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`Cannot read ${file}. Create it first (see README.md for an example).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }

  const sources = Array.isArray(parsed?.sources) ? parsed.sources : [];
  const rooms = Array.isArray(parsed?.archipelago) ? parsed.archipelago : [];
  if (!sources.length && !rooms.length) {
    throw new Error(`${file} needs a non-empty "sources" array, or an "archipelago" array with at least one room.`);
  }

  const usedIds = new Set();
  const normalized = sources.map((source, index) => {
    const where = `sources[${index}]`;
    if (!source || typeof source !== "object") throw new Error(`${where} must be an object.`);

    const id = String(source.id ?? "").trim();
    if (!id) throw new Error(`${where} needs an "id", a short unique name such as "youtube".`);
    if (usedIds.has(id)) throw new Error(`${where} reuses the id "${id}".`);
    usedIds.add(id);

    const kind = String(source.kind ?? "rss").trim().toLowerCase();
    if (!KINDS.includes(kind)) {
      throw new Error(`${where}.kind must be one of: ${KINDS.join(", ")}.`);
    }

    const handle = String(source.handle ?? source.login ?? "").trim().replace(/^@/, "");
    if (kind === "twitch" && !handle) {
      throw new Error(`${where} needs "handle": your Twitch login name.`);
    }
    if (kind === "youtube" && !handle && !source.url) {
      throw new Error(`${where} needs "handle" (e.g. "@yourchannel") or a feed "url".`);
    }
    if ((kind === "social" || kind === "rss") && !source.url) {
      throw new Error(`${where} needs "url": the RSS/Atom feed address.`);
    }

    const maxPerRun = Number.isInteger(source.maxPerRun) && source.maxPerRun > 0
      ? Math.min(source.maxPerRun, 10)
      : undefined;

    const maxAgeDays = Number.isInteger(source.maxAgeDays) && source.maxAgeDays > 0
      ? Math.min(source.maxAgeDays, 365)
      : undefined;

    return {
      id,
      kind,
      // A parked source keeps its settings but is skipped, so a service that broke on its
      // own end does not make every run exit 1 until it is fixed or replaced.
      enabled: source.enabled !== false,
      name: String(source.name ?? id).trim() || id,
      handle,
      url: source.url ? String(source.url).trim() : "",
      mentions: mentionsOf(source.mention, where),
      channel: channelOf(source.channel, where),
      color: Number.isInteger(source.color) ? source.color : undefined,
      maxPerRun,
      maxAgeDays,
      announceOnFirstRun: source.announceOnFirstRun === true,
    };
  });

  const roomIds = new Set();
  const normalizedRooms = rooms.map((room, index) => {
    const where = `archipelago[${index}]`;
    const id = String(room?.id ?? "").trim();
    if (id && roomIds.has(id)) throw new Error(`${where} reuses the id "${id}".`);
    if (id) roomIds.add(id);
    return roomOf(room, where);
  });

  const moderation = moderationOf(parsed.moderation);
  const heartbeat = parsed.heartbeat && typeof parsed.heartbeat === "object" ? parsed.heartbeat : {};
  const alerts = parsed.alerts && typeof parsed.alerts === "object" ? parsed.alerts : {};

  // A source with "enabled": false keeps its settings but never reaches the poller, so a
  // feed whose service broke on its own end cannot make every run exit 1 while it waits.
  const parked = normalized.filter((source) => source.enabled === false);
  for (const source of parked) {
    console.log(`[${source.id}] disabled in config.json ("enabled": false); skipped`);
  }

  return {
    brand: String(parsed.brand ?? "").trim(),
    maxPerRun: Number.isInteger(parsed.maxPerRun) && parsed.maxPerRun > 0
      ? Math.min(parsed.maxPerRun, 10)
      : 5,
    maxAgeDays: Number.isInteger(parsed.maxAgeDays) && parsed.maxAgeDays > 0
      ? Math.min(parsed.maxAgeDays, 365)
      : 0,
    sources: normalized.filter((source) => source.enabled !== false),
    archipelago: normalizedRooms,
    rules: rulesOf(parsed.rules),
    moderation,
    heartbeat: {
      channel: channelOf(heartbeat.channel, "heartbeat"),
      hours: Number.isFinite(Number(heartbeat.hours))
        ? Math.min(Math.max(Math.round(Number(heartbeat.hours)), 1), 168)
        : 12,
    },
    alerts: {
      channel: channelOf(alerts.channel, "alerts"),
      after: Number.isFinite(Number(alerts.after))
        ? Math.min(Math.max(Math.round(Number(alerts.after)), 1), 50)
        : 3,
    },
  };
}
