#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { fetchFeed, resolveYoutubeChannelId, youtubeFeedUrl } from "./feed.js";
import { fetchTwitchLive, twitchCredentials } from "./twitch.js";
import {
  buildLiveEndedMessage,
  buildMessage,
  buildTestMessage,
  deliver,
  editMessage,
  ensureThread,
  unarchiveThread,
} from "./discord.js";
import { ROOM_EVENTS, buildArchipelagoMessage, describeEvents, diffRoom, parseRoomUrl, readRoom } from "./archipelago.js";
import { loadState, mergeSeen, saveState } from "./state.js";
import { log, truncate, warn } from "./util.js";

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

async function feedItemsFor(source, state) {
  const url = source.kind === "youtube" ? await youtubeUrl(source, state) : source.url;
  return fetchFeed(url);
}

/**
 * What we remember about the stream we are tracking, so the next run can tell
 * "still live", "new stream" and "went offline" apart.
 */
function liveSnapshot(item, previous = null) {
  return {
    id: item.id,
    title: item.title,
    url: item.url,
    imageUrl: item.imageUrl ?? null,
    game: item.game ?? null,
    startedAt: item.publishedAt ?? new Date().toISOString(),
    messageId: previous?.messageId ?? null,
    announced: previous?.announced === true,
    updatedAt: new Date().toISOString(),
  };
}

async function runTwitch(source, { state, config, twitch, args, pending }) {
  const login = source.handle.toLowerCase();
  const previous = state.sources[source.id];
  const stored = previous?.live ?? null;
  const channel = source.channel || "";
  const items = (await fetchTwitchLive([login], twitch)).filter(
    (item) => !item.login || item.login === login,
  );
  const current = items[0] ?? null;
  const stats = { announced: 0, ended: 0, seeded: 0, quiet: 0 };

  const writeState = (live) => {
    state.sources[source.id] = {
      ...(previous ?? {}),
      failures: 0,
      lastError: null,
      seen: mergeSeen(
        items.map((item) => item.id),
        previous?.seen ?? [],
      ),
      checkedAt: new Date().toISOString(),
      live: live ?? null,
    };
  };

  if (!previous) {
    // First run for this source: remember the current stream without announcing it.
    writeState(current ? liveSnapshot(current) : null);
    stats.seeded = items.length;
    log(
      `[${source.id}] first run for this source: recorded ${items.length} existing item(s) without announcing`,
    );
    return stats;
  }

  const postLive = async () => {
    const message = buildMessage(source, [current], { brand: config.brand });
    if (args.dryRun) {
      pending.push({ source, message });
      log(`[${source.id}] would announce that the stream is live`);
      return;
    }
    const posted = await deliver([message], { channel });
    writeState({ ...liveSnapshot(current), announced: true, messageId: posted.ids[0] ?? null });
    stats.announced += 1;
    log(`[${source.id}] announced the live stream`);
  };

  const refreshLive = async (snapshot) => {
    const message = buildMessage(source, [current], { brand: config.brand });
    if (args.dryRun) {
      pending.push({ source, message });
      log(`[${source.id}] would refresh the live message`);
      return;
    }
    if (!snapshot.messageId) {
      const posted = await deliver([message], { channel });
      writeState({ ...liveSnapshot(current), announced: true, messageId: posted.ids[0] ?? null });
      log(`[${source.id}] posted the live message again`);
      return;
    }
    const edited = await editMessage({ messageId: snapshot.messageId }, message, { channel });
    if (edited.missing) {
      const posted = await deliver([message], { channel });
      writeState({ ...liveSnapshot(current), announced: true, messageId: posted.ids[0] ?? null });
      log(`[${source.id}] live message was gone; posted a new one`);
      return;
    }
    writeState({ ...liveSnapshot(current), announced: true, messageId: snapshot.messageId });
    log(`[${source.id}] refreshed the live message`);
  };

  const closeLive = async (snapshot) => {
    if (!snapshot.announced || !snapshot.messageId) {
      writeState(null);
      stats.quiet += 1;
      log(`[${source.id}] the stream ended, but it had not been announced`);
      return;
    }
    const message = buildLiveEndedMessage(source, snapshot, {
      brand: config.brand,
      endedAt: snapshot.updatedAt,
    });
    if (args.dryRun) {
      pending.push({ source, message });
      log(`[${source.id}] would mark the live message as ended`);
      return;
    }
    const edited = await editMessage({ messageId: snapshot.messageId }, message, { channel });
    if (edited.missing) await deliver([message], { channel });
    writeState(null);
    stats.ended += 1;
    log(`[${source.id}] marked the stream as ended`);
  };

  if (current) {
    if (stored && stored.id === current.id && stored.announced) {
      await refreshLive(stored);
    } else {
      if (stored && stored.id !== current.id && stored.announced) await closeLive(stored);
      await postLive();
    }
  } else if (stored) {
    await closeLive(stored);
  } else {
    stats.quiet += 1;
    log(`[${source.id}] nothing new`);
  }

  return stats;
}

