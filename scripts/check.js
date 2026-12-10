#!/usr/bin/env node
/**
 * The gate a change has to pass before it reaches Meret.
 *
 * On 2026-12-10 one commit deleted src/archipelago.js and the next changed the files that
 * imported it. The host pulled in between and Meret stopped with
 * "Cannot find module '/home/container/src/archipelago.js'". A syntax error, a missing
 * file or a broken config.json costs nothing to find here and costs a restart in a panel
 * log to find later.
 *
 *   node scripts/check.js
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");

// These files start work the moment they load: index.js runs the feed check and
// gateway.js opens the Discord socket. A check must never do either.
const START_SCRIPTS = new Set(["index.js", "gateway.js"]);

const problems = [];
const fail = (message) => problems.push(message);

const files = (await readdir(SRC)).filter((name) => name.endsWith(".js")).sort();

// 1. Syntax: node --check parses the file without running it.
for (const file of files) {
  try {
    execFileSync(process.execPath, ["--check", path.join(SRC, file)], { stdio: "pipe" });
  } catch (error) {
    const detail = String(error.stderr ?? error.message).trim().split("\n").slice(0, 6).join("\n  ");
    fail(`src/${file} does not parse:\n  ${detail}`);
  }
}

// 2. Loading: an import that does not resolve fails here instead of on the host.
for (const file of files) {
  if (START_SCRIPTS.has(file)) continue;
  try {
    await import(pathToFileURL(path.join(SRC, file)).href);
  } catch (error) {
    fail(`src/${file} does not load: ${error.message}`);
  }
}

// 3. Every relative import names a file that exists on disk. This is the exact break of
// 2026-12-10: a module went away one commit before the files that imported it did.
const IMPORT = /from\s+["'](\.[^"']+)["']/g;
for (const file of files) {
  const text = await readFile(path.join(SRC, file), "utf8");
  for (const [, specifier] of text.matchAll(IMPORT)) {
    const target = path.resolve(SRC, specifier);
    if (!existsSync(target)) {
      fail(`src/${file} imports "${specifier}", but ${path.relative(ROOT, target)} does not exist`);
    }
  }
}

// 4. The real files, read the way Meret reads them: a bad config.json or state.json stops
// her at startup, so it fails the check too.
try {
  const { loadConfig } = await import(pathToFileURL(path.join(SRC, "config.js")).href);
  await loadConfig(path.join(ROOT, "config.json"));
} catch (error) {
  fail(`config.json does not load: ${error.message}`);
}
try {
  const { loadState } = await import(pathToFileURL(path.join(SRC, "state.js")).href);
  await loadState(path.join(ROOT, "state.json"));
} catch (error) {
  fail(`state.json does not load: ${error.message}`);
}

if (problems.length) {
  for (const problem of problems) console.error(`- ${problem}`);
  console.error(`${problems.length} problem(s)`);
  process.exitCode = 1;
} else {
  console.log(`checks passed: ${files.length} file(s) in src/ parse, load, and import only files that exist`);
}
