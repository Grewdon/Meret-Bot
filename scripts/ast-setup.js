#!/usr/bin/env node
/**
 * Installs Archipelago mode's companion (ArchipelagoSphereTracker) into .ast/.
 *
 *   node scripts/ast-setup.js            # download, verify and unpack the pinned release
 *   node scripts/ast-setup.js --force    # replace an existing copy
 *
 * Linux x64 only: the release binary is a glibc ELF, so it cannot run inside the
 * Alpine/musl Docker image or on an arm64 phone. On Windows, download
 * ast-win-x64-<version>.zip from the same release page and point AST_DIR at the folder
 * you unpack it into.
 */
import { createHash } from "node:crypto";
import { access, chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = "v6.7.1";
const ASSET = `ast-linux-x64-${VERSION}.tar.gz`;
const URL = `https://github.com/Etsuna/ArchipelagoSphereTracker/releases/download/${VERSION}/${ASSET}`;
const SHA256 = "e93dbce4d90f5dd02702f4beec35c36aaa5e3e088e58c033a73c954fbd37da44";
const BINARY = "ArchipelagoSphereTracker";

const target = path.resolve(process.env.AST_DIR?.trim() || path.join(ROOT, ".ast"));
const force = process.argv.includes("--force");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

if (process.platform !== "linux" || process.arch !== "x64") {
  fail(
    `Archipelago mode's companion is installed only on Linux x64 by this script (this is ${process.platform}/${process.arch}).\n` +
      `Download ast-win-x64-${VERSION}.zip or ast-linux-x64-${VERSION}.tar.gz from ` +
      `https://github.com/Etsuna/ArchipelagoSphereTracker/releases/tag/${VERSION} ` +
      `and set AST_DIR to the folder you unpack it into.`,
  );
}

const binaryPath = path.join(target, BINARY);
if (!force) {
  try {
    await access(binaryPath);
    console.log(`Already installed: ${binaryPath}`);
    console.log("Use --force to download it again.");
    process.exit(0);
  } catch {
    // not installed yet
  }
}

console.log(`Downloading ${ASSET} (about 55 MB)...`);
const response = await fetch(URL, { redirect: "follow" });
if (!response.ok) fail(`download failed with HTTP ${response.status} from ${URL}`);
const archive = Buffer.from(await response.arrayBuffer());

const digest = createHash("sha256").update(archive).digest("hex");
if (digest !== SHA256) {
  fail(`checksum mismatch for ${ASSET}\n  expected ${SHA256}\n  got      ${digest}`);
}

await mkdir(target, { recursive: true });
const staging = await mkdtemp(path.join(os.tmpdir(), "ast-setup-"));
const archivePath = path.join(staging, ASSET);
await writeFile(archivePath, archive);

const extract = spawnSync("tar", ["-xzf", archivePath, "-C", target], { encoding: "utf8" });
if (extract.status !== 0) {
  await rm(staging, { recursive: true, force: true });
  fail(`could not unpack the archive: ${extract.stderr || extract.status}`);
}
await chmod(binaryPath, 0o755);
await rm(staging, { recursive: true, force: true });

const unpacked = await access(binaryPath).then(() => true, () => false);
if (!unpacked) fail(`the archive did not contain ${BINARY}`);

console.log(`Installed ${VERSION} into ${target}`);
console.log("");
console.log("To let Meret run Archipelago mode too, set ARCHIPELAGO_MODE=1 and restart her.");
console.log("On a panel host that cannot set variables, add the line to start.js instead.");
console.log("");
console.log("The first start downloads Archipelago itself (about 350 MB) into .ast/extern/.");
