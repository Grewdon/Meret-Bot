/**
 * Archipelago mode as a supervised companion.
 *
 * Meret keeps doing the social alerts; when ARCHIPELAGO_MODE=1 this module runs
 * ArchipelagoSphereTracker's `--ArchipelagoMode` child process next to her, with the
 * same Discord token, so the server sees one bot. The child gets restarted with
 * backoff if it exits, its output is prefixed with `[ast]`, and `/health` reports it.
 *
 * The binary is not bundled: `bun run ast:setup` downloads it into `.ast/`.
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log, warn } from "./util.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIR = path.join(ROOT, ".ast");
export const BINARY = "ArchipelagoSphereTracker";

const health = {
  enabled: false,
  state: "off",
  dir: null,
  pid: null,
  restarts: 0,
  lastError: null,
  startedAt: null,
};

let child = null;
let stopping = false;
let restartTimer = null;
let backoff = 2000;

function flag(name) {
  return ["1", "true", "yes", "on"].includes(String(process.env[name] ?? "").trim().toLowerCase());
}

export function astEnabled() {
  return flag("ARCHIPELAGO_MODE");
}

export function astDir() {
  return path.resolve(process.env.AST_DIR?.trim() || DEFAULT_DIR);
}

/** The status block `/health` exposes. */
export function astStatus() {
  return {
    ...health,
    uptimeSeconds: health.startedAt ? Math.round((Date.now() - health.startedAt) / 1000) : 0,
  };
}

function forward(stream, write) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trimEnd();
      buffer = buffer.slice(index + 1);
      if (line) write(`[ast] ${line}`);
      index = buffer.indexOf("\n");
    }
    // A child that never emits a newline should not grow this buffer forever.
    if (buffer.length > 8000) {
      write(`[ast] ${buffer}`);
      buffer = "";
    }
  });
}

/**
 * Keeps `.ast/.env` usable: creates it if it is missing, otherwise only refreshes
 * DISCORD_TOKEN so a rotated token takes effect without wiping other settings.
 */
async function ensureEnv(dir, token) {
  const file = path.join(dir, ".env");
  const portal = flag("AST_WEB_PORTAL");
  const desired = [
    `DISCORD_TOKEN=${token}`,
    `LANGUAGE=${(process.env.AST_LANGUAGE ?? "en").trim()}`,
    `ENABLE_WEB_PORTAL=${portal ? "true" : "false"}`,
  ];
  if (portal) desired.push(`WEB_PORT=${(process.env.AST_WEB_PORT ?? "5199").trim()}`);

  let existing = null;
  try {
    existing = await readFile(file, "utf8");
  } catch {
    existing = null;
  }

  if (existing === null) {
    await writeFile(file, `${desired.join("\n")}\n`, "utf8");
    return;
  }

  const lines = existing.split(/\r?\n/);
  const seen = new Set();
  const updated = lines.map((line) => {
    const match = line.match(/^([A-Z0-9_]+)=/);
    if (!match) return line;
    seen.add(match[1]);
    const replacement = desired.find((entry) => entry.startsWith(`${match[1]}=`));
    return replacement ?? line;
  });
  for (const entry of desired) {
    const key = entry.slice(0, entry.indexOf("="));
    if (!seen.has(key)) updated.push(entry);
  }
  await writeFile(file, `${updated.join("\n").replace(/\n+$/, "")}\n`, "utf8");
}

function spawnOnce(dir) {
  child = spawn(path.join(dir, BINARY), ["--ArchipelagoMode"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  health.state = "running";
  health.pid = child.pid ?? null;
  health.startedAt = Date.now();
  if (!health.pid) {
    health.lastError = "the process could not be started";
    return;
  }
  if (health.restarts === 0) log(`[ast] Archipelago mode started (pid ${health.pid})`);

  forward(child.stdout, log);
  forward(child.stderr, warn);

  child.on("error", (error) => {
    health.lastError = error.message;
  });

  child.on("exit", (code, signal) => {
    const lived = health.startedAt ? Date.now() - health.startedAt : 0;
    child = null;
    health.pid = null;
    health.startedAt = null;

    if (stopping) {
      health.state = "stopped";
      return;
    }

    health.restarts += 1;
    health.state = "restarting";
    health.lastError = `exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
    // A long healthy run resets the backoff, so a later crash retries quickly.
    if (lived > 60000) backoff = 2000;
    const delay = backoff;
    backoff = Math.min(backoff * 2, 60000);
    warn(`[ast] ${health.lastError}; restarting in ${Math.round(delay / 1000)}s`);
    restartTimer = setTimeout(() => {
      if (!stopping) spawnOnce(dir);
    }, delay);
  });
}

export async function startAst() {
  health.enabled = astEnabled();
  if (!health.enabled) {
    health.state = "off";
    return astStatus();
  }

  stopping = false;
  const dir = astDir();
  health.dir = dir;
  health.state = "starting";

  try {
    await access(path.join(dir, BINARY));
  } catch {
    health.state = "missing";
    health.lastError = `no ${BINARY} in ${dir}; run "bun run ast:setup" (or set AST_DIR)`;
    warn(`[ast] ${health.lastError}`);
    return astStatus();
  }

  const token = (process.env.AST_DISCORD_TOKEN ?? process.env.DISCORD_BOT_TOKEN ?? "").trim();
  if (!token) {
    health.state = "error";
    health.lastError =
      "Archipelago mode needs DISCORD_BOT_TOKEN (or AST_DISCORD_TOKEN for a second bot identity)";
    warn(`[ast] ${health.lastError}`);
    return astStatus();
  }

  try {
    await mkdir(dir, { recursive: true });
    await ensureEnv(dir, token);
  } catch (error) {
    health.state = "error";
    health.lastError = `could not prepare ${dir}: ${error.message}`;
    warn(`[ast] ${health.lastError}`);
    return astStatus();
  }

  spawnOnce(dir);
  return astStatus();
}

export async function stopAst() {
  stopping = true;
  clearTimeout(restartTimer);
  restartTimer = null;
  if (!child) {
    health.state = health.enabled ? "stopped" : "off";
    return;
  }

  const running = child;
  running.kill("SIGTERM");
  await new Promise((resolve) => {
    const force = setTimeout(() => {
      try {
        running.kill("SIGKILL");
      } catch {
        // already gone
      }
      resolve();
    }, 8000);
    running.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
  });
  health.state = "stopped";
  health.pid = null;
}
