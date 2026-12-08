// Where Pi keeps its session files, resolved the way Pi 1.0.2 does it (dist/main.js, core/session-manager.js):
//
//   --session-dir <dir>  (a CLI flag; it can come from `piAtelier.pi.extraArgs`)
//   > PI_CODING_AGENT_SESSION_DIR
//   > `sessionDir` in <agentDir>/settings.json
//   > <agentDir>/sessions/--<cwd>--/   (the default: one folder per working directory)
//
// A custom directory is flat: the sessions of every working directory are in it together, told apart by the cwd in
// each file's header. The default folder name is the cwd with the leading separator removed and `/`, `\`, `:`
// replaced by `-`, which is lossy, so sessions are always matched to a workspace folder by the header's cwd.
// No `vscode` import.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { agentPaths } from "../services/agentDir";

export const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

export type SessionLocation =
  /** `<root>/--<cwd>--/*.jsonl` */
  | { kind: "perCwd"; root: string }
  /** `<dir>/*.jsonl` for every cwd */
  | { kind: "flat"; dir: string };

export interface ResolveLocationOptions {
  agentDir: string;
  /** Environment of the Pi child. */
  env: Readonly<Record<string, string | undefined>>;
  /** Extra Pi arguments from the settings (`--session-dir` wins over everything). */
  extraArgs?: readonly string[];
  homeDir?: string;
  /** Relative directories are resolved against this folder (Pi resolves them against its own cwd). */
  baseDir?: string;
  /** Reads `<agentDir>/settings.json`. Defaults to the file system. */
  readSettings?(file: string): Promise<string | undefined>;
}

/** `~` expansion as Pi's `normalizePath` does it, then an absolute path. */
export function expandPath(value: string, homeDir: string, baseDir: string): string {
  let out = value;
  if (out === "~") out = homeDir;
  else if (out.startsWith("~/") || out.startsWith("~\\")) out = path.join(homeDir, out.slice(2));
  return path.resolve(baseDir, out);
}

/** The value of `--session-dir` in a list of CLI arguments, if any (the last one wins, as in Pi's parser). */
export function sessionDirFlag(args: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") break;
    if (arg === "--session-dir" && i + 1 < args.length) found = args[++i];
    else if (arg.startsWith("--session-dir=")) found = arg.slice("--session-dir=".length);
  }
  return found ? found : undefined;
}

async function defaultReadSettings(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

export async function resolveSessionLocation(options: ResolveLocationOptions): Promise<SessionLocation> {
  const homeDir = options.homeDir ?? os.homedir();
  const baseDir = options.baseDir ?? process.cwd();
  const flag = sessionDirFlag(options.extraArgs ?? []);
  if (flag) return { kind: "flat", dir: expandPath(flag, homeDir, baseDir) };
  const fromEnv = options.env[SESSION_DIR_ENV];
  if (fromEnv) return { kind: "flat", dir: expandPath(fromEnv, homeDir, baseDir) };
  const paths = agentPaths(options.agentDir);
  const text = await (options.readSettings ?? defaultReadSettings)(paths.settingsJson);
  if (text) {
    try {
      const settings = JSON.parse(text) as unknown;
      const dir =
        settings !== null && typeof settings === "object"
          ? (settings as { sessionDir?: unknown }).sessionDir
          : undefined;
      if (typeof dir === "string" && dir) return { kind: "flat", dir: expandPath(dir, homeDir, baseDir) };
    } catch {
      // Pi refuses a broken settings file too; the default location is the best guess.
    }
  }
  return { kind: "perCwd", root: paths.sessionsDir };
}

/** Pi's folder name for a working directory: `--Users-me-project--`. */
export function sessionFolderName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** The directory Pi writes the sessions of `cwd` to. */
export function projectSessionDir(location: SessionLocation, cwd: string): string {
  return location.kind === "flat" ? location.dir : path.join(location.root, sessionFolderName(cwd));
}

/** The form `sameCwd` compares: the resolved path without trailing separators, lower case on Windows. */
export function cwdKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p).replace(/[/\\]+$/, "") || path.resolve(p);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Compares two working directories (or files) the way Pi does: resolved paths, case-insensitive on Windows. */
export function sameCwd(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false;
  return cwdKey(a, platform) === cwdKey(b, platform);
}
