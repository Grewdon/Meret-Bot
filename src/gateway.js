#!/usr/bin/env node
/**
 * Keeps the bot connected to Discord's gateway all day, so it shows up in the server
 * as an online/idle member instead of only existing as a REST token. Alerts still run
 * on the same schedule, in this same process.
 *
 *   node src/gateway.js                 # presence + a feed check every INTERVAL seconds
 *   INTERVAL=120 node src/gateway.js    # check more often
 *
 * Needs Node 22+ (for the built-in WebSocket) or Bun. Discord's gateway cannot be held
 * open over plain HTTP, which is why the GitHub Actions copy can only poll.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { USER_AGENT, humanDuration, log, truncate, warn } from "./util.js";
import { loadConfig } from "./config.js";
import { FloodTracker, checkMessage, isExempt } from "./moderation.js";
import { createNsfwWatch } from "./nsfw.js";
import { STAFF_REFRESH_MS, createStaffWatch } from "./staff.js";
import { createHeartbeat } from "./heartbeat.js";
import { createRaidWatch } from "./raid.js";
import { createStrikes } from "./strikes.js";
import {
  applyOverrides,
  createCommandHandler,
  loadOverrides,
  registerCommands,
  saveOverrides,
} from "./commands.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://discord.com/api/v10";

// Discord closes with these when retrying is pointless (bad token, bad intents, etc).
const FATAL_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

const STATUSES = ["online", "idle", "dnd", "invisible"];

// Presence needs no intents at all. Moderation has to read messages, and
// MESSAGE_CONTENT is privileged: it only works when it is enabled in the Developer
// Portal. Both stay 0 while moderation is off, so nothing about chatting is read.
const GUILD_MESSAGES_INTENT = 1 << 9;
const MESSAGE_CONTENT_INTENT = 1 << 15;
let intents = 0;
let moderation = null;
let flood = null;
let staff = null;
let strikes = null;
let raidWatch = null;
let nsfw = null;
let commands = null;
let heartbeat = null;
let overrides = {};
// Read from config.json and the environment so /meret post can name the same brand and
// the same default channel as the feed alerts.
let brand = "";
let announceChannel = "";

/**
 * Where the bot token comes from: a file wins over the environment, because some hosts'
 * env editors are easy to get wrong (Homedroid only saves its list when "Replace the
 * variables" is ticked) and a file outside the project survives every redeploy.
 *   DISCORD_TOKEN_FILE defaults to /root/meret-token
 */
const TOKEN_SOURCE = "DISCORD_BOT_TOKEN";
const TOKEN_FILE = (process.env.DISCORD_TOKEN_FILE ?? "/root/meret-token").trim();

function resolveToken() {
  if (TOKEN_FILE) {
    try {
      const fromFile = readFileSync(TOKEN_FILE, "utf8").trim();
      if (fromFile) return { value: fromFile, source: TOKEN_FILE };
    } catch {
      // no file there: fall back to the environment
    }
  }
  return { value: (process.env[TOKEN_SOURCE] ?? "").trim(), source: TOKEN_SOURCE };
}

const resolved = resolveToken();
const token = resolved.value;
const tokenSource = resolved.source;
// The checks run as a child process and read DISCORD_BOT_TOKEN themselves, so hand them
// the token that was actually resolved instead of whatever the environment held.
process.env.DISCORD_BOT_TOKEN = token;

const interval = Math.max(60, Number.parseInt(process.env.INTERVAL ?? "300", 10) || 300);
const skipChecks = process.env.SKIP_CHECKS === "1";

/**
 * The one message that shows the deployment is alive. It is posted once and edited from
 * then on, so a quiet channel keeps one line of proof instead of a new one every beat.
 */
