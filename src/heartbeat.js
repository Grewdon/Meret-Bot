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

  /**
   * The message a previous run left behind, found by its footer. Without this every
   * restart would post another "alive" line and the oldest would sit there looking dead.
   */
  async function adopt() {
    try {
      const listed = await request(`/channels/${channelId}/messages?limit=20`, { method: "GET" });
      if (!listed.ok) return null;
      const messages = JSON.parse(listed.text);
      const mine = (Array.isArray(messages) ? messages : []).find(
        (message) =>
          message?.author?.bot &&
          String(message?.embeds?.[0]?.footer?.text ?? "").startsWith("posted once"),
      );
      return mine?.id ?? null;
    } catch {
      return null;
    }
  }

  /** One beat: posts the first time, edits afterwards. Never throws. */
  async function beat() {
    const payload = describe();
    try {
      if (!messageId) messageId = await adopt();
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

  /**
   * Beats every intervalMs, after a short first delay: beating at startup would report
   * "connecting" and then not correct itself for another whole interval.
   */
  function start(intervalMs, { firstDelayMs = 30_000 } = {}) {
    timer = setInterval(() => void beat(), Math.max(60_000, intervalMs));
    timer.unref?.();
    const first = setTimeout(() => void beat(), Math.max(0, firstDelayMs));
    first.unref?.();
    return timer;
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { beat, start, stop };
}
