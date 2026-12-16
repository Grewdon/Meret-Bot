import { createHash } from "node:crypto";
import { parseXml, child, children, textOf } from "./xml.js";
import { USER_AGENT, plainText, sleep, toIsoDate, truncate } from "./util.js";

const ACCEPT_FEED =
  "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5";
const ACCEPT_HTML = "text/html, application/xhtml+xml";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
// Waits between attempts: three requests over about six seconds ride out a short
// burst of 404/429/5xx from a feed server that is flaky, not down.
const RETRY_DELAYS = [1500, 4000];

function userAgentFor(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    // YouTube's feed server often answers server requests with a random 503; a
    // browser user-agent gets a 200 more reliably.
    if (host === "youtube.com" || host.endsWith(".youtube.com")) return BROWSER_USER_AGENT;
  } catch {
    // Not a URL we can parse: use the bot user-agent.
  }
  return USER_AGENT;
}

export async function fetchText(url, accept = ACCEPT_FEED) {
  const headers = {
    "user-agent": userAgentFor(url),
    accept,
    "accept-language": "en-US,en;q=0.8",
  };

  // Public feed bridges and YouTube occasionally answer a transient 404/429/503;
  // retrying a few times rides those out without hammering a service that is really down.
  const attempts = RETRY_DELAYS.length + 1;
  let lastError = `could not fetch ${url}`;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      if (response.ok) return await response.text();

      lastError = `HTTP ${response.status} ${response.statusText} from ${url}`.trim();
      if (attempt === attempts || response.status === 401 || response.status === 403) break;
    } catch (error) {
      lastError = `${error.message} (${url})`;
      if (attempt === attempts) break;
    }
    await sleep(RETRY_DELAYS[attempt - 1]);
  }
  throw new Error(lastError);
}

function hashId(value) {
  return createHash("sha1").update(String(value)).digest("hex").slice(0, 16);
}

function feedRoot(document) {
  return document.children.find((node) => ["rss", "feed", "rdf"].includes(node.name)) ?? null;
}

function pickImage(node) {
  for (const candidate of [...children(node, "thumbnail"), ...children(node, "content")]) {
    const url = candidate.attrs.url;
    if (!url) continue;
    const medium = (candidate.attrs.medium ?? "").toLowerCase();
    const type = (candidate.attrs.type ?? "").toLowerCase();
    if (candidate.name === "thumbnail" || medium === "image" || type.startsWith("image/")) return url;
  }
  const enclosure = child(node, "enclosure");
  if (enclosure?.attrs.url && (enclosure.attrs.type ?? "").toLowerCase().startsWith("image/")) {
    return enclosure.attrs.url;
  }
  const group = child(node, "group");
  return group ? pickImage(group) : null;
}

function firstImageFromHtml(value) {
  const match = String(value ?? "").match(/<img[^>]+src=["']([^"']+)["']/i);
  return match ? match[1] : null;
}

function makeItem({ id, title, url, summary, publishedAt, imageUrl }, feedUrl) {
  const summaryText = plainText(summary);
  // Bluesky and some microblog feeds ship no title, so fall back to the post text.
  const cleanTitle = plainText(title) || truncate(summaryText, 90) || "Untitled";
  const cleanUrl = /^https?:\/\//i.test(url ?? "") ? url : feedUrl;
  const key = id || cleanUrl || hashId(`${cleanTitle}|${publishedAt ?? ""}`);
  return {
    id: key,
    title: truncate(cleanTitle, 250),
    url: cleanUrl,
    summary: truncate(summaryText, 500),
    publishedAt: publishedAt ?? null,
    imageUrl: imageUrl ?? firstImageFromHtml(summary) ?? null,
  };
}

function parseRss(root, feedUrl) {
  const channel = root.name === "rss" ? child(root, "channel") : root;
  const rawItems = channel ? children(channel, "item") : [];

  return rawItems.map((item) => {
    const link = textOf(child(item, "link"));
    const guid = textOf(child(item, "guid"));
    const summary = textOf(child(item, "description")) || textOf(child(item, "encoded"));
    return makeItem(
      {
        id: guid || link,
        title: textOf(child(item, "title")),
        url: link || (/^https?:\/\//i.test(guid) ? guid : ""),
        summary,
        publishedAt: toIsoDate(textOf(child(item, "pubdate")) || textOf(child(item, "date"))),
        imageUrl: pickImage(item),
      },
      feedUrl,
    );
  });
}

function parseAtom(feed, feedUrl) {
  return children(feed, "entry").map((entry) => {
    const links = children(entry, "link");
    const alternate =
      links.find((link) => (link.attrs.rel ?? "alternate") === "alternate" && link.attrs.href) ??
      links.find((link) => link.attrs.href);
    const videoId = textOf(child(entry, "videoid"));
    const url = alternate?.attrs.href ?? (videoId ? `https://www.youtube.com/watch?v=${videoId}` : "");
    const summary = textOf(child(entry, "summary")) || textOf(child(entry, "content"));
    const thumbnail = pickImage(entry);

    return makeItem(
      {
        id: textOf(child(entry, "id")) || videoId || url,
        title: textOf(child(entry, "title")),
        url,
        summary,
        publishedAt: toIsoDate(textOf(child(entry, "published")) || textOf(child(entry, "updated"))),
        imageUrl: thumbnail ?? (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null),
      },
      feedUrl,
    );
  });
}

export function parseFeed(xml, feedUrl = "") {
  const document = parseXml(xml);
  const root = feedRoot(document);
  if (!root) throw new Error(`Not an RSS or Atom feed${feedUrl ? `: ${feedUrl}` : ""}`);

  const items = root.name === "feed" ? parseAtom(root, feedUrl) : parseRss(root, feedUrl);
  const unique = [];
  const keys = new Set();
  for (const item of items) {
    if (keys.has(item.id)) continue;
    keys.add(item.id);
    unique.push(item);
  }
  return unique.sort((a, b) => {
    if (!a.publishedAt || !b.publishedAt) return 0;
    return a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : 0;
  });
}

export async function fetchFeed(url) {
  return parseFeed(await fetchText(url), url);
}

export function youtubeFeedUrl(channelId) {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
}

/** Turns "@handle", a channel URL or a channel id into the UC… channel id. */
export async function resolveYoutubeChannelId(input) {
  const value = String(input ?? "").trim();
  if (!value) throw new Error("needs a YouTube handle such as @yourchannel");

  const fromUrl = value.match(/channel\/(UC[A-Za-z0-9_-]{22})/);
  if (fromUrl) return fromUrl[1];
  const bare = value.match(/^(UC[A-Za-z0-9_-]{22})$/);
  if (bare) return bare[1];

  const pageUrl = /^https?:\/\//i.test(value)
    ? value
    : `https://www.youtube.com/${value.startsWith("@") ? "" : "@"}${value}`;
  const html = await fetchText(pageUrl, ACCEPT_HTML);

  // The page also embeds other channels (recommended and featured videos), whose
  // "channelId" can appear before this page's own. The canonical link and the
  // externalId belong to the channel being looked up, so read those first.
  for (const pattern of [
    /rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/,
    /"externalId":"(UC[A-Za-z0-9_-]{22})"/,
    /channel\/(UC[A-Za-z0-9_-]{22})/,
  ]) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  throw new Error(
    `could not find a channel id for "${input}". Put the feed URL with an explicit channel_id in "url" instead.`,
  );
}
