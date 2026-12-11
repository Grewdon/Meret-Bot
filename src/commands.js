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
import { loadConfig } from "./config.js";
import { readStats } from "./moderation.js";
import { renderRules } from "./rules.js";
import { buildPreviewMessage, fetchPreview, parseLink } from "./linkpost.js";

const API = "https://discord.com/api/v10";
const CONFIG_FILE = fileURLToPath(new URL("../config.json", import.meta.url));

/** Administrator and Manage Guild: who may retune the bot. */
const STAFF_PERMISSIONS = (1n << 3n) | (1n << 5n);

/** Staff, plus Moderate Members: who may edit the blocklist or publish the rules. */
const MODERATOR_PERMISSIONS = STAFF_PERMISSIONS | (1n << 40n);

/** Channel types the rules embed can be posted in: text and announcement. */
const POSTABLE_TYPES = new Set([0, 5]);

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
              { name: "minimum account age in days (0 = off)", value: "age" },
            ],
          },
          { type: 4, name: "value", description: "The new limit", required: true },
        ],
      },
      {
        type: 1,
        name: "word",
        description: "Blocklist words, for staff and moderators",
        options: [
          {
            type: 3,
            name: "action",
            description: "add, remove or list",
            required: true,
            choices: [
              { name: "add", value: "add" },
              { name: "remove", value: "remove" },
              { name: "list", value: "list" },
            ],
          },
          { type: 3, name: "word", description: "The word or phrase (not needed for list)", required: false },
        ],
      },
      {
        type: 1,
        name: "post",
        description: "Announce one X or Instagram post, for staff and moderators",
        options: [
          {
            type: 3,
            name: "link",
            description: "The link to the X post or the Instagram post",
            required: true,
          },
          {
            type: 7,
            name: "channel",
            description: "Where to post it (default: the alerts channel)",
            required: false,
          },
        ],
      },
      {
        type: 1,
        name: "rules",
        description: "Post the rules from config.json, or preview them, for staff and moderators",
        options: [
          {
            type: 3,
            name: "action",
            description: "post (default) or preview",
            required: false,
            choices: [
              { name: "post", value: "post" },
              { name: "preview", value: "preview" },
            ],
          },
          {
            type: 7,
            name: "channel",
            description: "Where to post (default: the channel in config.json)",
            required: false,
          },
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
  if (Array.isArray(overrides.blockedWords)) moderation.blockedWords = [...overrides.blockedWords];
  if (Number.isFinite(overrides.maxMentions)) moderation.maxMentions = overrides.maxMentions;
  if (Number.isFinite(overrides.maxEmoji)) moderation.maxEmoji = overrides.maxEmoji;
  if (Number.isFinite(overrides.spamRepeats)) moderation.spam.repeatCount = overrides.spamRepeats;
  if (Number.isFinite(overrides.minAccountDays)) moderation.minAccountDays = overrides.minAccountDays;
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
  brand = "",
  defaultChannel = "",
} = {}) {
  /** One ephemeral answer: text, an embed, or both. */
  async function reply(interaction, content = "", embed = null) {
    const data = { content: String(content).slice(0, 1900) };
    if (embed) data.embeds = [embed];
    await respond(interaction, data);
  }

  /** One ephemeral answer, whether it carries text, an embed, or both. */
  async function respond(interaction, data) {
    const url = `${API}/interactions/${interaction.id}/${interaction.token}/callback`;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": userAgent },
        body: JSON.stringify({ type: 4, data: { ...data, flags: 64 } }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) warn(`[commands] could not answer an interaction (HTTP ${response.status})`);
    } catch (error) {
      warn(`[commands] could not answer an interaction: ${error.message}`);
    }
  }

  /**
   * A reading link can take a few seconds, and an interaction must be answered within
   * three. "Thinking…" holds that place, and the answer replaces it afterwards.
   */
  async function defer(interaction) {
    try {
      const response = await fetchImpl(
        `${API}/interactions/${interaction.id}/${interaction.token}/callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": userAgent },
          body: JSON.stringify({ type: 5, data: { flags: 64 } }),
          signal: AbortSignal.timeout(15000),
        },
      );
      return response.ok;
    } catch (error) {
      warn(`[commands] could not hold the interaction open: ${error.message}`);
      return false;
    }
  }

  /** Replaces the deferred answer. Falls back to a normal reply when the token is unusable. */
  async function finish(interaction, data) {
    const applicationId = applicationIdFromToken(token);
    if (!applicationId) {
      await respond(interaction, data);
      return;
    }
    try {
      const response = await fetchImpl(
        `${API}/webhooks/${applicationId}/${interaction.token}/messages/@original`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json", "user-agent": userAgent },
          body: JSON.stringify({ content: data.content ?? "", embeds: data.embeds ?? [] }),
          signal: AbortSignal.timeout(15000),
        },
      );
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

  function permissionsOf(interaction) {
    try {
      return BigInt(interaction?.member?.permissions ?? "0");
    } catch {
      return 0n;
    }
  }

  function mayUse(interaction) {
    return (permissionsOf(interaction) & STAFF_PERMISSIONS) !== 0n;
  }

  /** Staff or a member with Moderate Members, so the Mod role can manage the blocklist. */
  function mayModerate(interaction) {
    return (permissionsOf(interaction) & MODERATOR_PERMISSIONS) !== 0n;
  }

  function thresholdLine() {
    return `${moderation.maxMentions} mentions, ${moderation.maxEmoji} emoji, ${moderation.spam.repeatCount} repeats in ${moderation.spam.windowSeconds}s`;
  }

  /**
   * The channel's type, from the interaction's resolved data when Discord sent it, else
   * from the API. Null means "could not tell", which must not block a good channel.
   */
  async function channelTypeOf(interaction, channelId) {
    const resolved = interaction?.data?.resolved?.channels ?? {};
    const known = resolved?.[channelId]?.type;
    if (typeof known === "number") return known;
    if (!token) return null;
    try {
      const response = await fetchImpl(`${API}/channels/${channelId}`, {
        headers: { authorization: `Bot ${token}`, "user-agent": userAgent },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return null;
      const channel = await response.json();
      return typeof channel?.type === "number" ? channel.type : null;
    } catch {
      return null;
    }
  }

  async function handleWord(interaction, values) {
    if (!Array.isArray(moderation.blockedWords)) moderation.blockedWords = [];
    const words = moderation.blockedWords;
    const action = values.action ?? "list";

    if (action === "list") {
      const sorted = [...words].sort();
      await reply(
        interaction,
        sorted.length
          ? `${sorted.length} blocked word(s). A longer word that starts with one of these is caught too.\n` +
              sorted.map((word) => `• ${word}`).join("\n").slice(0, 1700)
          : "The blocklist is empty. Add one with `/meret word action:add word:<text>`.",
      );
      return;
    }

    const word = String(values.word ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!word) {
      await reply(interaction, "Give me the word or phrase to block.");
      return;
    }
    if (word.length > 60) {
      await reply(interaction, "That is longer than 60 characters, which is the limit for one entry.");
      return;
    }

    if (action === "add") {
      if (words.includes(word)) {
        await reply(interaction, `"${word}" is already on the blocklist.`);
        return;
      }
      if (words.length >= 200) {
        await reply(interaction, "The blocklist is full (200 entries). Remove one first.");
        return;
      }
      words.push(word);
    } else {
      const index = words.indexOf(word);
      if (index < 0) {
        await reply(interaction, `"${word}" is not on the blocklist.`);
        return;
      }
      words.splice(index, 1);
    }

    overrides.blockedWords = [...words];
    await persist?.(overrides);
    log(`[commands] blocklist ${action}: ${word} (${words.length} now)`);
    await reply(
      interaction,
      `${action === "add" ? "Added" : "Removed"} "${word}". ${words.length} entr${words.length === 1 ? "y" : "ies"} ` +
        "on the blocklist now; this survives a restart.",
    );
  }

  /**
   * Posts one hand-picked X or Instagram post, with the same look as the feed alerts.
   * The link is read first, so the channel only ever gets the finished card.
   */
  async function handlePost(interaction, values) {
    const link = String(values.link ?? "").trim();
    const channel = String(values.channel ?? "").trim() || defaultChannel;

    let parsed;
    try {
      parsed = parseLink(link);
    } catch (error) {
      await reply(interaction, error.message);
      return;
    }
    if (!/^\d{5,25}$/.test(channel)) {
      await reply(
        interaction,
        "Give me the channel: `/meret post link:<link> channel:<#channel>`.",
      );
      return;
    }
    if (!token) {
      await reply(interaction, "I cannot post without a bot token.");
      return;
    }

    const type = await channelTypeOf(interaction, channel);
    if (type !== null && !POSTABLE_TYPES.has(type)) {
      await reply(interaction, `I cannot post in <#${channel}>; pick a text channel.`);
      return;
    }

    await defer(interaction);

    let preview;
    try {
      preview = await fetchPreview(parsed, { fetchImpl });
    } catch (error) {
      await finish(interaction, {
        content: `I could not read that link: ${error.message}`,
      });
      return;
    }

    try {
      const response = await fetchImpl(`${API}/channels/${channel}/messages`, {
        method: "POST",
        headers: headersFor(token, userAgent),
        body: JSON.stringify(buildPreviewMessage(preview, { brand })),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 150)}` : ""}`);
      }
      const posted = await response.json().catch(() => null);
      const guild = interaction?.guild_id ? `${interaction.guild_id}` : "@me";
      log(`[commands] posted an ${preview.platform === "x" ? "X" : "Instagram"} link in ${channel}`);
      await finish(interaction, {
        content:
          `Posted the ${preview.platform === "x" ? "X" : "Instagram"} post in <#${channel}>` +
          (posted?.id ? `: https://discord.com/channels/${guild}/${channel}/${posted.id}` : "."),
      });
    } catch (error) {
      await finish(interaction, { content: `I could not post it: ${error.message}` });
    }
  }

  async function handleRules(interaction, values) {
    let config;
    try {
      config = await loadConfig(CONFIG_FILE);
    } catch (error) {
      await reply(interaction, `config.json could not be read: ${error.message}`);
      return;
    }
    if (!config.rules) {
      await reply(
        interaction,
        "config.json has no \"rules\" block yet. Add one, and I can publish it without a hand-made embed.",
      );
      return;
    }

    const embed = renderRules(config.rules, moderation);
    if ((values.action ?? "post") === "preview") {
      await reply(interaction, "", embed);
      return;
    }

    const channel = String(values.channel ?? "").trim() || config.rules.channel;
    if (!/^\d{5,25}$/.test(channel)) {
      await reply(interaction, "Give me the channel: `/meret rules channel:<#channel>`.");
      return;
    }
    const type = await channelTypeOf(interaction, channel);
    if (type !== null && !POSTABLE_TYPES.has(type)) {
      await reply(interaction, `I cannot post the rules in <#${channel}>; pick a text channel.`);
      return;
    }

    // The rules are edited in place once they have been posted: /meret threshold changes
    // the limits the embed states, and a second post would leave the old numbers in the
    // channel looking just as official as the new ones.
    const savedId = String(overrides.rulesMessageId ?? "");
    const editId = savedId && String(overrides.rulesChannel ?? "") === channel ? savedId : "";

    /** One request for the rules message: PATCH with an id, POST without one. */
    const write = async (method, id = "") => {
      const response = await fetchImpl(`${API}/channels/${channel}/messages${id ? `/${id}` : ""}`, {
        method,
        headers: headersFor(token, userAgent),
        body: JSON.stringify({ embeds: [embed] }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.text().catch(() => "");
      return { ok: response.ok, status: response.status, body };
    };

    try {
      let edited = false;
      let result = editId ? await write("PATCH", editId) : null;
      // A 404 is a message deleted by hand, a 403 a channel the bot lost: either way the
      // saved id is no use, so the next step posts a fresh copy.
      if (result?.ok) edited = true;
      if (!edited) result = await write("POST");
      if (!result.ok) {
        throw new Error(`HTTP ${result.status}${result.body ? `: ${result.body.slice(0, 150)}` : ""}`);
      }

      let messageId = edited ? editId : "";
      if (!edited) {
        try {
          messageId = String(JSON.parse(result.body)?.id ?? "");
        } catch {
          messageId = "";
        }
      }

      // Saved beside the moderation overrides, so the next check edits the same message
      // instead of posting a second one, even after a restart or a redeploy.
      if (messageId) {
        overrides.rulesMessageId = messageId;
        overrides.rulesChannel = channel;
        await persist?.(overrides);
      }

      log(`[commands] rules ${edited ? "updated" : "posted"} in ${channel}`);
      await reply(
        interaction,
        `${edited ? "Updated" : "Posted"} the rules in <#${channel}>` +
          `${messageId ? ` (message ${messageId})` : ""}.`,
      );
    } catch (error) {
      await reply(interaction, `I could not post the rules: ${error.message}`);
    }
  }

  /** The buttons under a moderation log entry; only "Clear timeout" exists. */
  async function handleButton(interaction) {
    const [prefix, action, guildId, userId] = String(interaction?.data?.custom_id ?? "").split(":");
    if (prefix !== "meret" || action !== "untimeout") return;
    if (!mayModerate(interaction)) {
      await reply(interaction, "Only moderators and Administrators can undo this.");
      return;
    }
    if (!/^\d{5,25}$/.test(guildId ?? "") || !/^\d{5,25}$/.test(userId ?? "")) {
      await reply(interaction, "This button is missing the member it belongs to.");
      return;
    }

    const by = interaction?.member?.user?.id ?? "";
    try {
      const response = await fetchImpl(`${API}/guilds/${guildId}/members/${userId}`, {
        method: "PATCH",
        headers: headersFor(token, userAgent),
        body: JSON.stringify({ communication_disabled_until: null }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}${detail ? `: ${detail.slice(0, 150)}` : ""}`);
      }
      log(`[commands] timeout cleared for ${userId} by ${by}`);
      await reply(interaction, `Timeout cleared for <@${userId}>.`);
      if (moderation?.logChannel) {
        await fetchImpl(`${API}/channels/${moderation.logChannel}/messages`, {
          method: "POST",
          headers: headersFor(token, userAgent),
          body: JSON.stringify({
            content: `Timeout cleared for <@${userId}> by <@${by}>.`,
            allowed_mentions: { parse: [] },
          }),
          signal: AbortSignal.timeout(15000),
        });
      }
    } catch (error) {
      await reply(interaction, `I could not clear the timeout: ${error.message}`);
    }
  }

  async function handle(interaction) {
    if (interaction?.type === 3) {
      await handleButton(interaction);
      return;
    }
    if (interaction?.type !== 2) return;
    const { name, values } = parse(interaction);
    const who = interaction?.member?.user?.username ?? interaction?.user?.username ?? "someone";
    log(`[commands] /meret ${name} from ${who}`);

    // The blocklist, the published rules and a manual announcement are moderator work;
    // everything else that changes a setting stays with Administrators and Manage Server.
    if (name === "word" || name === "rules" || name === "post") {
      if (!mayModerate(interaction)) {
        await reply(interaction, "Only moderators (Moderate Members) and Administrators can use this.");
        return;
      }
      if (name === "word") await handleWord(interaction, values);
      else if (name === "post") await handlePost(interaction, values);
      else await handleRules(interaction, values);
      return;
    }

    if (!mayUse(interaction)) {
      await reply(interaction, "Only Administrators and Manage Server holders can use /meret.");
      return;
    }
    if (!moderation) {
      await reply(interaction, "Live moderation is off, so there is nothing to configure.");
      return;
    }

    if (name === "status") {
      const live = status?.() ?? {};
      const cached = Array.isArray(live.staff) ? live.staff[0] : null;
      const words = Array.isArray(moderation.blockedWords) ? moderation.blockedWords.length : 0;
      await reply(
        interaction,
        [
          `**Meret** — ${live.state ?? "unknown"}${live.presence ? `, presence \`${live.presence}\`` : ""}`,
          `moderation: \`${moderation.action}\` — ${moderation.exemptUsers.length} exempt user(s), ${moderation.exemptRoles.length} exempt role(s), ${moderation.exemptChannels.length} exempt channel(s)`,
          `limits: ${thresholdLine()}`,
          `blocklist: ${words} word(s) • account gate: ${
            Number(moderation.minAccountDays ?? 0) > 0
              ? `accounts younger than ${moderation.minAccountDays} day(s)`
              : "off"
          }`,
          `raid watch: ${
            moderation.raid?.enabled
              ? `on (${moderation.raid.members} members in ${moderation.raid.windowSeconds}s)`
              : "off"
          }`,
          `messages read: ${readStats.messages} (${readStats.withText} with text)` +
            (readStats.messages > 0 && readStats.withText === 0
              ? " — no text is arriving, so turn on the Message Content intent in the Developer Portal"
              : ""),
          cached
            ? `staff: ${cached.roles} role(s) with Administrator or Manage Guild (read ${cached.ageSeconds}s ago)`
            : "staff: role list not read yet",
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
      } else if (values.setting === "age") {
        moderation.minAccountDays = clamp(value, 0, 365);
        overrides.minAccountDays = moderation.minAccountDays;
      } else {
        await reply(interaction, "I do not know that setting.");
        return;
      }
      await persist?.(overrides);
      await reply(
        interaction,
        values.setting === "age"
          ? moderation.minAccountDays > 0
            ? `Messages from accounts younger than ${moderation.minAccountDays} day(s) are now removed.`
            : "The account age gate is off."
          : `Updated. Limits are now ${thresholdLine()}.`,
      );
      return;
    }

    await reply(interaction, "I do not know that subcommand.");
  }

  return { handle, token };
}