function heartbeatPayload() {
  const staffState = staff?.snapshot?.()[0] ?? null;
  return {
    embeds: [
      {
        author: { name: "💓 Meret is alive" },
        description: health.lastError ? `last error: ${truncate(health.lastError, 300)}` : undefined,
        color: health.state === "connected" ? 0x2ecc71 : 0xfaa61a,
        fields: [
          { name: "State", value: `${health.state}${sessionId ? ", connected" : ""}`, inline: true },
          { name: "Presence", value: presenceFromEnv().status, inline: true },
          { name: "Uptime", value: `${(process.uptime() / 3600).toFixed(1)}h`, inline: true },
          {
            name: "Moderation",
            value: moderation
              ? `${moderation.action}${staffState ? `, ${staffState.roles} staff role(s)` : ", staff list not read yet"}`
              : "off",
            inline: true,
          },
          {
            name: "Last feed check",
            value: lastCheck ? `${lastCheck.finishedAt} (exit ${lastCheck.code})` : "none yet",
            inline: true,
          },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: "posted once, edited since — if this stops changing, the bot is down" },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

/**
 * Idle by default: the bot sits in the server quietly unless you ask for something else.
 * Type 4 is a custom status, which shows the text with no verb in front of it, so
 * "Watching the Troupe" reads exactly that instead of Discord adding its own line.
 */
function presenceFromEnv() {
  const wanted = (process.env.PRESENCE_STATUS ?? "idle").trim().toLowerCase();
  const status = STATUSES.includes(wanted) ? wanted : "idle";
  const name = (process.env.PRESENCE_ACTIVITY ?? "").trim();
  const parsed = Number.parseInt(process.env.PRESENCE_ACTIVITY_TYPE ?? "0", 10);
  const type = Number.isInteger(parsed) ? parsed : 0;
  return {
    status,
    since: null,
    afk: status === "idle",
    activities: name ? [activityFor(name, type)] : [],
  };
}

/** One activity: a custom status carries its text in `state`, the rest carry it in `name`. */
function activityFor(name, type) {
  const text = name.slice(0, 128);
  if (type === 4) return { name: "Custom Status", type: 4, state: text };
  return { name: text, type };
}

/** How the presence reads, for the startup log, so a wrong setting is visible there. */
function presenceLabel(presence) {
  const activity = presence.activities[0];
  if (!activity) return "no activity";
  if (activity.type === 4) return `custom status: ${activity.state ?? activity.name}`;
  return `type ${activity.type}: ${activity.name}`;
}

/** The raw token as configured, before trimming. */
function rawToken() {
  if (tokenSource === TOKEN_SOURCE) return process.env[TOKEN_SOURCE] ?? "";
  try {
    return readFileSync(tokenSource, "utf8");
  } catch {
    return token;
  }
}

/**
 * What the configured token looks like, never the token itself. A bot token is about
 * 60-75 characters in three dot-separated parts, and its first part is the bot's user
 * id in base64: a wrong length or a different id explains a 401 without the secret
 * leaving the machine. The fingerprint lets the value be compared with the one in the
 * Developer Portal: printf '%s' 'TOKEN' | sha256sum | cut -c1-12
 */
function tokenShape() {
  const raw = rawToken();
  const trimmed = raw.trim();
  let appId = null;
  try {
    const decoded = Buffer.from(trimmed.split(".")[0] ?? "", "base64url").toString("latin1");
    if (/^\d{17,20}$/.test(decoded)) appId = decoded;
  } catch {
    appId = null;
  }
  return {
    source: tokenSource,
    length: raw.length,
    parts: trimmed.split(".").length,
    quotes: /["']/.test(trimmed),
    whitespace: /\s/.test(trimmed),
    appId,
    fingerprint: createHash("sha256").update(trimmed).digest("hex").slice(0, 12),
  };
}

if (typeof WebSocket !== "function") {
  console.error(
    "error: this build of Node has no WebSocket support. Use Node 22+ or Bun for gateway mode;\n" +
      "the polling entry point (src/index.js) still works on Node 20.",
  );
  process.exit(1);
}

let stopping = false;
let sessionId = null;
let resumeUrl = null;
let seq = null;
let socket = null;
let child = null;
let checkTimer = null;
let checkRunning = false;
let lastCheck = null;
let healthServer = null;
let staffTimer = null;

// Surfaced by the health endpoint, so a broken deployment reports why instead of
// looking like a restart loop. States: starting, connecting, connected, error.
const health = { state: "starting", lastError: null };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Overrides live beside the state file, which is on storage that survives a redeploy. */
function overridesPath() {
  const statePath = (process.env.STATE ?? "").trim();
  if (statePath) return path.join(path.dirname(statePath), "runtime-overrides.json");
  return path.join(ROOT, "runtime-overrides.json");
}

async function discoverGateway() {
  const response = await fetch(`${API}/gateway/bot`, {
    headers: { authorization: `Bot ${token}`, "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Discord refused the gateway lookup (HTTP ${response.status}): ${truncate(body, 300)}`);
  }
  const parsed = JSON.parse(body);
  if (!parsed?.url) throw new Error("Discord did not return a gateway URL.");
  const remaining = parsed.session_start_limit?.remaining;
  if (Number.isInteger(remaining) && remaining < 2) {
    warn(`only ${remaining} gateway session start(s) left today; restarts will be rate limited`);
  }
  return parsed.url;
}

function identifyPayload(presence) {
  return {
    op: 2,
    d: {
      token,
      // Presence needs no intents at all: this bot only reads feeds. Moderation adds
      // the message intents (see loadModeration).
      intents,
      properties: { os: process.platform, browser: "meret", device: "meret" },
      presence,
    },
  };
}

/** One connection attempt; resolves when the socket closes, with why it closed. */
function session(url, presence) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}?v=10&encoding=json`);
    let heartbeatTimer = null;
    let acked = true;
    let why = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeatTimer);
      resolve(result);
    };

    const send = (payload) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(payload));
    };

    const beat = () => {
      if (!acked) {
        // Missed the previous ack: the connection is a zombie, start over.
        why = "no heartbeat ack";
        try {
          ws.close(4000, "heartbeat timeout");
        } catch {
          // already closing
        }
        return;
      }
      acked = false;
      send({ op: 1, d: seq });
    };

    ws.addEventListener("open", () => {
      if (stopping) {
        ws.close(1000, "shutting down");
        return finish({ code: 1000, why: "stopped" });
      }
    });

    ws.addEventListener("error", () => {
      // A close event usually follows; the guard covers the case where it does not.
      if (ws.readyState === 3) finish({ code: 0, why: "connection failed" });
    });

    ws.addEventListener("message", (event) => {
      let payload;
      try {
        payload = JSON.parse(typeof event.data === "string" ? event.data : "");
      } catch {
        return;
      }
      if (typeof payload.s === "number") seq = payload.s;

      if (payload.op === 10) {
        const ms = Math.max(500, payload.d?.heartbeat_interval ?? 41250);
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(beat, ms);
        // Small jitter so a burst of restarts doesn't sync up.
        setTimeout(beat, Math.random() * ms);
        if (sessionId && resumeUrl) {
          send({ op: 6, d: { token, session_id: sessionId, seq } });
        } else {
          send(identifyPayload(presence));
        }
        return;
      }

      if (payload.op === 11) {
        acked = true;
        return;
      }

      if (payload.op === 1) {
        beat();
        return;
      }

      if (payload.op === 7) {
        why = "server asked us to reconnect";
        ws.close(4000, "reconnect");
        return;
      }

      if (payload.op === 9) {
        sessionId = null;
        resumeUrl = null;
        seq = null;
        why = "session invalidated";
        ws.close(4000, "new session");
        return;
      }

      if (payload.op === 0 && payload.t === "MESSAGE_CREATE") {
        void handleMessage(payload.d);
        return;
      }

      // An edit can turn a harmless message into an invite or a slur, so it is judged too
      // (AutoMod also checks edits; this is the bot-side half of the same guard).
      if (payload.op === 0 && payload.t === "MESSAGE_UPDATE") {
        void handleMessage(payload.d, { edit: true });
        return;
      }

      if (payload.op === 0 && payload.t === "INTERACTION_CREATE") {
        void commands?.handle(payload.d);
        return;
      }

      if (payload.op === 0) {
        if (payload.t === "READY") {
          sessionId = payload.d?.session_id ?? null;
          resumeUrl = payload.d?.resume_gateway_url ?? null;
          const name = payload.d?.user?.username ?? "the bot";
          log(`connected as ${name}; presence is "${presence.status}" (${presenceLabel(presence)})`);
          health.state = "connected";
          health.lastError = null;
          acked = true;
          // Read who runs each guild now, so the first message is judged with the staff
          // list already known instead of being left alone while it loads.
          for (const guild of payload.d?.guilds ?? []) void staff?.refresh(guild.id);
          // Re-assert presence so it survives reconnects.
          send({ op: 3, d: presence });
        } else if (payload.t === "RESUMED") {
          log("reconnected to the same session");
          health.state = "connected";
          health.lastError = null;
          acked = true;
          send({ op: 3, d: presence });
        }
      }
    });

    ws.addEventListener("close", (event) => {
      finish({ code: event.code, reason: event.reason, why: why || "closed" });
    });

    ws.addEventListener("open", () => {
      socket = ws;
    });

    setTimeout(() => {
      if (ws.readyState === 0) {
        try {
          ws.close(4000, "connect timeout");
        } catch {
          // ignore
        }
        reject(new Error("the gateway did not answer within 20s"));
      }
    }, 20000).unref?.();
  });
}

/** One authenticated request to Discord's REST API; throws with the body on failure. */
async function discordRequest(pathname, init = {}) {
  const response = await fetch(`${API}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bot ${token}`,
      "user-agent": USER_AGENT,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: init.signal ?? AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${init.method ?? "GET"} ${pathname} → HTTP ${response.status}: ${truncate(detail, 200)}`);
  }
  return response;
}

/**
 * Deletes a flagged message, maybe times the member out, and reports it.
 * `edit` is set for MESSAGE_UPDATE, so the log says which kind of message it was.
 */
async function punish(message, verdict, { edit = false } = {}) {
  const channelId = message.channel_id;
  const guildId = message.guild_id;
  const userId = message.author?.id;
  // Shadow mode reports exactly what would happen and changes nothing, so the rules can
  // be tuned against real chatter before they remove anything.
  const shadow = moderation.action === "shadow";

  if (!shadow) {
    try {
      await discordRequest(`/channels/${channelId}/messages/${message.id}`, { method: "DELETE" });
    } catch (error) {
      warn(`[mod] could not delete a message: ${error.message}`);
    }
  }

  // Escalation turns repeat offences into longer timeouts; without it the fixed
  // timeoutMinutes applies, and plain "delete" times nobody out at all.
  let timeoutMinutes = 0;
  if (!shadow && guildId && userId) {
    if (moderation.escalation.enabled) {
      const strike = strikes ? strikes.hit(userId) : 1;
      const steps = moderation.escalation.steps;
      timeoutMinutes = steps[Math.min(strike, steps.length) - 1];
    } else if (moderation.action === "timeout") {
      timeoutMinutes = moderation.timeoutMinutes;
    }
  }

  // A timeout only lands when the bot's own role sits above the member's highest role.
  // Administrator does not lift that rule, and Discord answers 403 instead, so what
  // Discord accepted is tracked here and reported: the log and the DM must not claim a
  // timeout that never happened.
  let timedOut = 0;
  let timeoutRefused = false;
  if (timeoutMinutes > 0) {
    const until = new Date(Date.now() + timeoutMinutes * 60000).toISOString();
    try {
      await discordRequest(`/guilds/${guildId}/members/${userId}`, {
        method: "PATCH",
        body: JSON.stringify({ communication_disabled_until: until }),
      });
      timedOut = timeoutMinutes;
    } catch (error) {
      timeoutRefused = true;
      warn(
        `[mod] could not time out ${userId} for ${humanDuration(timeoutMinutes)}: ${error.message}` +
          (/HTTP 403/.test(error.message)
            ? "; the Meret role must sit above that member's highest role (Server Settings → Roles)"
            : ""),
      );
    }
  }

  const headline = shadow ? `would remove: ${verdict.rule}` : verdict.rule;
  log(
    `[mod] ${headline}: ${message.author?.username ?? userId} in #${channelId} (${verdict.reason})` +
      (timedOut ? `; timed out ${humanDuration(timedOut)}` : "") +
      (timeoutRefused ? "; timeout FAILED" : ""),
  );

  // Tell the member why, when the server asks for it. Closed DMs are normal, not a fault.
  if (moderation.dmOffender && userId && !shadow) {
    try {
      await dmOffender(userId, verdict, timedOut);
    } catch (error) {
      warn(`[mod] could not DM ${userId}: ${error.message}`);
    }
  }

  if (!moderation.logChannel) return;
  const embed = {
    author: { name: `🛡️ ${verdict.rule}` },
    description: truncate(message.content ?? "", 700) || attachmentNote(message),
    color: shadow ? 0xfaa61a : 0xed4245,
    fields: [
      { name: "Member", value: `<@${userId}>`, inline: true },
      { name: "Channel", value: `<#${channelId}>`, inline: true },
      { name: "Why", value: truncate(verdict.reason, 200), inline: true },
    ],
    timestamp: new Date().toISOString(),
    footer: {
      text:
        "Meret moderation" +
        (shadow ? " • shadow: nothing was deleted" : "") +
        (timedOut ? ` • timed out ${humanDuration(timedOut)}` : "") +
        (timeoutRefused ? " • timeout refused by Discord (role order)" : "") +
        (edit ? " • edited message" : ""),
    },
  };
  // A timeout that landed can be lifted again from the log, because a moderator who sees
  // a wrong call should not have to hunt for the member. A deleted message cannot be put
  // back: Discord has no undo for that, so there is no button for it.
  const components = timedOut
    ? [
        {
          type: 1,
          components: [
            { type: 2, style: 2, label: "Clear timeout", custom_id: `meret:untimeout:${guildId}:${userId}` },
          ],
        },
      ]
    : undefined;
  try {
    await discordRequest(`/channels/${moderation.logChannel}/messages`, {
      method: "POST",
      body: JSON.stringify({ embeds: [embed], components, allowed_mentions: { parse: [] } }),
    });
  } catch (error) {
    warn(`[mod] could not post to the log channel: ${error.message}`);
  }
}

/** Sends the member a short reason for the removal, so it is not just silence. */
async function dmOffender(userId, verdict, timeoutMinutes) {
  const opened = await discordRequest("/users/@me/channels", {
    method: "POST",
    body: JSON.stringify({ recipient_id: userId }),
  });
  const dm = await opened.json();
  if (!dm?.id) throw new Error("Discord did not return a DM channel");
  const lines = [
    `Your message was removed in the server: ${verdict.reason}.`,
    timeoutMinutes ? `You are timed out for ${humanDuration(timeoutMinutes)}.` : "",
    "If you think this is a mistake, ask a moderator.",
  ].filter(Boolean);
  await discordRequest(`/channels/${dm.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: lines.join("\n"), allowed_mentions: { parse: [] } }),
  });
}

/** What the log shows for a message with no text, such as a picture-only post. */
function attachmentNote(message) {
  const count = Array.isArray(message?.attachments) ? message.attachments.length : 0;
  return count ? `(${count} attachment${count === 1 ? "" : "s"}, no text)` : "(no text)";
}

async function handleMessage(message, { edit = false } = {}) {
  if (!moderation || !message) return;
  try {
    // An edit is judged again but skipped by the repeat tracker: editing one message
    // four times is not the same thing as posting the same text four times.
    let verdict = checkMessage(message, moderation, edit ? null : flood, staff);
    // Pictures are a check of their own: an image-only message has no text to read, and
    // a caption that passes can still sit under a nude photo.
    if (!verdict && nsfw && !isExempt(message, moderation, staff)) {
      verdict = await nsfw.scan(message);
    }
    if (verdict) await punish(message, verdict, { edit });
    const raid = raidWatch?.observe(message);
    if (raid) await reportRaid(raid);
  } catch (error) {
    warn(`[mod] ${error.message}`);
  }
}

/** One alert per burst of brand-new members posting at once. It deletes nothing. */
async function reportRaid(raid) {
  log(`[mod] possible raid: ${raid.members.length} recently joined members posted within ${raid.windowSeconds}s`);
  if (!moderation.logChannel) return;
  const embed = {
    author: { name: "🚨 possible raid" },
    description:
      `${raid.members.length} members who joined recently posted within ${raid.windowSeconds}s.\n` +
      raid.members.slice(0, 10).map((id) => `<@${id}>`).join(" "),
    color: 0xfaa61a,
    timestamp: new Date().toISOString(),
    footer: { text: "Meret moderation • raid watch: nothing was deleted, this one is for a human" },
  };
  try {
    await discordRequest(`/channels/${moderation.logChannel}/messages`, {
      method: "POST",
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
    });
  } catch (error) {
    warn(`[mod] could not post the raid alert: ${error.message}`);
  }
}

/**
 * Turns live moderation on when config.json has a moderation block. Failing to read
 * the config only turns moderation off: the alerts keep working either way.
 */
async function loadModeration() {
  if ((process.env.MODERATION ?? "").trim() === "0") return;
  const file = (process.env.CONFIG ?? "").trim() || path.join(ROOT, "config.json");
  let config;
  try {
    config = await loadConfig(file);
  } catch (error) {
    warn(`moderation is off: ${error.message}`);
    return;
  }
  if (!config.moderation?.enabled) return;
  moderation = config.moderation;
  brand = config.brand;
  announceChannel = (process.env.DISCORD_CHANNEL_ID ?? "").trim();
  intents = GUILD_MESSAGES_INTENT | MESSAGE_CONTENT_INTENT;
  flood = new FloodTracker(moderation.spam);
  // Who runs the server is read from Discord rather than from config.json, so staff are
  // recognised by permission and stay exempt when roles or holders change.
  staff = createStaffWatch({ token, userAgent: USER_AGENT, log, warn });
  strikes = createStrikes({ resetHours: moderation.escalation.resetHours });
  // The image model runs here, so it stays off unless config.json asks for it; a missing
  // package only says so in the log.
  nsfw = await createNsfwWatch({ settings: moderation.nsfw, log, warn });
  raidWatch = moderation.raid.enabled
    ? createRaidWatch({
        members: moderation.raid.members,
        windowSeconds: moderation.raid.windowSeconds,
        tenureHours: moderation.raid.tenureHours,
      })
    : null;
  // Say what will actually happen: with escalation on, "delete" still times people out.
  const mode = moderation.action === "timeout"
    ? `timeout ${humanDuration(moderation.timeoutMinutes)}`
    : moderation.action;
  const ladder = moderation.escalation.enabled
    ? `, escalating ${moderation.escalation.steps.map((minutes) => humanDuration(minutes)).join(" → ")}`
    : "";
  log(
    `moderation on (${mode}${ladder}); ` +
      "messages are read, so the Message Content intent must be enabled in the Developer Portal",
  );

  // A quiet channel that never changes is how a dead deployment looks, so one message is
  // posted and then edited on every beat.
  if (config.heartbeat?.channel) {
    heartbeat = createHeartbeat({
      token,
      channelId: config.heartbeat.channel,
      userAgent: USER_AGENT,
      describe: heartbeatPayload,
      log,
      warn,
    });
    heartbeat.start(config.heartbeat.hours * 3600_000);
  }
}

function runCheck() {
  if (stopping || checkRunning) return;
  checkRunning = true;
  // STATE is how the container points at its volume; pass it through so the check
  // doesn't write a throwaway state.json next to the code.
  const statePath = (process.env.STATE ?? "").trim();
  const args = [path.join(ROOT, "src", "index.js"), ...(statePath ? ["--state", statePath] : [])];
  child = spawn(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
  const started = Date.now();
  child.on("error", (error) => {
    checkRunning = false;
    child = null;
    warn(`could not start the check: ${error.message}`);
  });
  child.on("exit", (code) => {
    checkRunning = false;
    child = null;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    lastCheck = { finishedAt: new Date().toISOString(), code, seconds };
    if (code === 0) log(`check finished in ${seconds}s`);
    else warn(`check exited with code ${code} after ${seconds}s; the next one will retry`);
  });
}

/**
 * Hosts that build from git (Homedroid, and most PaaS-style panels) hand an app a PORT
 * and judge it unhealthy if nothing answers there, restarting it in a loop. This bot
 * listens to nothing, so when PORT is set it answers a plain health check instead.
 */
function startHealthServer(port) {
  healthServer = createServer((request, response) => {
    if (request.url !== "/" && request.url !== "/health") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found\n");
      return;
    }
    const body = JSON.stringify({
      ok: true,
      state: health.state,
      lastError: health.lastError,
      connected: sessionId !== null,
      presence: presenceFromEnv().status,
      checkRunning,
      lastCheck,
      moderation: moderation ? moderation.action : null,
      nsfw: nsfw ? "on" : null,
      escalation: moderation?.escalation?.enabled ? moderation.escalation.steps : null,
      staff: staff ? staff.snapshot() : null,
      heartbeat: heartbeat ? "on" : null,
      token: tokenShape(),
      uptimeSeconds: Math.round(process.uptime()),
    });
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    response.end(`${body}\n`);
  });
  healthServer.on("error", (error) => {
    warn(`health endpoint could not listen on ${port}: ${error.message}; carrying on without it`);
  });
  // Every interface, so the host's checker reaches it from outside the app's loopback.
  healthServer.listen(port, "0.0.0.0", () => log(`health endpoint on :${port}`));
}

async function main() {
  // The health endpoint comes up before anything touches the network, so a host that
  // probes the port sees this process and its problem instead of a restart loop.
  const port = Number.parseInt(process.env.PORT ?? "", 10);
  if (Number.isInteger(port) && port > 0) startHealthServer(port);

  await loadModeration();
  // Roles and their permissions change, so the staff list is re-read now and then.
  if (moderation && staff) {
    staffTimer = setInterval(() => void staff.refreshAll(), STAFF_REFRESH_MS);
  }

  // Settings retuned with /meret are kept beside the state file, which is on storage that
  // survives a redeploy; config.json stays the source of truth for everything else.
  const runtimePath = overridesPath();
  overrides = await loadOverrides(runtimePath);
  if (moderation) {
    applyOverrides(moderation, overrides);
    commands = createCommandHandler({
      moderation,
      overrides,
      token,
      brand,
      defaultChannel: announceChannel,
      saveOverrides: (next) => saveOverrides(runtimePath, next),
      status: () => ({
        state: health.state,
        presence: presenceFromEnv().status,
        lastCheck,
        staff: staff?.snapshot() ?? null,
      }),
      log,
      warn,
    });
    void registerCommands({ token, log, warn });
  }

  const presence = presenceFromEnv();
  let backoff = 2000;

  while (!stopping) {
    health.state = "connecting";
    let delay = backoff;
    try {
      if (!token) {
        throw new Error(
          "no bot token: write it to " +
            `${TOKEN_FILE} (or set DISCORD_BOT_TOKEN). Gateway mode connects as the bot, so it needs one.`,
        );
      }
      const gatewayUrl = (process.env.DISCORD_GATEWAY_URL ?? "").trim() || (await discoverGateway());
      log(`gateway: ${gatewayUrl} (token from ${tokenSource})`);

      const result = await session(gatewayUrl, presence);
      if (stopping) break;
      if (FATAL_CODES.has(result.code)) {
        const fatal = new Error(
          `Discord closed the connection (${result.code}${result.reason ? `: ${result.reason}` : ""}); ` +
            (result.code === 4014
              ? "enable the Message Content intent (Developer Portal → your app → Bot → Privileged Gateway Intents), or set MODERATION=0."
              : "the token or the app setup is wrong, so reconnecting will not help until it is fixed."),
        );
        fatal.fatal = true;
        throw fatal;
      }
      if (result.code === 1000) {
        log("connection closed normally; reconnecting");
      } else {
        warn(
          `connection dropped (${result.why}, code ${result.code}); reconnecting in ${Math.round(backoff / 1000)}s`,
        );
      }
    } catch (error) {
      if (stopping) break;
      health.state = "error";
      health.lastError = error.message;
      // A missing or rejected token stays that way, so knock at most once a minute
      // rather than hammering Discord; a fixed deployment restarts the process anyway.
      delay = error.fatal ? 60000 : backoff;
      warn(`${error.message}; retrying in ${Math.round(delay / 1000)}s`);
    }

    await sleep(delay);
    backoff = Math.min(backoff * 2, 60000);
    if (sessionId) backoff = 2000; // resume is cheap, so try again quickly
  }

  log("stopped");
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal} received; disconnecting`);
  clearInterval(checkTimer);
  clearInterval(staffTimer);
  heartbeat?.stop();
  healthServer?.close();
  if (child) child.kill("SIGTERM");
  try {
    socket?.close(1000, "shutting down");
  } catch {
    // already closed
  }
  setTimeout(() => process.exit(0), 200).unref();
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

if (!skipChecks) {
  // Let presence go up first, then check straight away and on the interval.
  setTimeout(runCheck, 5000);
  checkTimer = setInterval(runCheck, interval * 1000);
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exit(1);
});
