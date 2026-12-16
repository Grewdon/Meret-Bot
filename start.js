#!/usr/bin/env node
/**
 * Entry point for a panel host that cannot set your own environment variables: Sillydev's
 * free Node.js egg offers only MAIN_FILE, so DISCORD_TOKEN_FILE cannot be set there and
 * gateway mode would look only at /root/meret-token, which the server cannot read.
 *
 * This points the two file settings at files kept beside the code and then starts gateway
 * mode. Set MAIN_FILE to start.js on such a host; where the environment can be set, start
 * src/gateway.js directly and this file is not used.
 *
 * The import is dynamic on purpose: a static import would run the gateway before the
 * lines above it, and it reads these settings as soon as it loads.
 */
import { fileURLToPath } from "node:url";

process.env.DISCORD_TOKEN_FILE ||= fileURLToPath(new URL("./meret-token", import.meta.url));
process.env.TWITCH_CREDENTIALS_FILE ||= fileURLToPath(new URL("./meret-twitch", import.meta.url));
// Keep the live state in its own ignored file. A panel deploy pulls the repository and
// overwrites state.json, which would bring back old seen ids and channel caches.
process.env.STATE ||= fileURLToPath(new URL("./meret-state.json", import.meta.url));

// The presence, because this entry point also stands in for the settings a host like
// Sillydev has no field for. Type 4 is a custom status: it shows the text as written, so
// the server sees exactly "Watching the Troupe" and Discord adds no verb of its own.
// Change these lines, or set the same variables on a host that has room for them.
process.env.PRESENCE_STATUS ||= "dnd";
process.env.PRESENCE_ACTIVITY ||= "Watching the Troupe";
process.env.PRESENCE_ACTIVITY_TYPE ||= "4";

await import("./src/gateway.js");
