/**
 * Slash commands, so the day-to-day knobs live in Discord instead of in config.json on a
 * phone that has to redeploy before a threshold can change.
 *
 * The changes are applied to the running moderation object and written to an overrides
 * file next to the state file, which is on storage that survives a redeploy. config.json
 * stays the source of truth for everything else, and its `exemptRoles` still wins on a
 * fresh host where the overrides file is missing.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOM_EVENTS, parseRoomUrl } from "./archipelago.js";
import { loadConfig } from "./config.js";
import { readStats } from "./moderation.js";

const API = "https://discord.com/api/v10";
const CONFIG_FILE = fileURLToPath(new URL("../config.json", import.meta.url));

/** Administrator and Manage Guild: who may retune the bot. */
const STAFF_PERMISSIONS = (1n << 3n) | (1n << 5n);

/** The bot's own id, which is the first part of its token in base64. */
export function applicationIdFromToken(token) {
  try {
    const decoded = Buffer.from(String(token ?? "").split(".")[0] ?? "", "base64url").toString("latin1");
    return /^\d{17,20}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export const COMMANDS = [
  {
    name: "meret",
    description: "Meret status and moderation settings",
    options: [
      { type: 1, name: "status", description: "Is Meret connected, and what is it enforcing?" },
      {
        type: 1,
        name: "exempt-role",
        description: "Never action members holding a role",
        options: [
          {
            type: 3,
            name: "action",
            description: "Add the role to the exempt list, or remove it",
            required: true,
            choices: [
              { name: "add", value: "add" },
              { name: "remove", value: "remove" },
            ],
          },
          { type: 8, name: "role", description: "The role to exempt", required: true },
        ],
      },
      {
        type: 1,
        name: "threshold",
        description: "Change one moderation limit",
        options: [
          {
            type: 3,
            name: "setting",
            description: "Which limit",
            required: true,
            choices: [
              { name: "mentions", value: "mentions" },
              { name: "emoji", value: "emoji" },
              { name: "spam repeats", value: "spam" },
            ],
          },
          { type: 4, name: "value", description: "The new limit", required: true },
        ],
      },
      {
        type: 1,
        name: "room",
        description: "Follow a different Archipelago room, or stop following one",
        options: [
          {
            type: 3,
            name: "action",
            description: "Follow a room (default) or stop following the current one",
            required: false,
            choices: [
              { name: "follow", value: "follow" },
              { name: "stop", value: "stop" },
            ],
          },
          {
            type: 3,
            name: "url",
            description: "The room page, https://archipelago.gg/room/<id>",
            required: false,
          },
          {
            type: 7,
            name: "channel",
            description: "Where the updates go (default: the channel in use now)",
            required: false,
          },
          { type: 3, name: "name", description: "Label in the embed header", required: false },
        ],
      },
    ],
  },
];

function headersFor(token, userAgent) {
  return {
    authorization: `Bot ${token}`,
    "user-agent": userAgent,
    "content-type": "application/json",
  };
}

/** Registers /meret. Global commands can take up to an hour to appear the first time. */
export async function registerCommands({
  token,
  applicationId = applicationIdFromToken(token),
  fetchImpl = fetch,
  userAgent = "meret",
  log = () => {},
  warn = () => {},
} = {}) {
  if (!applicationId) {
    warn("[commands] could not work out the application id from the token; slash commands not registered");
    return false;
  }
  try {
    const response = await fetchImpl(`${API}/applications/${applicationId}/commands`, {
      method: "PUT",
      headers: headersFor(token, userAgent),
      body: JSON.stringify(COMMANDS),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      warn(`[commands] Discord rejected the command registration (HTTP ${response.status})`);
      return false;
    }
    log("[commands] /meret registered");
    return true;
  } catch (error) {
    warn(`[commands] could not register /meret: ${error.message}`);
    return false;
  }
}

/** Puts saved overrides back onto a freshly loaded moderation block. */
export function applyOverrides(moderation, overrides = {}) {
  if (!moderation) return moderation;
  if (Array.isArray(overrides.exemptRoles)) moderation.exemptRoles = [...overrides.exemptRoles];
  if (Number.isFinite(overrides.maxMentions)) moderation.maxMentions = overrides.maxMentions;
  if (Number.isFinite(overrides.maxEmoji)) moderation.maxEmoji = overrides.maxEmoji;
  if (Number.isFinite(overrides.spamRepeats)) moderation.spam.repeatCount = overrides.spamRepeats;
  return moderation;
}

export async function loadOverrides(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function saveOverrides(file, overrides) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(overrides, null, 2)}\n`, "utf8");
}

const clamp = (value, min, max) => Math.min(Math.max(Math.round(value), min), max);

/**
 * Answers /meret. `status` is supplied by the gateway so the reply reports the live
 * process instead of a fresh probe.
 */
export function createCommandHandler({
  moderation,
  overrides = {},
  saveOverrides: persist,
  status,
  fetchImpl = fetch,
  userAgent = "meret",
  log = () => {},
  warn = () => {},
  token,
} = {}) {
  async function reply(interaction, content) {
    const url = `${API}/interactions/${interaction.id}/${interaction.token}/callback`;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": userAgent },
        body: JSON.stringify({ type: 4, data: { content: String(content).slice(0, 1900), flags: 64 } }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) warn(`[commands] could not answer an interaction (HTTP ${response.status})`);
    } catch (error) {
      warn(`[commands] could not answer an interaction: ${error.message}`);
    }
  }

  function parse(interaction) {
    const [sub] = interaction?.data?.options ?? [];
    const values = {};
    for (const option of sub?.options ?? []) values[option.name] = option.value;
    return { name: sub?.name ?? "", values };
  }

  function mayUse(interaction) {
    try {
      return (BigInt(interaction?.member?.permissions ?? "0") & STAFF_PERMISSIONS) !== 0n;
    } catch {
      return false;
    }
  }

  function thresholdLine() {
    return `${moderation.maxMentions} mentions, ${moderation.maxEmoji} emoji, ${moderation.spam.repeatCount} repeats in ${moderation.spam.windowSeconds}s`;
  }

  /**
   * The room the next check will follow: the one saved with /meret, else the first one in
   * config.json. Reading config.json here keeps the reply honest on a fresh host.
   */
  async function activeRoom() {
    if (overrides.archipelago?.url) return { ...overrides.archipelago, source: "set with /meret" };
    try {
      const config = await loadConfig(CONFIG_FILE);
      const room = config.archipelago?.[0];
      if (room) return { ...room, source: "from config.json" };
    } catch {
      // A broken config.json is reported by the checks themselves.
    }
    return null;
  }

  async function handleRoom(interaction, values) {
    if (values.action === "stop") {
      delete overrides.archipelago;
      await persist?.(overrides);
      await reply(
        interaction,
        "Meret no longer follows an Archipelago room. Start again with `/meret room url:<link>`.",
      );
      return;
    }

    let target;
    try {
      target = parseRoomUrl(values.url);
    } catch (error) {
      await reply(interaction, `That room link ${error.message}`);
      return;
    }

    const current = await activeRoom();
    const channel = String(values.channel ?? "").trim() || String(current?.channel ?? "");
    if (!/^\d{5,25}$/.test(channel)) {
      await reply(
        interaction,
        "I need the channel for this room: `/meret room url:<link> channel:<#channel>`.",
      );
      return;
    }

    overrides.archipelago = {
      id: current?.id ?? "grewdon-room",
      url: target.url,
      name: String(values.name ?? "").trim() || current?.name || "Archipelago room",
      channel,
      events: Array.isArray(current?.events) && current.events.length ? [...current.events] : [...ROOM_EVENTS],
      mentions: Array.isArray(current?.mentions) ? [...current.mentions] : [],
    };
    await persist?.(overrides);
    log(`[commands] room set to ${target.url} for channel ${channel}`);
    await reply(
      interaction,
      [
        `Following ${target.url} now, and posting to <#${channel}>.`,
        "The next check records where the room stands and posts nothing, so its backlog is not dumped.",
        "After that it posts new items, finished goals, new hints and a port change.",
        "This is saved beside the state file, so a restart or redeploy keeps it.",
      ].join("\n"),
    );
  }

  async function handle(interaction) {
    if (interaction?.type !== 2) return;
    const { name, values } = parse(interaction);
    const who = interaction?.member?.user?.username ?? interaction?.user?.username ?? "someone";
    log(`[commands] /meret ${name} from ${who}`);
    if (!mayUse(interaction)) {
      await reply(interaction, "Only Administrators and Manage Server holders can use /meret.");
      return;
    }
    // A room is not a moderation setting, so it works with moderation turned off too.
    if (name === "room") {
      await handleRoom(interaction, values);
      return;
    }
    if (!moderation) {
      await reply(interaction, "Live moderation is off, so there is nothing to configure.");
      return;
    }

    if (name === "status") {
      const live = status?.() ?? {};
      const cached = Array.isArray(live.staff) ? live.staff[0] : null;
      const room = await activeRoom();
      await reply(
        interaction,
        [
          `**Meret** — ${live.state ?? "unknown"}${live.presence ? `, presence \`${live.presence}\`` : ""}`,
          `moderation: \`${moderation.action}\` — ${moderation.exemptUsers.length} exempt user(s), ${moderation.exemptRoles.length} exempt role(s), ${moderation.exemptChannels.length} exempt channel(s)`,
          `limits: ${thresholdLine()}`,
          `messages read: ${readStats.messages} (${readStats.withText} with text)` +
            (readStats.messages > 0 && readStats.withText === 0
              ? " — no text is arriving, so turn on the Message Content intent in the Developer Portal"
              : ""),
          cached
            ? `staff: ${cached.roles} role(s) with Administrator or Manage Guild (read ${cached.ageSeconds}s ago)`
            : "staff: role list not read yet",
          room
            ? `room: ${room.url} → <#${room.channel}> (${room.source})`
            : "room: none — set one with /meret room url:<link>",
          live.lastCheck
            ? `last feed check: ${live.lastCheck.finishedAt} (exit ${live.lastCheck.code})`
            : "last feed check: none yet",
        ].join("\n"),
      );
      return;
    }

    if (name === "exempt-role") {
      const role = String(values.role ?? "");
      if (!/^\d{5,25}$/.test(role)) {
        await reply(interaction, "That is not a role id I can use.");
        return;
      }
      const roles = new Set(moderation.exemptRoles);
      if (values.action === "add") roles.add(role);
      else roles.delete(role);
      moderation.exemptRoles = [...roles];
      overrides.exemptRoles = moderation.exemptRoles;
      await persist?.(overrides);
      await reply(
        interaction,
        `${values.action === "add" ? "Added" : "Removed"} <@&${role}>. ${roles.size} exempt role(s) now; this survives a restart.` +
          "\nRoles with Administrator or Manage Guild are already skipped automatically.",
      );
      return;
    }

    if (name === "threshold") {
      const value = Number(values.value);
      if (!Number.isInteger(value)) {
        await reply(interaction, "Give me a whole number.");
        return;
      }
      if (values.setting === "mentions") {
        moderation.maxMentions = clamp(value, 1, 50);
        overrides.maxMentions = moderation.maxMentions;
      } else if (values.setting === "emoji") {
        moderation.maxEmoji = clamp(value, 1, 50);
        overrides.maxEmoji = moderation.maxEmoji;
      } else if (values.setting === "spam") {
        moderation.spam.repeatCount = clamp(value, 2, 20);
        overrides.spamRepeats = moderation.spam.repeatCount;
      } else {
        await reply(interaction, "I do not know that setting.");
        return;
      }
      await persist?.(overrides);
      await reply(interaction, `Updated. Limits are now ${thresholdLine()}.`);
      return;
    }

    await reply(interaction, "I do not know that subcommand.");
  }

  return { handle, token };
}
