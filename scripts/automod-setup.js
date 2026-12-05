#!/usr/bin/env node
/**
 * Creates (or updates) Discord's own AutoMod rules for a guild, so spam, invite links,
 * keyword lists and mention floods are blocked by Discord rather than by this bot.
 * They keep working while the phone sleeps and need no gateway connection or intent.
 *
 *   DISCORD_GUILD_ID=123 bun run moderate:setup --dry-run   # show what would change
 *   DISCORD_GUILD_ID=123 bun run moderate:setup --apply     # create/update them
 *   DISCORD_GUILD_ID=123 bun run moderate:setup --check     # exit 1 if anything drifted
 *
 * Needs DISCORD_BOT_TOKEN with Manage Server in that guild (invite the bot with it).
 * Keywords come from config.json's moderation.blockedWords when that block exists.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { USER_AGENT, truncate } from "../src/util.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://discord.com/api/v10";
const PREFIX = "Meret";

const token = (process.env.DISCORD_BOT_TOKEN ?? "").trim();
const guildId = (process.env.DISCORD_GUILD_ID ?? "").trim();
const apply = process.argv.includes("--apply");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

if (!token) fail("set DISCORD_BOT_TOKEN (the bot needs Manage Server in the guild).");
if (!/^\d{5,25}$/.test(guildId)) {
  fail("set DISCORD_GUILD_ID to the numeric id of the server (Developer Mode → right-click the server → Copy Server ID).");
}

async function api(pathname, init = {}) {
  const response = await fetch(`${API}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bot ${token}`,
      "user-agent": USER_AGENT,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.text().catch(() => "");
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${pathname} → HTTP ${response.status}: ${truncate(body, 300)}`);
  }
  return body ? JSON.parse(body) : null;
}

/** Keywords from config.json, which is optional here (this script is useful without it). */
async function blockedWords() {
  const file = (process.env.CONFIG ?? "").trim() || path.join(ROOT, "config.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    const words = parsed?.moderation?.blockedWords;
    if (!Array.isArray(words)) return [];
    return words
      .map((word) => String(word ?? "").trim())
      .filter((word) => word.length > 0 && word.length <= 60)
      .slice(0, 100);
  } catch {
    return [];
  }
}

function rule(name, trigger, metadata, actions) {
  return {
    name: `${PREFIX}: ${name}`,
    event_type: 1, // MESSAGE_SEND
    trigger_type: trigger,
    trigger_metadata: metadata,
    actions,
    enabled: true,
  };
}

const BLOCK = { type: 1 }; // block the message
const timeout = (seconds) => ({ type: 3, metadata: { duration_seconds: seconds } });

/** The rules this script owns; re-running updates each one in place. */
function desiredRules(words) {
  const rules = [
    rule("spam", 3, undefined, [BLOCK, timeout(600)]),
    rule(
      "invite links",
      1,
      {
        regex_patterns: ["discord(?:\\.gg|app\\.com/invite|app\\.gg|me)/[A-Za-z0-9-]+"],
      },
      [BLOCK],
    ),
    rule("mention floods", 5, { mention_total_limit: 6 }, [BLOCK]),
    rule("slurs and profanity", 4, { presets: [1] }, [BLOCK]),
  ];
  if (words.length) rules.push(rule("keywords", 1, { keyword_filter: words }, [BLOCK]));
  return rules;
}

const TRIGGERS = { 1: "keyword", 3: "spam", 4: "keyword preset", 5: "mention spam" };

const words = await blockedWords();
const desired = desiredRules(words);
console.log(`${desired.length} rules for guild ${guildId}${words.length ? ` (${words.length} keywords)` : ""}`);

let existing;
try {
  existing = await api(`/guilds/${guildId}/auto-moderation/rules`);
} catch (error) {
  fail(
    `${error.message}\n` +
      "A 403 means the bot is missing Manage Server; a 401 means the token is wrong.",
  );
}

const byName = new Map((existing ?? []).filter((entry) => entry.name?.startsWith(`${PREFIX}: `)).map((entry) => [entry.name, entry]));

// Rules the server already has, by someone else and switched on: the page has its own
// anti-spam, so adding a second rule for the same trigger would only double-punish.
const covered = new Set(
  (existing ?? [])
    .filter((entry) => entry.enabled && !entry.name?.startsWith(`${PREFIX}: `))
    .map((entry) => entry.trigger_type),
);

// --check compares what is live with what this script wants and exits 1 on any drift,
// so a rule toggled off in the Discord UI does not stay off unnoticed.
if (process.argv.includes("--check")) {
  const drift = [];
  for (const entry of desired) {
    const current = byName.get(entry.name);
    if (!current) {
      if (covered.has(entry.trigger_type)) {
        console.log(`not ours (the server has its own ${TRIGGERS[entry.trigger_type]} rule): ${entry.name}`);
        continue;
      }
      drift.push(`missing: ${entry.name}`);
      continue;
    }
    if (current.enabled !== true) drift.push(`disabled: ${entry.name}`);
    if (current.trigger_type !== entry.trigger_type) drift.push(`different trigger: ${entry.name}`);
    const liveActions = JSON.stringify((current.actions ?? []).map((action) => action.type).sort());
    const wantedActions = JSON.stringify(entry.actions.map((action) => action.type).sort());
    if (liveActions !== wantedActions) drift.push(`different actions: ${entry.name}`);
  }
  if (drift.length) {
    for (const line of drift) console.log(line);
    console.log(`\n${drift.length} rule(s) drifted from config.json and this script.`);
    console.log("Run moderate:setup --apply to put them back.");
    process.exit(1);
  }
  console.log("all AutoMod rules match; nothing to do.");
  process.exit(0);
}

if (!apply) {
  console.log("dry run: nothing was sent. Add --apply to create or update them.\n");
  for (const entry of desired) {
    if (covered.has(entry.trigger_type) && !byName.has(entry.name)) {
      console.log(`(skipped ${entry.name}: the server already has an enabled ${TRIGGERS[entry.trigger_type]} rule)`);
      continue;
    }
    console.log(JSON.stringify(entry, null, 2));
  }
  process.exit(0);
}

for (const entry of desired) {
  const current = byName.get(entry.name);
  if (!current && covered.has(entry.trigger_type)) {
    console.log(`kept the server's own ${TRIGGERS[entry.trigger_type]} rule; not adding ${entry.name}`);
    continue;
  }
  try {
    if (current) {
      await api(`/guilds/${guildId}/auto-moderation/rules/${current.id}`, {
        method: "PATCH",
        body: JSON.stringify(entry),
      });
      console.log(`updated ${entry.name} (${current.id})`);
    } else {
      const created = await api(`/guilds/${guildId}/auto-moderation/rules`, {
        method: "POST",
        body: JSON.stringify(entry),
      });
      console.log(`created ${entry.name} (${created?.id ?? "?"})`);
    }
  } catch (error) {
    console.error(`could not apply ${entry.name}: ${error.message}`);
    process.exitCode = 1;
  }
}

console.log("\nDone. AutoMod rules run on Discord's side: they keep working when the phone is asleep.");
