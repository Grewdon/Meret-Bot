#!/usr/bin/env node
/**
 * Restarts the Sillydev server and says whether Meret came back up.
 *
 * A push reaches the host on its own, and the only proof that the new code runs is the
 * log. Reading it by hand takes minutes and is easy to skip, so this does the whole loop:
 * restart, wait, read the tail, and fail loudly on the errors that stop a start.
 *
 *   SILLYDEV_KEY=<panel key> node scripts/deploy-check.js
 *   node scripts/deploy-check.js --key-file ../.sillydev-key
 *
 * The key is a panel secret: it is never printed and never belongs in the repository.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://sillydev.co.uk/panel/api/client";
const SERVER = (process.env.SILLYDEV_SERVER ?? "5229bfb1").trim();

const WAIT_MS = 180_000;
const POLL_MS = 10_000;
/** The line the gateway prints once the socket is up and the presence is set. */
const READY = "connected as Meret";
/** Start-up failures that mean the new code cannot run at all. */
const FATAL = [/MODULE_NOT_FOUND/, /Cannot find module/, /Error \[/, /SyntaxError/];

function say(text) {
  console.log(`[deploy] ${text}`);
}

function keyFrom(argv) {
  const fromEnv = (process.env.SILLYDEV_KEY ?? "").trim();
  if (fromEnv) return fromEnv;
  const at = argv.indexOf("--key-file");
  const file = at >= 0 ? argv[at + 1] : path.resolve(ROOT, "..", ".sillydev-key");
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

const key = keyFrom(process.argv.slice(2));

async function panel(pathname, init = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": "meret-deploy-check",
    },
    signal: AbortSignal.timeout(20000),
  });
  return { ok: response.ok, status: response.status, text: await response.text().catch(() => "") };
}

/** The log as plain lines, whichever shape the panel answers with. */
function linesOf(text) {
  try {
    const parsed = JSON.parse(text);
    const lines = parsed?.attributes?.lines ?? parsed?.lines ?? [];
    if (Array.isArray(lines)) return lines.map((line) => strip(String(line)));
    if (typeof lines === "string") return lines.split(/\r?\n/).map(strip);
    return [];
  } catch {
    return text.split(/\r?\n/).map(strip);
  }
}

/** The panel sends colour codes and carriage returns; neither helps a person read a log. */
function strip(line) {
  return line.replace(/\r/g, "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
}

function tail(lines, count = 20) {
  return lines.filter(Boolean).slice(-count).join("\n");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!key) {
    say("no panel key: set SILLYDEV_KEY or pass --key-file <path>");
    return 1;
  }

  const restart = await panel(`/servers/${SERVER}/power`, {
    method: "POST",
    body: JSON.stringify({ signal: "restart" }),
  });
  if (!restart.ok) {
    say(`the panel refused the restart (HTTP ${restart.status})`);
    return 1;
  }
  say("restart accepted; waiting for the gateway");

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const logs = await panel(`/servers/${SERVER}/logs?size=200`);
    if (!logs.ok) {
      say(`could not read the log (HTTP ${logs.status})`);
      continue;
    }
    const lines = linesOf(logs.text);
    const fatal = lines.find((line) => FATAL.some((pattern) => pattern.test(line)));
    if (fatal) {
      say("Meret did not start:");
      console.log(tail(lines));
      return 1;
    }
    if (lines.some((line) => line.includes(READY))) {
      const nsfw = lines.filter((line) => line.includes("nsfw image checks")).pop();
      const commands = lines.filter((line) => line.includes("/meret registered")).pop();
      if (nsfw) say(nsfw);
      if (commands) say(commands);
      say(lines.filter((line) => line.includes(READY)).pop());
      say("deploy ok");
      return 0;
    }
  }

  say(`no "${READY}" in the log after ${Math.round(WAIT_MS / 60000)} minutes:`);
  const logs = await panel(`/servers/${SERVER}/logs?size=200`);
  if (logs.ok) console.log(tail(linesOf(logs.text)));
  return 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[deploy] ${error.message}`);
    process.exitCode = 1;
  });
