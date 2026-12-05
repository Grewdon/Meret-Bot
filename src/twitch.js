import { readFileSync } from "node:fs";
import { USER_AGENT, toIsoDate, truncate } from "./util.js";

let cachedToken = { value: null, expiresAt: 0 };

/**
 * Where the Twitch credentials come from. The environment is the usual home for them, but
 * a file wins when it exists, for the same reason DISCORD_TOKEN_FILE wins over
 * DISCORD_BOT_TOKEN: some hosts' env editors can read nothing back, so rotating one secret
 * means retyping the whole list. A file needs no redeploy and no env edit at all.
 *   TWITCH_CREDENTIALS_FILE defaults to /root/meret-twitch; set it to "" to disable.
 */
const CREDENTIALS_FILE = (process.env.TWITCH_CREDENTIALS_FILE ?? "/root/meret-twitch").trim();

/**
 * Reads the file as `TWITCH_CLIENT_ID=…` / `TWITCH_CLIENT_SECRET=…` lines, or as bare
 * lines: one line is the new secret on its own, two are the client id then the secret.
 * A missing file, or one with nothing usable in it, returns null so the env still applies.
 */
function credentialsFromFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (!lines.length) return null;

  const values = {};
  const bare = [];
  for (const line of lines) {
    const at = line.indexOf("=");
    if (at > 0) {
      const key = line.slice(0, at).trim().toUpperCase();
      const value = line.slice(at + 1).trim().replace(/^["']|["']$/g, "");
      if (value) values[key] = value;
    } else if (at === -1) {
      bare.push(line.replace(/^["']|["']$/g, ""));
    }
  }
  // The common case is a file holding only the new secret, because only the secret
  // changed: the client id then comes from the environment as before.
  if (!values.TWITCH_CLIENT_ID && bare.length > 1) values.TWITCH_CLIENT_ID = bare[0];
  if (!values.TWITCH_CLIENT_SECRET && bare.length) values.TWITCH_CLIENT_SECRET = bare.at(-1);
  return values.TWITCH_CLIENT_ID || values.TWITCH_CLIENT_SECRET ? values : null;
}

export function twitchCredentials(env = process.env) {
  const fromFile = (CREDENTIALS_FILE && credentialsFromFile(CREDENTIALS_FILE)) || {};
  const clientId = fromFile.TWITCH_CLIENT_ID || env.TWITCH_CLIENT_ID?.trim();
  const clientSecret = fromFile.TWITCH_CLIENT_SECRET || env.TWITCH_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

async function accessToken({ clientId, clientSecret }) {
  if (cachedToken.value && Date.now() < cachedToken.expiresAt) return cachedToken.value;

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "client_credentials",
  });
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error(`Twitch token request failed (HTTP ${response.status}); check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET`);
  }
  const json = await response.json();
  if (!json.access_token) throw new Error("Twitch did not return an access token");
  cachedToken = {
    value: json.access_token,
    expiresAt: Date.now() + Math.max(60, (json.expires_in ?? 3600) - 120) * 1000,
  };
  return cachedToken.value;
}

/** Returns one item per live channel; an empty array means the channel is offline. */
export async function fetchTwitchLive(logins, credentials) {
  if (!logins.length) return [];
  const token = await accessToken(credentials);
  const params = new URLSearchParams();
  for (const login of logins) params.append("user_login", login);

  const response = await fetch(`https://api.twitch.tv/helix/streams?${params.toString()}`, {
    headers: {
      "client-id": credentials.clientId,
      authorization: `Bearer ${token}`,
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error(`Twitch streams request failed (HTTP ${response.status})`);
  }
  const json = await response.json();
  const streams = Array.isArray(json.data) ? json.data : [];

  return streams.map((stream) => {
    const viewers = Number(stream.viewer_count ?? 0);
    const details = [
      "Live now",
      stream.game_name ? stream.game_name : "",
      viewers > 0 ? `${viewers.toLocaleString("en-US")} viewers` : "",
    ].filter(Boolean);

    return {
      id: `twitch:${stream.id}`,
      login: String(stream.user_login ?? "").toLowerCase(),
      title: truncate(stream.title || `${stream.user_name} is live`, 250),
      url: `https://twitch.tv/${stream.user_login}`,
      summary: details.join(" • "),
      game: stream.game_name || null,
      viewers,
      publishedAt: toIsoDate(stream.started_at),
      imageUrl: stream.thumbnail_url
        ? String(stream.thumbnail_url).replace("{width}", "640").replace("{height}", "360")
        : null,
    };
  });
}
