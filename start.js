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

// "Do not disturb": the reason this entry point also sets a default presence. Change it
// here, or set PRESENCE_STATUS in the environment on a host that has room for it.
process.env.PRESENCE_STATUS ||= "dnd";

await import("./src/gateway.js");
