/**
 * One X or Instagram link, read so Meret can announce it by hand.
 *
 * No key and no account are needed:
 *   - X is read through FxTwitter's public post API. It answers for one post at a time,
 *     which is all this needs. The bot's feed still cannot use it: the profile feed is
 *     gone, and a list is what a feed needs.
 *   - Instagram's public page is read for its open graph tags, the same tags a link
 *     preview uses. The page has no tags without a crawler user agent, so one is sent.
 *
 * A preview is `{ platform, id, url, author, title, description, imageUrl, publishedAt }`.
 */

import { truncate } from "./util.js";

const X_LINK =
  /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com\/([A-Za-z0-9_]{1,30})\/status(?:es)?\/(\d{1,25})/i;
const IG_LINK =
  /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:[A-Za-z0-9_.]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,20})/i;

/** Instagram only writes its open graph tags for a crawler, not for a plain browser page. */
const CRAWLER_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";
const TIMEOUT_MS = 20_000;

const NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};

function decodeEntities(text) {
  return String(text ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    })
    .replace(/&([a-z]+);/gi, (match, name) => NAMED[name.toLowerCase()] ?? match);
}

/** One `<meta>` value by its property (or name), decoded; "" when the page has none. */
function metaContent(html, property) {
  for (const tag of String(html ?? "").match(/<meta\b[^>]*>/gi) ?? []) {
    const key = tag.match(/\b(?:property|name)=["']([^"']+)["']/i)?.[1];
    if (!key || key.toLowerCase() !== property.toLowerCase()) continue;
    const content = tag.match(/\bcontent=["']([\s\S]*?)["']/i)?.[1];
    if (content !== undefined) return decodeEntities(content);
  }
  return "";
}

/** The first line with something on it, as a title. */
function firstLine(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

/**
 * What is left of a post after its first line, which the title already shows. The title
 * carries the opening, so the description must not repeat it.
 */
function restAfter(head, text) {
  const whole = String(text ?? "");
  return whole.slice(head.length).trim();
}

/**
 * Reads a pasted link. Throws a message fit for a person when it is not one post on a
 * platform this command knows.
 */
export function parseLink(input) {
  const text = String(input ?? "").trim();
  if (!text) throw new Error("Paste the link to the post first.");

  const x = text.match(X_LINK);
  if (x) {
    return {
      platform: "x",
      id: x[2],
      user: x[1],
      url: `https://x.com/${x[1]}/status/${x[2]}`,
    };
  }

  const ig = text.match(IG_LINK);
  if (ig) {
    return {
      platform: "instagram",
      id: ig[2],
      kind: ig[1].toLowerCase() === "reels" ? "reel" : ig[1].toLowerCase(),
      url: `https://www.instagram.com/p/${ig[2]}/`,
    };
  }

  throw new Error(
    "That is not an X or Instagram post link. Use one post, such as " +
      "https://x.com/you/status/1234567890 or https://www.instagram.com/p/ABC123/.",
  );
}

async function xPreview(link, fetchImpl) {
  const response = await fetchImpl(`https://api.fxtwitter.com/status/${link.id}`, {
    headers: { accept: "application/json", "user-agent": "meret (Discord alerts)" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`X answered HTTP ${response.status} for that post`);
  const body = await response.json().catch(() => null);
  const tweet = body?.tweet;
  if (!tweet) throw new Error("X did not return that post; it may be deleted or private");

  const text = String(tweet.text ?? "").trim();
  const photos = Array.isArray(tweet.media?.photos) ? tweet.media.photos : [];
  const videos = Array.isArray(tweet.media?.videos) ? tweet.media.videos : [];
  const imageUrl = photos[0]?.url ?? videos[0]?.thumbnail_url ?? "";
  const author = tweet.author?.screen_name ? `@${tweet.author.screen_name}` : "";
  const head = firstLine(text);
  const title = head || (imageUrl ? "New post with a picture" : "New post");

  const published = tweet.created_at ? new Date(tweet.created_at) : null;
  return {
    platform: "x",
    id: link.id,
    url: tweet.url || link.url,
    author,
    title: truncate(title, 250),
    description: truncate(restAfter(head, text), 700),
    imageUrl,
    publishedAt: published && Number.isFinite(published.getTime()) ? published.toISOString() : "",
  };
}

async function instagramPreview(link, fetchImpl) {
  const response = await fetchImpl(link.url, {
    headers: { "user-agent": CRAWLER_UA, accept: "text/html" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Instagram answered HTTP ${response.status} for that post`);
  const html = await response.text();
  const ogTitle = metaContent(html, "og:title");
  const ogImage = metaContent(html, "og:image");

  // The title reads `NASA on Instagram: "the caption…"`; keep the parts.
  const named = ogTitle.match(/^(.+?) on Instagram:\s*([\s\S]*)$/i);
  const author = named ? named[1].trim() : "";
  const caption = String(named ? named[2] : ogTitle)
    .replace(/^["“]/, "")
    .replace(/["”]$/, "")
    .replace(/…$/, "")
    .trim();

  if (!caption && !ogImage) {
    throw new Error("Instagram returned no details for that post; it may be private or deleted");
  }

  // The paragraphs under the opening line go in the description, so a caption shows
  // whole without saying its first line twice.
  const head = firstLine(caption);
  return {
    platform: "instagram",
    id: link.id,
    url: link.url,
    author,
    title: truncate(head || "New Instagram post", 250),
    description: truncate(restAfter(head, caption), 700),
    imageUrl: ogImage,
    publishedAt: "",
  };
}

/** The post itself, with no Discord calls in it, so it can be tried on its own. */
export async function fetchPreview(link, { fetchImpl = fetch } = {}) {
  return link.platform === "instagram"
    ? instagramPreview(link, fetchImpl)
    : xPreview(link, fetchImpl);
}

/** The Discord message for one preview, styled like the X or Instagram feed alert. */
export function buildPreviewMessage(preview, { brand = "" } = {}) {
  const style =
    preview.platform === "instagram"
      ? { emoji: "📸", name: "Instagram", label: "New Instagram post", color: 0xe1306c }
      : { emoji: "📣", name: "X", label: "New X post", color: 0x1d9bf0 };

  return {
    embeds: [
      {
        author: { name: truncate(`${style.emoji} ${style.name}`, 256) },
        title: truncate(preview.title || "New post", 256),
        url: preview.url || undefined,
        description: preview.description ? truncate(preview.description, 700) : undefined,
        color: style.color,
        image: preview.imageUrl ? { url: preview.imageUrl } : undefined,
        timestamp: preview.publishedAt || undefined,
        footer: { text: truncate([style.label, preview.author, brand].filter(Boolean).join(" • "), 2048) },
      },
    ],
    allowed_mentions: { parse: [] },
  };
}
