// Folders Pi reads as part of normal work, so the approval policy can let those reads through without asking
// (SessionDeps.piReadRoots): its skills, prompt templates, themes, extensions and packages under the agent dir, and
// the installed Pi package, whose docs and examples Pi's own system prompt points the model to. Writes there and
// secret files (auth.json, …) are still judged as usual.

import fs from "node:fs";
import path from "node:path";

const AGENT_SUBDIRS = ["skills", "prompts", "themes", "extensions", "packages"] as const;
const PI_PACKAGE_NAMES = new Set(["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]);

/** The installed Pi package folder, found by walking up from the CLI script or binary; undefined when not found. */
export function findPiPackageDir(entry: string, maxDepth = 8): string | undefined {
  let dir: string;
  try {
    dir = path.dirname(fs.realpathSync(entry));
  } catch {
    return undefined;
  }
  for (let i = 0; i < maxDepth; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (typeof pkg.name === "string" && PI_PACKAGE_NAMES.has(pkg.name)) return dir;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Read roots for a Pi started with `command` / `prefixArgs` (from `PiLauncher.cliEnvironment`) and agent dir
 * `agentDir`. When Pi runs through Node, the first prefix argument is its CLI script.
 */
export function piReadRoots(
  agentDir: string,
  cli: { command: string; prefixArgs: readonly string[] } | undefined,
): string[] {
  const roots = AGENT_SUBDIRS.map((name) => path.join(agentDir, name));
  const entry = cli ? (cli.prefixArgs[0] ?? cli.command) : undefined;
  const pkg = entry ? findPiPackageDir(entry) : undefined;
  if (pkg) roots.push(pkg);
  return roots;
}
