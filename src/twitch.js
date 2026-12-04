import { USER_AGENT, toIsoDate, truncate } from "./util.js";

let cachedToken = { value: null, expiresAt: 0 };

export function twitchCredentials(env = process.env) {
  const clientId = env.TWITCH_CLIENT_ID?.trim();
  const clientSecret = env.TWITCH_CLIENT_SECRET?.trim();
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
