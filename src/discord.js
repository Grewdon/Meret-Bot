import { USER_AGENT, sleep, truncate } from "./util.js";

const KIND_STYLE = {
  youtube: { emoji: "🎬", label: "New YouTube video", color: 0xff0033 },
  twitch: { emoji: "🔴", label: "Live now", color: 0x9146ff },
  social: { emoji: "📣", label: "New post", color: 0x1d9bf0 },
  rss: { emoji: "📰", label: "New update", color: 0x8b98a5 },
};

export function styleFor(source) {
  return KIND_STYLE[source.kind] ?? KIND_STYLE.rss;
}

function allowedMentions(mention) {
  if (!mention) return { parse: [] };
  if (mention === "@everyone" || mention === "@here") return { parse: ["everyone"] };
  const role = mention.match(/^<@&(\d+)>$/);
  if (role) return { parse: [], roles: [role[1]] };
  const user = mention.match(/^<@!?(\d+)>$/);
  if (user) return { parse: [], users: [user[1]] };
  return { parse: [] };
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
    source.mention,
    overflow > 0 ? `_and ${overflow} more new item${overflow === 1 ? "" : "s"}_` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const message = { embeds, allowed_mentions: allowedMentions(source.mention) };
  if (content) message.content = content;
  return message;
}

export function buildTestMessage(config) {
  const lines = config.sources.map(
    (source) => `• **${source.name}** — ${source.kind}${source.mention ? ` (pings ${source.mention})` : ""}`,
  );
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

export function resolveTarget(env = process.env) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channelId = env.DISCORD_CHANNEL_ID?.trim();
  const webhook = env.DISCORD_WEBHOOK_URL?.trim();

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

async function post(target, message) {
  const url =
    target.kind === "webhook"
      ? `${target.url}${target.url.includes("?") ? "&" : "?"}wait=true`
      : target.url;
  const headers = { "content-type": "application/json", "user-agent": USER_AGENT };
  if (target.kind === "bot") headers.authorization = `Bot ${target.token}`;

  let detail = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) return;

    detail = (await response.text().catch(() => "")) || response.statusText;
    if (response.status === 429 && attempt < 3) {
      await sleep(retryAfterMs(detail));
      continue;
    }
    if (response.status >= 500 && attempt < 3) {
      await sleep(1000 * attempt);
      continue;
    }
    throw new Error(`Discord rejected the message (HTTP ${response.status}): ${truncate(detail, 300)}`);
  }

  throw new Error(`Discord rejected the message: ${truncate(detail, 300) || "unknown error"}`);
}

export async function deliver(messages, { dryRun = false, gapMs = 800, env = process.env } = {}) {
  if (!messages.length) return { sent: 0, target: null };

  if (dryRun) {
    for (const message of messages) console.log(JSON.stringify(message, null, 2));
    return { sent: 0, target: "dry-run" };
  }

  const target = resolveTarget(env);
  let sent = 0;
  for (const message of messages) {
    await post(target, message);
    sent += 1;
    if (sent < messages.length) await sleep(gapMs);
  }
  return { sent, target: target.kind };
}
