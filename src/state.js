import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { warn } from "./util.js";

const SEEN_LIMIT = 200;

export function emptyState() {
  return { version: 1, sources: {}, channels: {}, archipelago: { rooms: {} } };
}

export async function loadState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return {
      version: 1,
      sources: parsed?.sources && typeof parsed.sources === "object" ? parsed.sources : {},
      channels: parsed?.channels && typeof parsed.channels === "object" ? parsed.channels : {},
      archipelago: {
        rooms:
          parsed?.archipelago?.rooms && typeof parsed.archipelago.rooms === "object"
            ? parsed.archipelago.rooms
            : {},
      },
    };
  } catch (error) {
    if (error.code !== "ENOENT") {
      warn(`could not read ${file} (${error.message}); starting from empty state`);
    }
    return emptyState();
  }
}

/** Keeps the most recent ids, newest first, without duplicates. */
export function mergeSeen(fetchedIds, previous = []) {
  const merged = [];
  const seen = new Set();
  for (const id of [...fetchedIds, ...previous]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
    if (merged.length >= SEEN_LIMIT) break;
  }
  return merged;
}

export async function saveState(file, state) {
  // A state path on a fresh host (or volume) can name a directory that does not exist
  // yet. Failing here would happen after posting, so the next run would announce the
  // same items again; create the directory instead.
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}