/**
 * Archipelago rooms: read each room, compare it with the last run, post one message per
 * room that has news. The first run records a baseline silently, so adding a room
 * never announces its backlog.
 */
async function runArchipelago(rooms, { state, config, args, pending, failures }) {
  let posts = 0;
  let seeded = 0;

  for (const room of rooms) {
    // config.js rejects a room without a channel; this guard makes sure an older or
    // hand-built config cannot silent-fall-back to the shared DISCORD_CHANNEL_ID.
    if (!room.channel) {
      const message = "has no \"channel\"; Archipelago rooms never post to DISCORD_CHANNEL_ID";
      failures.push(`${room.id}: ${message}`);
      warn(`[${room.id}] ${message}`);
      continue;
    }

    let snapshot;
    try {
      snapshot = await readRoom(room);
    } catch (error) {
      failures.push(`${room.id}: ${error.message}`);
      warn(`[${room.id}] ${error.message}`);
      continue;
    }

    const previous = state.archipelago.rooms[room.id] ?? null;
    const diff = diffRoom(snapshot, previous);

    // A different tracker id is a different room, so its thread is not the one we used.
    const sameRoom = Boolean(previous?.tracker) && previous.tracker === snapshot.tracker;
    let threadId = sameRoom ? previous?.threadId ?? null : null;
    let threadOfChannel = sameRoom ? previous?.threadOfChannel ?? null : null;

    // The room gets a thread of its own as soon as it is watched, so a busy multiworld
    // cannot bury the rest of the channel. Dry runs touch nothing.
    if (!args.dryRun && !threadId && threadOfChannel !== room.channel) {
      try {
        const thread = await ensureThread({ channel: room.channel, name: room.name, reuse: sameRoom });
        threadId = thread.id;
        threadOfChannel = room.channel;
        log(`[${room.id}] ${thread.created ? "started" : "found"} its thread (${thread.id})`);
      } catch (error) {
        // Retried only when the room moves to another channel.
        threadOfChannel = room.channel;
        warn(`[${room.id}] could not use a thread (${error.message}); posting in the channel`);
      }
    }

    const remember = (next) => {
      state.archipelago.rooms[room.id] = { ...next, threadId, threadOfChannel };
    };

    if (!diff.seeded) {
      remember(diff.state);
      seeded += 1;
      log(`[${room.id}] first run for this room: recorded ${snapshot.slots.length} slot(s) without announcing`);
      continue;
    }

    const message = buildArchipelagoMessage(room, diff.events, { brand: config.brand });
    if (!message) {
      remember(diff.state);
      log(`[${room.id}] nothing new`);
      continue;
    }

    if (args.dryRun) {
      remember(diff.state);
      pending.push({ source: room, message });
      log(`[${room.id}] would post an update (${describeEvents(diff.events)})`);
      continue;
    }

    try {
      try {
        await deliver([message], { channel: threadId ?? room.channel });
      } catch (error) {
        // An archived thread rejects messages; wake it and try once more.
        if (!threadId || !(await unarchiveThread(threadId))) throw error;
        await deliver([message], { channel: threadId });
      }
      remember(diff.state);
      posts += 1;
      log(`[${room.id}] posted an update (${describeEvents(diff.events)})${threadId ? " in its thread" : ""}`);
    } catch (error) {
      // The state stays where it was so the next run announces these events again.
      failures.push(`${room.id}: ${error.message}`);
      warn(`[${room.id}] ${error.message}`);
    }
  }

  return { posts, seeded };
}

