/**
 * Renders the server's rules message from config.json, so the text people read and the
 * limits Meret actually enforces cannot drift apart.
 *
 * A rule's "notes" name the Meret lines to add underneath it. Each line is built from the
 * live moderation object, not from a sentence typed once and forgotten: change a limit
 * with /meret threshold and /meret rules posts the new number.
 */
import { humanDuration, truncate } from "./util.js";

function blocklistNote(moderation) {
  const words = Array.isArray(moderation?.blockedWords) ? moderation.blockedWords : [];
  const howMany = words.length
    ? `${words.length} word${words.length === 1 ? "" : "s"} so far`
    : "the list is empty at the moment";
  return `**Meret:** removes messages that contain words on the blocklist (${howMany}).`;
}

function automodNote(moderation) {
  if (!moderation) return null;
  const parts = [
    `**Meret:** removes a message when it is ${moderation.spam.repeatCount} repeats of the same text in ` +
      `${moderation.spam.windowSeconds} seconds, more than ${moderation.maxEmoji} emoji, ` +
      `more than ${moderation.maxMentions} mentions, or ALL CAPS ` +
      `(${moderation.maxCapsLength}+ letters at ${moderation.maxCapsPercent}% capitals).`,
    "It also removes Discord invite links.",
  ];
  const minAccountDays = Number(moderation.minAccountDays ?? 0);
  if (minAccountDays > 0) {
    parts.push(
      `Messages from accounts younger than ${minAccountDays} day${minAccountDays === 1 ? "" : "s"} are removed too, ` +
        "unless the member already holds a role.",
    );
  }
  if (moderation.escalation?.enabled && moderation.escalation.steps.length) {
    const ladder = moderation.escalation.steps.map((minutes) => humanDuration(minutes)).join(", then ");
    parts.push(
      `The member gets a timeout of ${ladder}; the timer resets after ` +
        `${humanDuration(moderation.escalation.resetHours * 60)}.`,
    );
  }
  parts.push("Administrators, Manage Server holders, the owner and exempt roles are skipped.");
  return parts.join(" ");
}

function raidNote(moderation) {
  const raid = moderation?.raid;
  if (raid?.enabled) {
    return (
      `**Meret:** watches joins and reports a raid when ${raid.members} members who joined recently post ` +
      `within ${raid.windowSeconds} seconds. The report is for a human; it deletes nothing.`
    );
  }
  return "**Meret:** can watch joins and report a raid; that watch is off at the moment.";
}

function inviteNote() {
  return "**Meret:** removes Discord invite links.";
}

const LEVEL_NAMES = { 1: "revealing", 2: "implied nudity", 3: "explicit nudity" };

function nsfwNote(moderation) {
  const nsfw = moderation?.nsfw;
  if (!nsfw?.enabled) return null;
  return (
    `**Meret:** checks the images in a message and removes the message when an image reaches ` +
    `level ${nsfw.blockLevel} (${LEVEL_NAMES[nsfw.blockLevel] ?? "explicit"}) or worse.`
  );
}

const NOTES = {
  blocklist: blocklistNote,
  automod: automodNote,
  raid: raidNote,
  invites: inviteNote,
  nsfw: nsfwNote,
};

/** The line for one note name; an unknown name is config.js's job to refuse. */
function noteFor(note, moderation) {
  return NOTES[note]?.(moderation) ?? null;
}

/**
 * The rules embed: `rules` is config.json's rules block, `moderation` the live settings.
 * Field values are cut to fit Discord's 1024-character limit.
 */
export function renderRules(rules, moderation = null) {
  const fields = (rules?.list ?? []).map((rule, index) => {
    const parts = [rule.text];
    for (const note of rule.notes ?? []) {
      const line = noteFor(note, moderation);
      if (line) parts.push(line);
    }
    return {
      name: `${index + 1}) ${rule.name}`,
      value: truncate(parts.join("\n\n"), 1000),
      inline: false,
    };
  });
  return {
    title: rules?.title ?? "Rules",
    color: Number.isInteger(rules?.color) ? rules.color : 0x5865f2,
    fields,
  };
}
