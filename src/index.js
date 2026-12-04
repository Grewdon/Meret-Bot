#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { fetchFeed, resolveYoutubeChannelId, youtubeFeedUrl } from "./feed.js";
import { fetchTwitchLive, twitchCredentials } from "./twitch.js";
import { buildMessage, buildTestMessage, deliver } from "./discord.js";
import { loadState, mergeSeen, saveState } from "./state.js";
import { log, warn } from "./util.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HELP = `Usage: node src/index.js [options]

  --dry-run        Check the feeds and print the Discord payloads; posts and saves nothing
  --test           Post a test alert to Discord, then exit
  --source <id>    Only check one source from config.json
  --config <path>  Use another config file (default: config.json)
  --state <path>   Use another state file (default: state.json)
  --help           Show this text
`;

function parseArgs(argv) {
  const args = { dryRun: false, test: false, source: "", config: "", state: "", help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--test") args.test = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--source") args.source = argv[(index += 1)] ?? "";
    else if (arg === "--config") args.config = argv[(index += 1)] ?? "";
    else if (arg === "--state") args.state = argv[(index += 1)] ?? "";
    else throw new Error(`Unknown option "${arg}". Try --help.`);
  }
  return args;
}

async function youtubeUrl(source, state) {
  if (source.url.includes("channel_id=")) return source.url;
  if (!source.handle) return source.url;

  const cached = state.channels?.[source.handle];
  if (cached) return youtubeFeedUrl(cached);

  const channelId = await resolveYoutubeChannelId(source.handle);
  state.channels = state.channels ?? {};
  state.channels[source.handle] = channelId;
  log(`[${source.id}] resolved ${source.handle} to ${channelId}`);
  return youtubeFeedUrl(channelId);
}

async function itemsFor(source, state, twitch) {
  if (source.kind === "twitch") {
    if (!twitch) {
      throw new Error("needs TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (see README.md)");
    }
    const login = source.handle.toLowerCase();
    const items = await fetchTwitchLive([login], twitch);
    return items.filter((item) => !item.login || item.login === login);
  }

  const url = source.kind === "youtube" ? await youtubeUrl(source, state) : source.url;
  return fetchFeed(url);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  // Local runs can keep credentials in .env; on GitHub Actions they come from secrets.
  if (!process.env.DISCORD_WEBHOOK_URL && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(path.join(ROOT, ".env"));
    } catch {
      // No .env file: fall back to the real environment.
    }
  }

  const config = await loadConfig(args.config ? path.resolve(args.config) : path.join(ROOT, "config.json"));

  if (args.test) {
    const result = await deliver([buildTestMessage(config)]);
    log(`Test alert sent via the ${result.target === "bot" ? "bot token" : "webhook"}.`);
    return;
  }

  const statePath = args.state ? path.resolve(args.state) : path.join(ROOT, "state.json");
  const state = await loadState(statePath);

  const sources = args.source
    ? config.sources.filter((source) => source.id === args.source)
    : config.sources;
  if (!sources.length) {
    const available = config.sources.map((source) => source.id).join(", ");
    throw new Error(`No source with id "${args.source}". Configured sources: ${available}`);
  }

  const twitch = twitchCredentials();
  const pending = [];
  const failures = [];
  let announced = 0;
  let seeded = 0;
  let quiet = 0;

  for (const source of sources) {
    let items;
    try {
      items = await itemsFor(source, state, twitch);
    } catch (error) {
      failures.push(`${source.id}: ${error.message}`);
      warn(`[${source.id}] ${error.message}`);
      continue;
    }

    const previous = state.sources[source.id];
    const known = new Set(previous?.seen ?? []);
    const fresh = items.filter((item) => !known.has(item.id));
    const cap = source.maxPerRun ?? config.maxPerRun;

    let toAnnounce = [];
    let overflow = 0;

    if (!previous && !source.announceOnFirstRun) {
      seeded += items.length;
      log(
        `[${source.id}] first run for this source: recorded ${items.length} existing item(s) without announcing`,
      );
    } else if (fresh.length) {
      toAnnounce = fresh.slice(0, cap);
      overflow = fresh.length - toAnnounce.length;
    } else {
      quiet += 1;
      log(`[${source.id}] nothing new`);
    }

    if (toAnnounce.length) {
      const message = buildMessage(source, toAnnounce, { brand: config.brand, overflow });
      if (args.dryRun) {
        pending.push({ source, message });
        log(`[${source.id}] would announce ${toAnnounce.length} new item(s)`);
      } else {
        try {
          await deliver([message]);
          announced += toAnnounce.length;
          log(`[${source.id}] announced ${toAnnounce.length} new item(s)`);
        } catch (error) {
          // Leave the state untouched so the next run tries these items again.
          failures.push(`${source.id}: ${error.message}`);
          warn(`[${source.id}] ${error.message}`);
          continue;
        }
      }
    } else if (!items.length) {
      log(`[${source.id}] the feed is empty`);
    }

    state.sources[source.id] = {
      seen: mergeSeen(items.map((item) => item.id), previous?.seen ?? []),
      checkedAt: new Date().toISOString(),
    };
  }

  if (args.dryRun) {
    if (pending.length) {
      log("\n--- Discord payloads that would be sent ---");
      for (const { message } of pending) console.log(JSON.stringify(message, null, 2));
    } else {
      log("\nNothing new to announce.");
    }
    if (failures.length) process.exitCode = 1;
    return;
  }

  await saveState(statePath, state);
  log(
    `Done: ${announced} announced, ${seeded} recorded on first run, ${quiet} already up to date, ${failures.length} failure(s).`,
  );
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