/** The message posted when sources break, or when they come back. */
function buildSourceAlert(config, broken, healed) {
  const lines = [
    ...broken.map(
      ({ source, fails, error }) =>
        `• **${source.name}** — ${fails} checks in a row failed${error ? `: ${truncate(error, 160)}` : ""}`,
    ),
    ...healed.map(({ source }) => `• **${source.name}** — reachable again`),
  ];
  return {
    content: broken.length ? `⚠️ ${broken.length} source(s) need a look` : "✅ Sources recovered",
    embeds: [
      {
        title: broken.length ? "Feeds are failing" : "A feed is back",
        description: truncate(lines.join("\n"), 3800),
        color: broken.length ? 0xfaa61a : 0x2ecc71,
        timestamp: new Date().toISOString(),
        footer: { text: truncate(config.brand || "social-alerts-bot", 2000) },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

/**
 * The bookkeeping file /meret writes its changes to, beside the state file. Only the room
 * is read here; the moderation settings in it are the gateway's business.
 */
function overridesFileFor(statePath) {
  return path.join(path.dirname(statePath), "runtime-overrides.json");
}

/**
 * A room saved with /meret room wins over config.json, so the room can change from
 * Discord at any time without a commit or a redeploy.
 */
async function applyRoomOverride(config, statePath) {
  let saved;
  try {
    saved = JSON.parse(await readFile(overridesFileFor(statePath), "utf8"));
  } catch {
    return;
  }

  const room = saved?.archipelago;
  if (!room?.url) return;

  try {
    const target = parseRoomUrl(room.url);
    const events = Array.isArray(room.events) ? room.events.filter((entry) => ROOM_EVENTS.includes(entry)) : [];
    config.archipelago = [
      {
        id: String(room.id ?? "grewdon-room"),
        url: target.url,
        name: String(room.name ?? "Archipelago room"),
        mentions: Array.isArray(room.mentions) ? room.mentions : [],
        channel: String(room.channel ?? ""),
        events: events.length ? events : [...ROOM_EVENTS],
      },
    ];
    log(`[archipelago] using the room set with /meret: ${target.url}`);
  } catch (error) {
    warn(`[archipelago] the saved room did not work (${error.message}); using config.json`);
  }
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
  await applyRoomOverride(config, statePath);
  const state = await loadState(statePath);

  const sources = args.source
    ? config.sources.filter((source) => source.id === args.source)
    : config.sources;
  const rooms = args.source
    ? config.archipelago.filter((room) => room.id === args.source)
    : config.archipelago;
  if (!sources.length && !rooms.length) {
    const available = [...config.sources, ...config.archipelago].map((entry) => entry.id).join(", ");
    throw new Error(`No source with id "${args.source}". Configured: ${available || "(none)"}`);
  }

  const twitch = twitchCredentials();
  const pending = [];
  const failures = [];
  let announced = 0;
  let ended = 0;
  let seeded = 0;
  let quiet = 0;

  const roomResult = await runArchipelago(rooms, { state, config, args, pending, failures });

  for (const source of sources) {
    if (source.kind === "twitch") {
      if (!twitch) {
        const message = "needs TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET (see README.md)";
        failures.push(`${source.id}: ${message}`);
        warn(`[${source.id}] ${message}`);
        continue;
      }
      try {
        const stats = await runTwitch(source, { state, config, twitch, args, pending });
        announced += stats.announced;
        ended += stats.ended;
        seeded += stats.seeded;
        quiet += stats.quiet;
      } catch (error) {
        failures.push(`${source.id}: ${error.message}`);
        warn(`[${source.id}] ${error.message}`);
      }
      continue;
    }

    let items;
    try {
      items = await feedItemsFor(source, state);
    } catch (error) {
      failures.push(`${source.id}: ${error.message}`);
      warn(`[${source.id}] ${error.message}`);
      continue;
    }

    const previous = state.sources[source.id];
    const known = new Set(previous?.seen ?? []);
    const fresh = items.filter((item) => !known.has(item.id));
    const cap = source.maxPerRun ?? config.maxPerRun;

    // Feeds re-shuffle their window, which can surface years-old posts as "unseen".
    // Skip anything older than the age limit so old posts are recorded quietly.
    const maxAgeDays = source.maxAgeDays ?? config.maxAgeDays;
    const cutoff = maxAgeDays ? Date.now() - maxAgeDays * 86400000 : null;
    const candidates = [];
    let skipped = 0;
    for (const item of fresh) {
      const published = item.publishedAt ? Date.parse(item.publishedAt) : NaN;
      if (cutoff && Number.isFinite(published) && published < cutoff) {
        skipped += 1;
        continue;
      }
      candidates.push(item);
    }

    let toAnnounce = [];
    let overflow = 0;

    if (!previous && !source.announceOnFirstRun) {
      seeded += items.length;
      log(
        `[${source.id}] first run for this source: recorded ${items.length} existing item(s) without announcing`,
      );
    } else if (skipped) {
      log(`[${source.id}] skipped ${skipped} item(s) older than ${maxAgeDays} day(s)`);
    }

    if (candidates.length && (previous || source.announceOnFirstRun)) {
      toAnnounce = candidates.slice(0, cap);
      overflow = candidates.length - toAnnounce.length;
    } else if (!candidates.length && !skipped) {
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
          await deliver([message], { channel: source.channel || "" });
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
      ...(previous ?? {}),
      seen: mergeSeen(
        items.map((item) => item.id),
        previous?.seen ?? [],
      ),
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

  // Consecutive failures per source, so a bridge that died quietly is noticed on the
  // third run instead of never. The counters live in state.json and survive restarts.
  const failing = new Map();
  for (const entry of failures) {
    const split = entry.indexOf(":");
    if (split > 0) failing.set(entry.slice(0, split), entry.slice(split + 1).trim());
  }
  for (const source of [...sources, ...rooms]) {
    const entry = state.sources[source.id] ?? (state.sources[source.id] = {});
    if (failing.has(source.id)) {
      entry.failures = (entry.failures ?? 0) + 1;
      entry.lastError = failing.get(source.id);
    } else {
      entry.failures = 0;
      entry.lastError = null;
    }
  }

  const brokenSources = [];
  const healedSources = [];
  for (const source of [...sources, ...rooms]) {
    const entry = state.sources[source.id] ?? {};
    const fails = entry.failures ?? 0;
    if (fails >= config.alerts.after && !entry.alerted) {
      brokenSources.push({ source, fails, error: entry.lastError ?? "" });
      entry.alerted = true;
    } else if (entry.alerted === true && fails === 0) {
      healedSources.push({ source });
      entry.alerted = false;
    }
  }

  await saveState(statePath, state);

  // One message when something breaks and one when it comes back, not one per run.
  if (config.alerts.channel && (brokenSources.length || healedSources.length)) {
    try {
      await deliver([buildSourceAlert(config, brokenSources, healedSources)], {
        channel: config.alerts.channel,
      });
      log(
        `alerted #${config.alerts.channel}: ${brokenSources.length} broken source(s), ${healedSources.length} recovered`,
      );
    } catch (error) {
      warn(`could not post the source alert: ${error.message}`);
    }
  }

  log(
    `Done: ${announced} announced, ${ended} stream(s) marked ended, ${roomResult.posts} room update(s), ${seeded + roomResult.seeded} recorded on first run, ${quiet} already up to date, ${failures.length} failure(s).`,
  );
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
