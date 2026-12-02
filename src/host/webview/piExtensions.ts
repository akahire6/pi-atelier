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
}

/**
 * Copies every `.mjs` file (entries and lazily loaded helpers) to `<targetRoot>/<hash>/` unless that folder is
 * already complete. Throws when the source folder or the bridge entry is missing.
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
  const contents = new Map<string, Buffer>();
  for (const name of files) {
    const data = fs.readFileSync(path.join(options.sourceDir, name));
    contents.set(name, data);
    hash.update(name).update("\0").update(data).update("\0");
  }
  const dir = path.join(options.targetRoot, hash.digest("hex").slice(0, 16));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, data] of contents) {
    const target = path.join(dir, name);
    if (fs.existsSync(target) && fs.statSync(target).size === data.length) continue;
    // Write next to the target and rename, so a concurrent reader never sees a partial file.
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, target);
  }
  const paths = PI_EXTENSION_ORDER.filter((name) => contents.has(`${name}.mjs`)).map((name) =>
    path.join(dir, `${name}.mjs`),
  );
  return { paths, dir };
}
