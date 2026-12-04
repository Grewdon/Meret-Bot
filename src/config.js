import { readFile } from "node:fs/promises";

export const KINDS = ["youtube", "twitch", "social", "rss"];

export async function loadConfig(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`Cannot read ${file}. Create it first (see README.md for an example).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }

  const sources = Array.isArray(parsed?.sources) ? parsed.sources : [];
  if (!sources.length) throw new Error(`${file} needs a non-empty "sources" array.`);

  const usedIds = new Set();
  const normalized = sources.map((source, index) => {
    const where = `sources[${index}]`;
    if (!source || typeof source !== "object") throw new Error(`${where} must be an object.`);

    const id = String(source.id ?? "").trim();
    if (!id) throw new Error(`${where} needs an "id", a short unique name such as "youtube".`);
    if (usedIds.has(id)) throw new Error(`${where} reuses the id "${id}".`);
    usedIds.add(id);

    const kind = String(source.kind ?? "rss").trim().toLowerCase();
    if (!KINDS.includes(kind)) {
      throw new Error(`${where}.kind must be one of: ${KINDS.join(", ")}.`);
    }

    const handle = String(source.handle ?? source.login ?? "").trim().replace(/^@/, "");
    if (kind === "twitch" && !handle) {
      throw new Error(`${where} needs "handle": your Twitch login name.`);
    }
    if (kind === "youtube" && !handle && !source.url) {
      throw new Error(`${where} needs "handle" (e.g. "@yourchannel") or a feed "url".`);
    }
    if ((kind === "social" || kind === "rss") && !source.url) {
      throw new Error(`${where} needs "url": the RSS/Atom feed address.`);
    }

    const maxPerRun = Number.isInteger(source.maxPerRun) && source.maxPerRun > 0
      ? Math.min(source.maxPerRun, 10)
      : undefined;

    const channel = String(source.channel ?? "").trim();
    if (channel && !/^\d{5,25}$/.test(channel)) {
      throw new Error(
        `${where}.channel must be the numeric channel id (Discord → right-click the channel → Copy Channel ID).`,
      );
    }

    const rawMentions = Array.isArray(source.mention) ? source.mention : [source.mention ?? ""];
    const mentions = rawMentions.map((value) => String(value ?? "").trim()).filter(Boolean);
    for (const mention of mentions) {
      if (mention === "@everyone" || mention === "@here") continue;
      if (!/^<@&\d{5,25}>$/.test(mention) && !/^<@!?\d{5,25}>$/.test(mention)) {
        throw new Error(
          `${where}.mention must be "@everyone", "@here", "<@&ROLE_ID>" or "<@USER_ID>"; an array is allowed for several pings.`,
        );
      }
    }

    const maxAgeDays = Number.isInteger(source.maxAgeDays) && source.maxAgeDays > 0
      ? Math.min(source.maxAgeDays, 365)
      : undefined;

    return {
      id,
      kind,
      name: String(source.name ?? id).trim() || id,
      handle,
      url: source.url ? String(source.url).trim() : "",
      mentions,
      channel,
      color: Number.isInteger(source.color) ? source.color : undefined,
      maxPerRun,
      maxAgeDays,
      announceOnFirstRun: source.announceOnFirstRun === true,
    };
  });

  return {
    brand: String(parsed.brand ?? "").trim(),
    maxPerRun: Number.isInteger(parsed.maxPerRun) && parsed.maxPerRun > 0
      ? Math.min(parsed.maxPerRun, 10)
      : 5,
    maxAgeDays: Number.isInteger(parsed.maxAgeDays) && parsed.maxAgeDays > 0
      ? Math.min(parsed.maxAgeDays, 365)
      : 0,
    sources: normalized,
  };
}
