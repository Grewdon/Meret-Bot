import { decodeEntities } from "./xml.js";

export const USER_AGENT =
  "social-alerts-bot/1.0 (+https://github.com; feed poller for Discord alerts)";

export function truncate(value, max) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function log(message) {
  console.log(message);
}

export function warn(message) {
  const prefix = process.env.GITHUB_ACTIONS ? "::warning::" : "warning: ";
  console.log(`${prefix}${message}`);
}

/**
 * Minutes in words, so a 1440-minute step reads "1 day" in a DM instead of "1440 minute(s)".
 *   5 -> "5 minutes", 90 -> "1 hour 30 minutes", 1440 -> "1 day"
 */
export function humanDuration(minutes) {
  const total = Math.max(1, Math.round(Number(minutes) || 1));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  const parts = [];
  if (days) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (mins) parts.push(`${mins} minute${mins === 1 ? "" : "s"}`);
  return parts.join(" ") || "1 minute";
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toIsoDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Strips HTML from feed descriptions and collapses whitespace. */
export function plainText(value) {
  const stripped = String(value ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/p>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}
