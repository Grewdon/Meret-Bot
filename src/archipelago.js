/**
 * Archipelago room tracking, the part of ArchipelagoSphereTracker that follows a
 * multiworld room's progress. It reads the public WebHost APIs the same way that
 * bot does:
 *
 *   GET /api/room_status/<room>      players, tracker id, port, last activity
 *   GET /api/tracker/<tracker>       received items, checks, hints, goals
 *   GET /api/static_tracker/<tracker> location totals and the datapackage (names)
 *
 * There is no game connection here: an item arrives in Discord on the next poll
 * after the WebHost has written it (its tracker data is cached for a minute).
 */
import { USER_AGENT, truncate } from "./util.js";
import { allowedMentions } from "./discord.js";

const JSON_HEADERS = { accept: "application/json", "user-agent": USER_AGENT };
const REQUEST_TIMEOUT = 30000;

/** Everything a room can announce; "events" in config.json narrows this down. */
export const ROOM_EVENTS = ["items", "goals", "hints", "port"];

// Archipelago's ClientStatus: 0 unknown, 5 connected, 10 ready, 20 playing, 30 goal.
const GOAL_STATUS = 30;
const MAX_LINES = 15;
const MAX_HINT_KEYS = 2000;

const STYLE = {
  items: { color: 0x00b0f4, title: "🎁 New items" },
  goals: { color: 0xf1c40f, title: "🏁 Goal complete" },
  hints: { color: 0x9b59b6, title: "💡 New hints" },
  port: { color: 0x95a5a6, title: "🔌 Port changed" },
};

/**
 * Turns "https://archipelago.gg/room/<id>" into the origin plus room id. The API
 * lives at the host root, so the room page has to be a well-formed URL we can trim.
 */
export function parseRoomUrl(value) {
  const raw = String(value ?? "").trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`must be a full URL such as https://archipelago.gg/room/<id>.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`must start with http:// or https://.`);
  }
  if (url.username || url.password) throw new Error(`must not contain a username or password.`);
  if (url.search || url.hash) {
    throw new Error(`must not have a query string or fragment; use https://host/room/<id>.`);
  }
  const match = url.pathname.replace(/\/+$/, "").match(/^\/room\/([0-9a-z-]{6,64})$/i);
  if (!match) throw new Error(`must look like https://archipelago.gg/room/<id> (got "${raw}").`);
  return { base: url.origin, roomId: match[1], url: `${url.origin}/room/${match[1]}` };
}

