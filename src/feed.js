import { createHash } from "node:crypto";
import { parseXml, child, children, textOf } from "./xml.js";
import { USER_AGENT, plainText, toIsoDate, truncate } from "./util.js";

const ACCEPT_FEED =
  "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5";
const ACCEPT_HTML = "text/html, application/xhtml+xml";

export async function fetchText(url, accept = ACCEPT_FEED) {
  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      accept,
      "accept-language": "en-US,en;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} from ${url}`.trim());
  }
  return await response.text();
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
  const cleanTitle = plainText(title) || "Untitled";
  const cleanUrl = /^https?:\/\//i.test(url ?? "") ? url : feedUrl;
  const key = id || cleanUrl || hashId(`${cleanTitle}|${publishedAt ?? ""}`);
  return {
    id: key,
    title: truncate(cleanTitle, 250),
    url: cleanUrl,
    summary: truncate(plainText(summary), 500),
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

  for (const pattern of [
    /"channelId":"(UC[A-Za-z0-9_-]{22})"/,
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
