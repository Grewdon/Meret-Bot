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

  return {
    brand: String(parsed.brand ?? "").trim(),
    maxPerRun: Number.isInteger(parsed.maxPerRun) && parsed.maxPerRun > 0
      ? Math.min(parsed.maxPerRun, 10)
      : 5,
    maxAgeDays: Number.isInteger(parsed.maxAgeDays) && parsed.maxAgeDays > 0
      ? Math.min(parsed.maxAgeDays, 365)
      : 0,
    sources: normalized,
    archipelago: normalizedRooms,
  };
}
