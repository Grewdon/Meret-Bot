/**
 * NSFW image checks through the SFW API, with its official SDK
 * (github.com/sfwbot/sfwapi-js). A message that carries an image is sent to the API,
 * which answers with a level: 0 everyday, 1 revealing, 2 implied nudity, 3 explicit.
 *
 * The SDK is the bot's only dependency. It is loaded on first use, and a missing copy
 * only turns image checking off with a line in the log: the alerts must keep running on
 * a host where nothing was installed.
 */
import { readFileSync } from "node:fs";

/** The key file, the same pattern as the bot token: a file wins over the environment. */
const KEY_FILE = (process.env.SFWAPI_KEY_FILE ?? "/root/meret-sfw").trim();
const ENV_KEY = "SFWAPI_API_KEY";
export const KEY_PLACE = KEY_FILE || ENV_KEY;

const IMAGE_TYPE = /^image\//i;
const IMAGE_NAME = /\.(png|apng|jpe?g|gif|webp|avif|bmp)$/i;

function keyFromFile(file) {
  if (!file) return "";
  try {
    const text = readFileSync(file, "utf8").trim();
    if (!text) return "";
    // A bare key is the usual case; "SFWAPI_API_KEY=..." also works.
    const line = text.split(/\r?\n/).find((entry) => entry.trim() && !entry.trim().startsWith("#")) ?? "";
    const value = line.includes("=") ? line.split("=").slice(1).join("=") : line;
    return value.trim().replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

/** The key from the file, else from the environment; "" when neither is set. */
export function resolveApiKey() {
  return keyFromFile(KEY_FILE) || (process.env[ENV_KEY] ?? "").trim();
}

/**
 * The image URLs on one message, up to `limit`. GIFs are still images to Discord, so
 * they are checked as one picture. Videos are left alone: they are not what this is for.
 */
export function imageUrls(message, limit) {
  const urls = [];
  for (const attachment of message?.attachments ?? []) {
    const url = typeof attachment?.url === "string" ? attachment.url : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const type = String(attachment?.content_type ?? "");
    const name = String(attachment?.filename ?? "");
    // Discord leaves content_type out now and then, so the file name is the fallback.
    if (type ? !IMAGE_TYPE.test(type) : !IMAGE_NAME.test(name)) continue;
    urls.push(url);
    if (urls.length >= limit) break;
  }
  return urls;
}

const LEVEL_WORDS = { 0: "everyday", 1: "revealing", 2: "implied nudity", 3: "explicit" };
const WHY = {
  level: "it scored at or above the level limit",
  sex_object: "it shows an adult object",
  art_level: "drawn pictures are held to a stricter limit here",
};

/**
 * Starts the checker, or returns null when it cannot run and has said why. `settings` is
 * config.json's moderation.nsfw block as normalised by src/config.js.
 */
export async function createNsfwWatch({ settings, key, log, warn }) {
  if (!settings?.enabled) return null;
  if (!key) {
    warn(
      `[nsfw] image checks are off: no SFW API key. Put one in ${KEY_FILE} (or set ${ENV_KEY}); ` +
        "keys are free at https://sfwapi.dev/console",
    );
    return null;
  }

  let sdk;
  try {
    sdk = await import("@sfwapi/sdk");
  } catch (error) {
    warn(
      `[nsfw] image checks are off: @sfwapi/sdk is not installed (${error.message}). ` +
        'Run "npm install" in the bot folder, then restart.',
    );
    return null;
  }
  const SfwApi = sdk.SfwApi ?? sdk.default;
  if (typeof SfwApi !== "function") {
    warn("[nsfw] image checks are off: @sfwapi/sdk did not export a client.");
    return null;
  }

  const api = new SfwApi({ apiKey: key, maxRetries: 1 });
  const policy = {
    block_level: settings.blockLevel,
    block_sex_objects: settings.blockObjects,
    art: settings.art,
  };

  // Credits are counted per image, and 500 a month come free, so the hour is capped:
  // one member posting walls of pictures must not empty the account in a minute.
  let checked = [];
  let warnedAt = 0;

  /** The first image over the line, as a verdict for the caller, or null. */
  const scan = async (message, now = Date.now()) => {
    const urls = imageUrls(message, settings.maxPerMessage);
    if (!urls.length) return null;
    checked = checked.filter((at) => at >= now - 3600_000);

    for (const url of urls) {
      if (checked.length >= settings.maxPerHour) {
        if (now - warnedAt > 3600_000) {
          warnedAt = now;
          warn(
            `[nsfw] ${settings.maxPerHour} images checked in the last hour; skipping more for now ` +
              "(raise moderation.nsfw.maxPerHour, or the free credits run out)",
          );
        }
        return null;
      }
      checked.push(now);

      let result;
      try {
        result = await api.analyzeUrl(url, { policy, signal: AbortSignal.timeout(25000) });
      } catch (error) {
        // A wrong key, an outage or an image that is already gone must remove nothing.
        warn(`[nsfw] could not check an image: ${error.message}`);
        return null;
      }

      const level = Number(result?.nudity?.level ?? 0);
      const blocked = result?.policy ? result.policy.blocked === true : level >= settings.blockLevel;
      if (!blocked) continue;

      const why = WHY[result?.policy?.reason] ? `; ${WHY[result.policy.reason]}` : "";
      const balance = Number(result?.usage?.balance);
      return {
        rule: "nsfw image",
        reason:
          `image scored level ${level} (${LEVEL_WORDS[level] ?? "unknown"})${why}` +
          (Number.isFinite(balance) ? `; ${balance} API credits left` : ""),
      };
    }
    return null;
  };

  log(
    `nsfw image checks on (blocks level ${settings.blockLevel}+, ` +
      `${settings.maxPerMessage} image(s) per message, ${settings.maxPerHour} per hour)`,
  );
  return { scan, policy };
}