async function fetchJson(url, what) {
  let response;
  try {
    response = await fetch(url, { headers: JSON_HEADERS, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
  } catch (error) {
    const reason = error.name === "TimeoutError" ? "timed out" : error.message;
    throw new Error(`could not reach ${what}: ${reason}`);
  }
  const body = await response.text();
  if (!response.ok) {
    const hint = response.status === 404 ? " (wrong room id, or the room expired or is private)" : "";
    throw new Error(`${what} answered HTTP ${response.status}${hint}`);
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${what} returned a web page instead of JSON; check the room URL`);
  }
}

function nameTable(datapackage, field) {
  const byGame = new Map();
  if (!datapackage || typeof datapackage !== "object") return byGame;
  for (const [game, pack] of Object.entries(datapackage)) {
    const table = pack?.[field];
    if (!table || typeof table !== "object") continue;
    const names = new Map();
    for (const [name, id] of Object.entries(table)) {
      const value = Number(id);
      if (Number.isInteger(value)) names.set(value, name);
    }
    byGame.set(game, names);
  }
  return byGame;
}

function lookupName(table, game, id) {
  return table.get(game)?.get(Number(id)) ?? `#${id}`;
}

function buildSnapshot({ status, runtime, statics, tracker }) {
  const roomPlayers = Array.isArray(status?.players) ? status.players : [];

  const names = new Map();
  roomPlayers.forEach((entry, index) => {
    const name = Array.isArray(entry) ? entry[0] : entry?.name;
    if (name) names.set(index + 1, String(name));
  });

  const games = new Map();
  for (const entry of statics?.player_game ?? []) {
    if (entry?.game !== undefined) games.set(Number(entry.player), String(entry.game));
  }
  roomPlayers.forEach((entry, index) => {
    const game = Array.isArray(entry) ? entry[1] : entry?.game;
    if (game && !games.has(index + 1)) games.set(index + 1, String(game));
  });

  const aliases = new Map();
  for (const entry of runtime?.aliases ?? []) {
    if (entry?.alias) aliases.set(Number(entry.player), String(entry.alias));
  }

  const totals = new Map();
  for (const entry of statics?.player_locations_total ?? []) {
    totals.set(Number(entry.player), Number(entry.total_locations) || 0);
  }

  const checks = new Map();
  for (const entry of runtime?.player_checks_done ?? []) {
    if (Array.isArray(entry?.locations)) checks.set(Number(entry.player), entry.locations.length);
  }

  const statuses = new Map();
  for (const entry of runtime?.player_status ?? []) {
    statuses.set(Number(entry.player), Number(entry.status) || 0);
  }

  const itemNames = nameTable(statics?.datapackage, "item_name_to_id");
  const locationNames = nameTable(statics?.datapackage, "location_name_to_id");

  // Each NetworkItem is [item id, location id, finding slot, flags]; the item is
  // named by the receiver's game and the location by the finder's game.
  const items = new Map();
  for (const entry of runtime?.player_items_received ?? []) {
    const slot = Number(entry?.player);
    if (!Number.isInteger(slot) || !Array.isArray(entry.items)) continue;
    const list = [];
    for (const item of entry.items) {
      if (!Array.isArray(item) || item.length < 3) continue;
      const [itemId, locationId, finder, flags] = item;
      list.push({
        id: Number(itemId),
        name: lookupName(itemNames, games.get(slot), itemId),
        location: lookupName(locationNames, games.get(Number(finder)), locationId),
        finder: names.get(Number(finder)) ?? `Slot ${finder}`,
        flags: Number(flags) || 0,
      });
    }
    items.set(slot, list);
  }

  // Each Hint is [receiving slot, finding slot, location id, item id, found, ...].
  const hints = new Map();
  for (const entry of runtime?.hints ?? []) {
    const slot = Number(entry?.player);
    if (!Number.isInteger(slot) || !Array.isArray(entry.hints)) continue;
    const list = [];
    for (const hint of entry.hints) {
      if (!Array.isArray(hint) || hint.length < 4) continue;
      const [receiver, finder, locationId, itemId, found] = hint;
      list.push({
        key: `${receiver}:${finder}:${locationId}:${itemId}`,
        receiver: names.get(Number(receiver)) ?? `Slot ${receiver}`,
        finder: names.get(Number(finder)) ?? `Slot ${finder}`,
        item: lookupName(itemNames, games.get(Number(receiver)), itemId),
        location: lookupName(locationNames, games.get(Number(finder)), locationId),
        found: found === true,
      });
    }
    hints.set(slot, list);
  }

  const slots = [];
  const known = new Set([
    ...names.keys(),
    ...games.keys(),
    ...checks.keys(),
    ...statuses.keys(),
    ...items.keys(),
  ]);
  for (const slot of [...known].sort((a, b) => a - b)) {
    const clientStatus = statuses.get(slot) ?? 0;
    slots.push({
      slot,
      name: aliases.get(slot) ?? names.get(slot) ?? `Slot ${slot}`,
      game: games.get(slot) ?? "",
      checks: checks.get(slot) ?? 0,
      total: totals.get(slot) ?? 0,
      status: clientStatus,
      goal: clientStatus === GOAL_STATUS,
      items: items.get(slot) ?? [],
      hints: hints.get(slot) ?? [],
    });
  }

  return {
    tracker,
    port: Number(status?.last_port) || 0,
    lastActivity: status?.last_activity ?? null,
    slots,
  };
}

/**
 * The static tracker carries only each game's datapackage checksum, and the name tables
 * live at /api/datapackage/<checksum>. Without them every item would post as "#3550",
 * so fetch the tables for the games that are missing them. A failure is not fatal: raw
 * ids still post, and the next check tries again.
 */
async function hydrateNames(base, statics) {
  const datapackage = statics?.datapackage;
  if (!datapackage || typeof datapackage !== "object") return;

  const pending = [];
  for (const pack of Object.values(datapackage)) {
    if (!pack || typeof pack !== "object") continue;
    const checksum = String(pack.checksum ?? "").trim();
    if (!checksum) continue;
    const items = Object.keys(pack.item_name_to_id ?? {}).length;
    const locations = Object.keys(pack.location_name_to_id ?? {}).length;
    if (items && locations) continue;
    pending.push({ pack, checksum });
  }

  await Promise.all(
    pending.map(async ({ pack, checksum }) => {
      try {
        const full = await fetchJson(`${base}/api/datapackage/${encodeURIComponent(checksum)}`, "the name list");
        if (full?.item_name_to_id) pack.item_name_to_id = full.item_name_to_id;
        if (full?.location_name_to_id) pack.location_name_to_id = full.location_name_to_id;
      } catch {
        // Names are a nicety; the ids in the message still make sense.
      }
    }),
  );
}

/** Reads one room's current state: room status, tracker and static tracker. */
export async function readRoom(room) {
  const target = parseRoomUrl(room.url);
  const status = await fetchJson(`${target.base}/api/room_status/${target.roomId}`, "the room status");
  const tracker = String(status?.tracker ?? "").trim();
  if (!tracker) throw new Error("the room has no tracker id yet; it may not be hosted or may not have started");

  const [runtime, statics] = await Promise.all([
    fetchJson(`${target.base}/api/tracker/${tracker}`, "the room tracker"),
    fetchJson(`${target.base}/api/static_tracker/${tracker}`, "the room's static tracker"),
  ]);
  await hydrateNames(target.base, statics);
  return buildSnapshot({ status, runtime, statics, tracker });
}

/**
 * Compares a snapshot with what the previous run stored. The first run only records
 * the baseline, so adding a room never dumps its whole history into the channel.
 */
export function diffRoom(snapshot, previous) {
  // A different tracker id means this is not the room we recorded. Comparing slot numbers
  // across two rooms would announce nonsense, so a new room only records its baseline.
  const sameRoom = Boolean(previous?.tracker) && previous.tracker === snapshot.tracker;
  const seeded = sameRoom && Boolean(previous?.slots && typeof previous.slots === "object");
  const before = seeded ? previous.slots : {};
  const knownHints = new Set(Array.isArray(previous?.hintKeys) ? previous.hintKeys : []);
  const events = { items: [], goals: [], hints: [], port: null };
  const slots = {};
  const hintKeys = [];

  for (const player of snapshot.slots) {
    const stored = before[player.slot] ?? null;
    const count = player.items.length;

    // A slot that already had items only announces what arrived since the last run.
    // A shrinking list (a rollback or rehost) is recorded quietly.
    if (seeded && stored && Number.isInteger(stored.items) && count > stored.items) {
      for (const item of player.items.slice(stored.items)) {
        events.items.push({ ...item, receiver: player.name, receiverGame: player.game });
      }
    }

    if (seeded && stored && player.goal && !stored.goal) events.goals.push(player);

    for (const hint of player.hints) {
      if (seeded && !knownHints.has(hint.key)) events.hints.push(hint);
      hintKeys.push(hint.key);
    }

    slots[player.slot] = {
      items: count,
      checks: player.checks,
      goal: player.goal,
      name: player.name,
    };
  }

  if (seeded && previous.port && snapshot.port && previous.port !== snapshot.port) {
    events.port = { from: previous.port, to: snapshot.port };
  }

  return {
    seeded,
    events,
    state: {
      tracker: snapshot.tracker,
      port: snapshot.port,
      checkedAt: new Date().toISOString(),
      slots,
      hintKeys: hintKeys.slice(-MAX_HINT_KEYS),
    },
  };
}

function listLines(entries, format) {
  const shown = entries.slice(0, MAX_LINES);
  const text = shown.map(format).join("\n");
  const rest = entries.length - shown.length;
  return rest > 0 ? `${text}\n_and ${rest} more_` : text;
}

function goalLine(slot) {
  const score = slot.total ? `${slot.checks}/${slot.total} checks` : `${slot.checks} checks`;
  const game = slot.game ? ` _(${slot.game})_` : "";
  return `• **${slot.name}** finished — ${score}${game}`;
}

function hintLine(hint) {
  const state = hint.found ? "found" : "not found yet";
  return `• **${hint.receiver}** needs **${hint.item}** — *${hint.location}* _(${hint.finder}, ${state})_`;
}

/** Builds one Discord message for the events of a run, or null when there are none. */
export function buildArchipelagoMessage(room, events, { brand = "" } = {}) {
  const enabled = new Set(room.events?.length ? room.events : ROOM_EVENTS);
  const author = { name: truncate(`🌐 ${room.name || "Archipelago"}`, 256) };
  const footer = { text: truncate(["Archipelago", brand].filter(Boolean).join(" • "), 2048) };
  const embeds = [];

  if (enabled.has("items") && events.items.length) {
    embeds.push({
      author,
      footer,
      title: STYLE.items.title,
      color: STYLE.items.color,
      description: truncate(
        listLines(
          events.items,
          (item) => `• **${item.name}** → **${item.receiver}** — *${item.location}* _(${item.finder})_`,
        ),
        4000,
      ),
    });
  }

  if (enabled.has("goals") && events.goals.length) {
    embeds.push({
      author,
      footer,
      title: STYLE.goals.title,
      color: STYLE.goals.color,
      description: truncate(listLines(events.goals, goalLine), 4000),
    });
  }

  if (enabled.has("hints") && events.hints.length) {
    embeds.push({
      author,
      footer,
      title: STYLE.hints.title,
      color: STYLE.hints.color,
      description: truncate(listLines(events.hints, hintLine), 4000),
    });
  }

  if (enabled.has("port") && events.port) {
    embeds.push({
      author,
      footer,
      title: STYLE.port.title,
      color: STYLE.port.color,
      description: `The room moved from port ${events.port.from} to ${events.port.to}. Everyone needs the new port to connect.`,
    });
  }

  if (!embeds.length) return null;

  const content = (room.mentions ?? []).join(" ");
  const message = { embeds, allowed_mentions: allowedMentions(room.mentions ?? []) };
  if (content) message.content = content;
  return message;
}

export function describeEvents(events) {
  const parts = [
    events.items.length ? `${events.items.length} new item(s)` : "",
    events.goals.length ? `${events.goals.length} goal(s)` : "",
    events.hints.length ? `${events.hints.length} new hint(s)` : "",
    events.port ? `port ${events.port.from} → ${events.port.to}` : "",
  ].filter(Boolean);
  return parts.join(", ") || "nothing new";
}
