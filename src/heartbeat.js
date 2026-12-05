/**
 * Keeps one message up to date as proof the process is alive.
 *
 * A bot on a phone is one Doze, one dead charger or one failed deploy away from silence,
 * and silence looks exactly like "nobody posted anything". The heartbeat posts a small
 * embed and then edits that same message, so the channel keeps its history instead of
 * filling with a new line every few hours.
 */
export function createHeartbeat({
  token,
  channelId,
  describe,
  userAgent = "meret",
  fetchImpl = fetch,
  log = () => {},
  warn = () => {},
} = {}) {
  let messageId = null;
  let timer = null;

  async function request(pathname, init) {
    const response = await fetchImpl(`https://discord.com/api/v10${pathname}`, {
      ...init,
      headers: {
        authorization: `Bot ${token}`,
        "user-agent": userAgent,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text().catch(() => "");
    return { ok: response.ok, status: response.status, text };
  }

  /** One beat: posts the first time, edits afterwards. Never throws. */
  async function beat() {
    const payload = describe();
    try {
      if (messageId) {
        const edited = await request(`/channels/${channelId}/messages/${messageId}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        if (edited.ok) return { edited: true };
        if (edited.status !== 404) {
          warn(`[heartbeat] could not update the heartbeat (HTTP ${edited.status})`);
          return { edited: false };
        }
        // The message was deleted by hand: fall through and post a fresh one.
        messageId = null;
      }
      const posted = await request(`/channels/${channelId}/messages`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (!posted.ok) {
        warn(`[heartbeat] could not post the heartbeat (HTTP ${posted.status})`);
        return { edited: false };
      }
      try {
        messageId = JSON.parse(posted.text)?.id ?? null;
      } catch {
        messageId = null;
      }
      log(`[heartbeat] posted in #${channelId}`);
      return { posted: true };
    } catch (error) {
      warn(`[heartbeat] ${error.message}`);
      return { error: error.message };
    }
  }

  /** Beats now, then every intervalMs. */
  function start(intervalMs) {
    void beat();
    timer = setInterval(() => void beat(), Math.max(60_000, intervalMs));
    timer.unref?.();
    return timer;
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { beat, start, stop };
}
