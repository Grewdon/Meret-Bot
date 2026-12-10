#!/usr/bin/env node
/**
 * Says out loud when Meret stops breathing.
 *
 * The gateway edits one heartbeat message every few hours. A message that stops changing
 * looks exactly like a quiet server, so nobody notices a dead process by looking at
 * Discord. This check reads that message from outside, from GitHub's runners, and posts
 * in the alert channel when the heartbeat goes stale — which also works when the host
 * itself is down.
 *
 *   node scripts/watchdog.js        # exits 0 when fresh, 1 when stale or missing
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://discord.com/api/v10";

/** The footer the heartbeat writes; it is how its message is found after a restart. */
const HEARTBEAT_FOOTER = "posted once";
/** Room for one slow beat: a heartbeat that is only a little late is not an outage. */
const SLACK_MS = 30 * 60_000;

const token = (process.env.DISCORD_BOT_TOKEN ?? "").trim();

function say(text) {
  console.log(`[watchdog] ${text}`);
}

/** "3 hours" or "45 minutes", for the alert a person reads. */
function ago(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

async function discord(pathname, method = "GET", body) {
  try {
    const response = await fetch(`${API}${pathname}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "user-agent": "meret-watchdog",
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { ok: response.ok, status: response.status, text: await response.text().catch(() => "") };
  } catch (error) {
    return { ok: false, status: 0, text: error.message };
  }
}

async function main() {
  // A watchdog that fails on a missing secret is noise: the alerts already run without it.
  if (!token) {
    say("DISCORD_BOT_TOKEN is not set, so the heartbeat cannot be read; nothing checked");
    return 0;
  }

  const config = await loadConfig(path.join(ROOT, "config.json"));
  const channel = config.heartbeat.channel;
  if (!channel) {
    say("config.json has no heartbeat.channel, so there is nothing to watch");
    return 0;
  }

  const listed = await discord(`/channels/${channel}/messages?limit=50`);
  if (!listed.ok) {
    say(`could not read the heartbeat channel (HTTP ${listed.status}: ${listed.text.slice(0, 160)})`);
    return 1;
  }

  let messages = [];
  try {
    messages = JSON.parse(listed.text);
  } catch {
    messages = [];
  }

  // Newest first, so the first match is the one the gateway is editing now.
  const beat = (Array.isArray(messages) ? messages : []).find(
    (message) =>
      message?.author?.bot && String(message?.embeds?.[0]?.footer?.text ?? "").startsWith(HEARTBEAT_FOOTER),
  );
  const stamp = beat ? (beat.edited_timestamp ?? beat.timestamp) : "";
  const at = stamp ? Date.parse(stamp) : NaN;
  const ageMs = Number.isFinite(at) ? Date.now() - at : Infinity;
  const limitMs = config.heartbeat.hours * 3600_000 + SLACK_MS;

  if (ageMs <= limitMs) {
    say(`heartbeat is fresh (${ago(ageMs)} old)`);
    return 0;
  }

  // One alert an hour, not one every run: a long outage must not page the channel 6 times.
  if (new Date().getUTCMinutes() >= 10) {
    say("stale, already warned this hour");
    return 1;
  }

  const why = beat
    ? `Meret has not updated her heartbeat for ${ago(ageMs)}. She is probably down: check the panel and restart her.`
    : `Meret has no heartbeat message in <#${channel}>. She has not started since the channel was cleared, so check the panel.`;
  say(beat ? `stale (${ago(ageMs)}), warning #${config.alerts.channel}` : `no heartbeat found, warning #${config.alerts.channel}`);

  if (!config.alerts.channel) {
    say("config.json has no alerts.channel, so there is nowhere to warn");
    return 1;
  }

  const posted = await discord(`/channels/${config.alerts.channel}/messages`, "POST", {
    content: why,
    allowed_mentions: { parse: [] },
  });
  if (!posted.ok) say(`could not post the warning (HTTP ${posted.status}: ${posted.text.slice(0, 160)})`);
  return 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[watchdog] ${error.message}`);
    process.exitCode = 1;
  });
