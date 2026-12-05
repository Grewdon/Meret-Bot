/**
 * Decides who counts as staff, so live moderation leaves the people running the
 * server alone.
 *
 * The rule is the server's own, not a list kept in config.json: a role carrying
 * Administrator or Manage Guild, or being the guild's owner. Those permissions live in
 * Discord, so the role list is read with the bot token, cached, and re-read now and
 * then because roles and their permissions change. Nothing here deletes anything:
 * moderation.js asks `skips(message)` and stays free of Discord calls.
 */

const API = "https://discord.com/api/v10";

/** Administrator (1 << 3) and Manage Guild (1 << 5). */
export const STAFF_PERMISSIONS = (1n << 3n) | (1n << 5n);

/** Re-read the role list this often; roles change rarely, so this is rare on purpose. */
export const STAFF_REFRESH_MS = 10 * 60 * 1000;

function carriesStaffPermission(permissions) {
  try {
    return (BigInt(permissions ?? "0") & STAFF_PERMISSIONS) !== 0n;
  } catch {
    return false;
  }
}

/**
 * A cache of "which role ids in this guild mean staff".
 *
 * While a guild's role list is not known — the first message in a new guild, or a read
 * that failed and never succeeded — `skips()` says yes, so nothing is deleted on a
 * guess: the cost of waiting a moment is one message left up, the cost of guessing
 * wrong is punishing an admin.
 */
export function createStaffWatch({
  token,
  fetchImpl = fetch,
  userAgent = "meret",
  log = () => {},
  warn = () => {},
  now = Date.now,
} = {}) {
  const guilds = new Map(); // id -> { roles: Set<string>, ownerId, at, state }
  const pending = new Map();

  async function readGuild(guildId) {
    const headers = { authorization: `Bot ${token}`, "user-agent": userAgent };
    const [guildResponse, rolesResponse] = await Promise.all([
      fetchImpl(`${API}/guilds/${guildId}`, { headers, signal: AbortSignal.timeout(15000) }),
      fetchImpl(`${API}/guilds/${guildId}/roles`, { headers, signal: AbortSignal.timeout(15000) }),
    ]);
    if (!guildResponse.ok || !rolesResponse.ok) {
      throw new Error(`HTTP ${guildResponse.status} for the guild, ${rolesResponse.status} for its roles`);
    }
    const [guild, roles] = await Promise.all([guildResponse.json(), rolesResponse.json()]);
    const staffRoles = new Set(
      (Array.isArray(roles) ? roles : [])
        .filter((role) => carriesStaffPermission(role?.permissions))
        .map((role) => role.id),
    );
    return { roles: staffRoles, ownerId: guild?.owner_id ?? null, at: now(), state: "loaded" };
  }

  /** Reads one guild's role list, one request at a time per guild. Never rejects. */
  function refresh(guildId) {
    const inFlight = pending.get(guildId);
    if (inFlight) return inFlight;
    const run = (async () => {
      try {
        const fresh = await readGuild(guildId);
        const previous = guilds.get(guildId);
        guilds.set(guildId, fresh);
        if (!previous || previous.state !== "loaded") {
          log(
            `staff in guild ${guildId}: ${fresh.roles.size} role(s) with Administrator or Manage Guild` +
              (fresh.ownerId ? "; the owner is exempt too" : ""),
          );
        }
        return fresh;
      } catch (error) {
        const previous = guilds.get(guildId);
        if (previous?.state === "loaded") {
          // Stale beats unknown, and the next refresh tries again.
          warn(`[mod] could not re-read the staff roles in guild ${guildId} (${error.message}); keeping the last list`);
          return previous;
        }
        guilds.set(guildId, { roles: new Set(), ownerId: null, at: now(), state: "failed" });
        warn(
          `[mod] could not read the staff roles in guild ${guildId} (${error.message}); ` +
            "not moderating there until it works, so no admin is punished by mistake",
        );
        return null;
      } finally {
        pending.delete(guildId);
      }
    })();
    pending.set(guildId, run);
    return run;
  }

  /** True when this message must be left alone because of who sent it. */
  function skips(message) {
    const guildId = message?.guild_id;
    // Direct messages have no member roles to check.
    if (!guildId) return false;
    const cached = guilds.get(guildId);
    if (!cached) {
      void refresh(guildId);
      return true; // not known yet: leave this one alone rather than guess
    }
    if (cached.state === "failed") return true;
    if (cached.ownerId && message?.author?.id === cached.ownerId) return true;
    const roles = Array.isArray(message?.member?.roles) ? message.member.roles : [];
    return roles.some((roleId) => cached.roles.has(roleId));
  }

  /** Re-reads every guild seen so far; the gateway calls this on a timer. */
  async function refreshAll() {
    const ids = [...guilds.keys()];
    await Promise.all(ids.map((guildId) => refresh(guildId)));
    return ids.length;
  }

  /** What is currently cached for one guild, for logs and tests. */
  function stateOf(guildId) {
    return guilds.get(guildId) ?? null;
  }

  /** One line per guild, for /health and /meret status. */
  function snapshot() {
    return [...guilds.entries()].map(([guildId, entry]) => ({
      guild: guildId,
      roles: entry.roles.size,
      owner: entry.ownerId,
      state: entry.state,
      ageSeconds: Math.round((now() - entry.at) / 1000),
    }));
  }

  return { refresh, refreshAll, skips, stateOf, snapshot };
}
