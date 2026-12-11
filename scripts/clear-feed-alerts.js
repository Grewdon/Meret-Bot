#!/usr/bin/env node
/**
 * Removes the alerts Meret posted about a feed: the embeds titled "Feeds are failing"
 * and "A feed is back" in the alerts channel from config.json.
 *
 * state.json only remembers that an alert went out, not which message carried it, so a
 * feed that dies for good leaves its alert in the channel. This tidies the channel up
 * after the source is deleted from config.json.
 *
 * Nothing is deleted without --yes, so a first run only lists what it found.
 *
 *   node scripts/clear-feed-alerts.js                    # list what it found
 *   node scripts/clear-feed-alerts.js --only "**X**"      # list only the alerts about X
 *   node scripts/clear-feed-alerts.js --only "**X**" --yes  # delete those
 *
 * The bot needs Read Message History and Manage Messages in that channel.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://discord.com/api/v10";
const USER_AGENT = "meret-clear-feed-alerts/1.0";
/** The titles buildSourceAlert() in src/index.js uses. */
const TITLES = new Set(["Feeds are failing", "A feed is back"]);
/** 100 messages a page, five pages: enough for any channel these alerts land in. */
const PAGES = 5;

const HELP = `Usage: node scripts/clear-feed-alerts.js [--only <text>] [--yes]

  --only <text>  keep only the alerts whose text contains <text>, such as "**X**"
  --yes          delete the messages it found (without it, only list them)
  --help         show this text
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function botToken() {
  const fromEnv = process.env.DISCORD_BOT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const file = process.env.DISCORD_TOKEN_FILE || path.join(ROOT, "meret-token");
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    throw new Error(`no bot token: set DISCORD_BOT_TOKEN or put the token in ${file}`);
  }
}

/** One Discord request, with the retry a rate limit needs. */
async function request(token, method, route, body = null) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(`${API}${route}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "user-agent": USER_AGENT,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) {
      const text = await response.text().catch(() => "");
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    }
    const detail = await response.text().catch(() => "");
    if (response.status === 429 && attempt < 3) {
      const seconds = Number(detail.match(/"retry_after"\s*:\s*([\d.]+)/)?.[1] ?? "1");
      await sleep(Math.min(seconds * 1000, 10000));
      continue;
    }
    throw new Error(
      `${method} ${route} failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
    );
  }
  throw new Error(`${method} ${route} kept hitting the rate limit`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const deleteThem = args.includes("--yes");
  const onlyAt = args.indexOf("--only");
  const only = onlyAt >= 0 ? String(args[onlyAt + 1] ?? "") : "";
  if (onlyAt >= 0 && !only) throw new Error("--only needs the text to look for, such as \"**X**\"");

  const config = await loadConfig(path.join(ROOT, "config.json"));
  const channel = String(config.alerts?.channel ?? "").trim();
  if (!/^\d{5,25}$/.test(channel)) throw new Error("config.json has no alerts.channel");

  const token = await botToken();
  const me = await request(token, "GET", "/users/@me");
  if (!me?.id) throw new Error("Discord did not say which bot this token belongs to");

  const found = [];
  let before = "";
  for (let page = 0; page < PAGES; page += 1) {
    const query = `?limit=100${before ? `&before=${before}` : ""}`;
    const messages = (await request(token, "GET", `/channels/${channel}/messages${query}`)) ?? [];
    if (!messages.length) break;
    for (const message of messages) {
      if (message.author?.id !== me.id) continue;
      const embed = (message.embeds ?? []).find((entry) =>
        TITLES.has(String(entry.title ?? "")),
      );
      if (!embed) continue;
      if (only && !String(embed.description ?? "").includes(only)) continue;
      found.push(message);
    }
    const oldest = messages[messages.length - 1];
    before = oldest.id;
    const age = Date.now() - Date.parse(oldest.timestamp ?? "");
    if (Number.isFinite(age) && age > 30 * 86400000) break;
  }

  if (!found.length) {
    console.log(`no feed alerts from this bot in channel ${channel}`);
    return;
  }

  console.log(`${found.length} feed alert(s) from this bot in channel ${channel}:`);
  for (const message of found) {
    const embed = (message.embeds ?? []).find((entry) => TITLES.has(String(entry.title ?? "")));
    const line = String(embed?.description ?? "").replace(/\s+/g, " ").slice(0, 120);
    console.log(`- ${message.id} ${String(message.timestamp ?? "").slice(0, 10)} ${line}`);
  }

  if (!deleteThem) {
    console.log("nothing deleted: run again with --yes");
    return;
  }

  let deleted = 0;
  for (const message of found) {
    try {
      await request(token, "DELETE", `/channels/${channel}/messages/${message.id}`);
      deleted += 1;
    } catch (error) {
      console.error(`- ${message.id} not deleted: ${error.message}`);
    }
  }
  console.log(`deleted ${deleted} of ${found.length}`);
  if (deleted < found.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
