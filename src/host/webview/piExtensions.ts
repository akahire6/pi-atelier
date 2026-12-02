// Copies the bundled Pi extensions (dist/pi-extensions/*.mjs) to a content-addressed folder in global storage
// and returns the paths to pass to `pi -e`, bridge first. An extension update then cannot remove or change
// a file that a running Pi would load again on `/reload` (docs/design/core.md 3.3 and 4.7, mitigation 1).
// No `vscode` import: the caller passes the folders.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Load order (core.md 3.3): the bridge first, the guard last so that it sees final tool results. */
export const PI_EXTENSION_ORDER = ["bridge", "web", "guard"] as const;

export interface InstallPiExtensionsOptions {
  /** `<extension>/dist/pi-extensions`. */
  sourceDir: string;
  /** `<globalStorage>/pi-ext`. */
  targetRoot: string;
}

export interface InstalledPiExtensions {
  /** Absolute paths of the entry files in load order. */
  paths: string[];
  /** The content-addressed folder they were copied to. */
  dir: string;
  /** Files that were already installed but did not match the shipped ones, and were replaced. */
  repaired: string[];
}

/** Installed files and their folder are read-only: only this installer replaces them (S7). */
const FILE_MODE = 0o444;
const DIR_MODE = 0o555;
const WRITABLE_DIR_MODE = 0o755;
const WRITABLE_FILE_MODE = 0o644;

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** True when `target` is a regular file (not a link or a folder put in its place) with exactly this digest. */
function matches(target: string, digest: string): boolean {
  try {
    return fs.lstatSync(target).isFile() && sha256(fs.readFileSync(target)) === digest;
  } catch {
    return false;
  }
}

/** chmod where the OS supports it (Windows only knows a read-only attribute for files). */
function chmodQuietly(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Not supported here, or not ours: the digest check on every launch still applies.
  }
}

/**
 * Copies every `.mjs` file (entries and lazily loaded helpers) to `<targetRoot>/<hash>/` and makes them read-only.
 * Call it before every launch: each installed file is compared with the shipped one by SHA-256 (not by size), and
 * one that was changed, replaced by a link or removed is written again (S7). Throws when the source folder or the
 * bridge entry is missing, or when a file cannot be put back.
 */
export function installPiExtensions(options: InstallPiExtensionsOptions): InstalledPiExtensions {
  const files = fs
    .readdirSync(options.sourceDir)
    .filter((name) => name.endsWith(".mjs"))
    .sort();
  if (!files.includes("bridge.mjs")) {
    throw new Error(`bridge.mjs was not found in ${options.sourceDir}; run "node esbuild.mjs"`);
  }
  const hash = createHash("sha256");
  const contents = new Map<string, { data: Buffer; digest: string }>();
  for (const name of files) {
    const data = fs.readFileSync(path.join(options.sourceDir, name));
    contents.set(name, { data, digest: sha256(data) });
    hash.update(name).update("\0").update(data).update("\0");
  }
  const dir = path.join(options.targetRoot, hash.digest("hex").slice(0, 16));
  const fresh = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  const stale = [...contents].filter(([name, file]) => !matches(path.join(dir, name), file.digest));
  if (stale.length > 0) {
    chmodQuietly(dir, WRITABLE_DIR_MODE);
    for (const [name, file] of stale) {
      const target = path.join(dir, name);
      // Write next to the target and rename, so a concurrent reader never sees a partial file.
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, file.data, { mode: FILE_MODE });
      // Whatever is in the way (a read-only file on Windows, a folder or a link someone put there) goes first.
      if (fs.existsSync(target) || isLink(target)) {
        chmodQuietly(target, WRITABLE_FILE_MODE);
        fs.rmSync(target, { recursive: true, force: true });
      }
      fs.renameSync(temp, target);
    }
  }
  for (const name of contents.keys()) chmodQuietly(path.join(dir, name), FILE_MODE);
  chmodQuietly(dir, DIR_MODE);
  for (const [name, file] of contents) {
    if (!matches(path.join(dir, name), file.digest)) throw new Error(`could not install ${name} in ${dir}`);
  }
  const paths = PI_EXTENSION_ORDER.filter((name) => contents.has(`${name}.mjs`)).map((name) =>
    path.join(dir, `${name}.mjs`),
  );
  return { paths, dir, repaired: fresh ? [] : stale.map(([name]) => name) };
}

function isLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}
