import { USER_AGENT, sleep, truncate } from "./util.js";

const API = "https://discord.com/api/v10";

const KIND_STYLE = {
  youtube: { emoji: "🎬", label: "New YouTube video", color: 0xff0033 },
  twitch: { emoji: "🔴", label: "Live now", color: 0x9146ff },
  social: { emoji: "📣", label: "New post", color: 0x1d9bf0 },
  rss: { emoji: "📰", label: "New update", color: 0x8b98a5 },
};

const ENDED_COLOR = 0x6d6f78;

export function styleFor(source) {
  return KIND_STYLE[source.kind] ?? KIND_STYLE.rss;
}

export function allowedMentions(mentions) {
  const parse = [];
  const roles = [];
  const users = [];
  for (const mention of mentions) {
    if (mention === "@everyone" || mention === "@here") parse.push("everyone");
    const role = mention.match(/^<@&(\d+)>$/);
    if (role) roles.push(role[1]);
    const user = mention.match(/^<@!?(\d+)>$/);
    if (user) users.push(user[1]);
  }
  const allowed = { parse };
  if (roles.length) allowed.roles = roles;
  if (users.length) allowed.users = users;
  return allowed;
}

export function buildMessage(source, items, { brand = "", overflow = 0 } = {}) {
  const style = styleFor(source);

  const embeds = items.slice(0, 10).map((item) => ({
    author: { name: truncate(`${style.emoji} ${source.name}`, 256) },
    title: truncate(item.title || "New item", 256),
    url: item.url || undefined,
    description: item.summary ? truncate(item.summary, 700) : undefined,
    color: source.color ?? style.color,
    image: item.imageUrl ? { url: item.imageUrl } : undefined,
    timestamp: item.publishedAt || undefined,
    footer: { text: truncate([style.label, brand].filter(Boolean).join(" • "), 2048) },
  }));

  const content = [
    ...(source.mentions ?? []),
    overflow > 0 ? `_and ${overflow} more new item${overflow === 1 ? "" : "s"}_` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const message = { embeds, allowed_mentions: allowedMentions(source.mentions ?? []) };
  if (content) message.content = content;
  return message;
}

function formatDuration(startedAt, endedAt) {
  const started = startedAt ? new Date(startedAt).getTime() : NaN;
  if (!Number.isFinite(started)) return "";
  const ended = endedAt ? new Date(endedAt).getTime() : Date.now();
  if (!Number.isFinite(ended) || ended <= started) return "";
  const minutes = Math.max(1, Math.round((ended - started) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** The card an active live message is edited into once the stream stops. */
export function buildLiveEndedMessage(source, live, { brand = "", endedAt = "" } = {}) {
  const style = styleFor(source);
  const details = ["Stream ended", live.game || ""].filter(Boolean);
  const duration = formatDuration(live.startedAt, endedAt || live.updatedAt);
  if (duration) details.push(duration);

  return {
    embeds: [
      {
        author: { name: truncate(`${style.emoji} ${source.name}`, 256) },
        title: truncate(live.title || "Stream ended", 256),
        url: live.url || undefined,
        description: truncate(details.join(" • "), 700),
        color: source.color ?? ENDED_COLOR,
        image: live.imageUrl ? { url: live.imageUrl } : undefined,
        timestamp: live.startedAt || undefined,
        footer: { text: truncate(["Stream ended", brand].filter(Boolean).join(" • "), 2048) },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

export function buildTestMessage(config) {
  const lines = [
    ...config.sources.map(
      (source) =>
        `• **${source.name}** — ${source.kind}${source.mentions?.length ? ` (pings ${source.mentions.join(" ")})` : ""}`,
    ),
    ...(config.archipelago ?? []).map(
      (room) => `• **${room.name}** — Archipelago room (${room.events.join(", ")})`,
    ),
  ];
  return {
    content: "✅ Social alerts are connected. New posts will show up here.",
    embeds: [
      {
        title: "Test alert",
        description: lines.join("\n"),
        color: 0x2ecc71,
        footer: { text: truncate(config.brand || "social-alerts-bot", 2048) },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

/**
 * Resolves the destination for one message. `channel` lets a source in config.json
 * override DISCORD_CHANNEL_ID, so different feeds can post in different channels.
 */
export function resolveTarget(env = process.env, channel = "") {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const override = String(channel ?? "").trim();
  const channelId = override || env.DISCORD_CHANNEL_ID?.trim();
  const webhook = env.DISCORD_WEBHOOK_URL?.trim();

  if (override && !token) {
    throw new Error(
      `A "channel" in config.json needs DISCORD_BOT_TOKEN; webhooks can only post to the channel they were created for.`,
    );
  }
  if (override && !/^\d{5,25}$/.test(override)) {
    throw new Error(
      `"channel" in config.json must be the numeric channel id (Discord → right-click the channel → Copy Channel ID).`,
    );
  }

  // Posting as the bot is the default; a webhook is only used when no bot is set up.
  if (token && channelId) {
    if (!/^\d{5,25}$/.test(channelId)) {
      throw new Error(
        "DISCORD_CHANNEL_ID must be the numeric channel id (Discord → right-click the channel → Copy Channel ID).",
      );
    }
    return { kind: "bot", token, url: `https://discord.com/api/v10/channels/${channelId}/messages` };
  }
  if (token && !channelId) {
    throw new Error(
      "DISCORD_BOT_TOKEN is set but DISCORD_CHANNEL_ID is missing; add the channel id of the channel the bot should post in.",
    );
  }

  if (webhook) {
    if (!/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\//.test(webhook)) {
      throw new Error(
        "DISCORD_WEBHOOK_URL does not look like a Discord webhook URL (it should start with https://discord.com/api/webhooks/).",
      );
    }
    return { kind: "webhook", url: webhook };
  }

  throw new Error(
    "No Discord destination configured. Set DISCORD_BOT_TOKEN together with DISCORD_CHANNEL_ID to post as the bot, or set DISCORD_WEBHOOK_URL.",
  );
}

function retryAfterMs(body) {
  try {
    const parsed = JSON.parse(body);
    const seconds = Number(parsed?.retry_after ?? 1);
    return Math.min(Math.max(seconds * 1000, 250), 15000);
  } catch {
    return 1000;
  }
}

function headersFor(target) {
  const headers = { "content-type": "application/json", "user-agent": USER_AGENT };
  if (target.kind === "bot") headers.authorization = `Bot ${target.token}`;
  return headers;
}

/** One request with the retry rules shared by posting and editing. */
async function send(target, method, url, message) {
  let detail = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, {
      method,
      headers: headersFor(target),
      body: message === undefined ? undefined : JSON.stringify(message),
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) return { ok: true, status: response.status, text: await response.text().catch(() => "") };

    detail = (await response.text().catch(() => "")) || response.statusText;
    if (response.status === 429 && attempt < 3) {
      await sleep(retryAfterMs(detail));
      continue;
    }
    if (response.status >= 500 && attempt < 3) {
      await sleep(1000 * attempt);
      continue;
    }
    return { ok: false, status: response.status, text: detail };
  }

  return { ok: false, status: 0, text: detail };
}

export async function postMessage(message, { channel = "", env = process.env } = {}) {
  const target = resolveTarget(env, channel);
  const url =
    target.kind === "webhook"
      ? `${target.url}${target.url.includes("?") ? "&" : "?"}wait=true`
      : target.url;
  const result = await send(target, "POST", url, message);
  if (!result.ok) {
    throw new Error(`Discord rejected the message (HTTP ${result.status}): ${truncate(result.text, 300)}`);
  }

  let id = null;
  try {
    id = JSON.parse(result.text)?.id ?? null;
  } catch {
    id = null;
  }
  return { id, target: target.kind };
}

/**
 * Edits a message the bot posted. Returns { missing: true } when the message is
 * gone (deleted by hand, or the channel changed), so the caller can post again.
 */
export async function editMessage(reference, message, { channel = "", env = process.env } = {}) {
  const target = resolveTarget(env, channel);
  if (target.kind !== "bot") {
    throw new Error("Editing a message needs DISCORD_BOT_TOKEN; a webhook cannot edit its own messages.");
  }
  const result = await send(target, "PATCH", `${target.url}/${reference.messageId}`, message);
  if (result.ok) return { ok: true, missing: false };
  if (result.status === 404 || result.status === 403) return { ok: false, missing: true };
  throw new Error(`Discord rejected the edit (HTTP ${result.status}): ${truncate(result.text, 300)}`);
}

/**
 * Finds the room's thread in `channel`, or starts one, so a busy multiworld cannot bury
 * the rest of the channel. Channels that cannot hold threads (a DM, or a missing
 * permission) throw, and the caller posts in the channel instead.
 */
export async function ensureThread({ channel, name, reuse = true, env = process.env } = {}) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  if (!token) throw new Error("A thread needs DISCORD_BOT_TOKEN; a webhook cannot start one.");
  const target = { kind: "bot", token };
  const label = truncate(String(name ?? "Archipelago room").trim() || "Archipelago room", 100);

  if (reuse) {
    const listed = await send(target, "GET", `${API}/channels/${channel}/threads/active`);
    if (listed.ok) {
      try {
        const threads = JSON.parse(listed.text)?.threads ?? [];
        const found = threads.find(
          (thread) => thread?.id && String(thread.name ?? "").trim().toLowerCase() === label.toLowerCase(),
        );
        if (found) return { id: found.id, name: found.name, created: false };
      } catch {
        // A body we cannot read only means we start a fresh thread.
      }
    }
  }

  const created = await send(target, "POST", `${API}/channels/${channel}/threads`, {
    name: label,
    type: 11, // public thread
    auto_archive_duration: 10080, // a week, the longest Discord allows
  });
  if (!created.ok) {
    throw new Error(`Discord would not start a thread (HTTP ${created.status}): ${truncate(created.text, 200)}`);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(created.text);
  } catch {
    parsed = null;
  }
  if (!parsed?.id) throw new Error("Discord did not return the new thread's id.");
  return { id: parsed.id, name: parsed.name ?? label, created: true };
}

/** Wakes an archived thread: an archived thread rejects new messages. */
export async function unarchiveThread(threadId, { env = process.env } = {}) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  if (!token) return false;
  const result = await send({ kind: "bot", token }, "PATCH", `${API}/channels/${threadId}`, { archived: false });
  return result.ok;
}

export async function deliver(messages, { dryRun = false, gapMs = 800, env = process.env, channel = "" } = {}) {
  if (!messages.length) return { sent: 0, target: null, ids: [] };

  if (dryRun) {
    for (const message of messages) console.log(JSON.stringify(message, null, 2));
    return { sent: 0, target: "dry-run", ids: [] };
  }

  const ids = [];
  let target = null;
  for (const message of messages) {
    const posted = await postMessage(message, { channel, env });
    target = posted.target;
    ids.push(posted.id);
    if (ids.length < messages.length) await sleep(gapMs);
  }
  return { sent: ids.length, target, ids };
}
