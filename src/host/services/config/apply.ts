// Reading and writing Pi's configuration files (docs/design/services.md §2 "diff → consent → log", §3.3).
//
// Public API (no `vscode`; the consent dialog lives in ./consent.ts)
//   readConfigFile(path)                   → { path, exists, text, hash }
//   applyProposal(proposal, options)       → ApplyResult   (call ONLY after the user's explicit consent)
//   rotateBackups(dir, keep)               keeps the newest `keep` backups in a folder
//   acquirePiFileLock(path) / LockedError  the `proper-lockfile` protocol Pi uses for settings.json
//
// applyProposal:
//   1. re-read the file and compare its SHA-256 with `proposal.baseHash` → `stale` when it changed
//   2. back up the current content to `<backupDir>/<name>-<hash of path>/` (five generations)
//   3. optionally take Pi's lock (`<file>.lock` directory, settings.json), re-check the hash under it
//   4. write a temp file next to the target (same mode) and rename it over the target (symlinks are followed)
//   5. optionally validate (e.g. `pi --list-models`); on failure restore the previous content
// Nothing is ever written next to the file except the short-lived temp file and lock directory.

import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ApplyResult, ConfigProposal } from "@shared/proposals";
import { sha256 } from "./jsoncEdit";

export interface ConfigFileSnapshot {
  path: string;
  exists: boolean;
  /** "" when the file does not exist. */
  text: string;
  /** SHA-256 of `text`; null when the file does not exist. */
  hash: string | null;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/** Pi's configuration files are a few KiB; anything larger than this is not one of them. */
export const MAX_CONFIG_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Reads a configuration file. Links are followed (dotfiles), but only a regular file of at most
 * MAX_CONFIG_FILE_BYTES is read: a project's `.pi/mcp.json` may be a link to a device or a pipe, which would fill the
 * extension host's memory or never end (security audit 2026-12-08, S-2). Rejects for those and for read errors;
 * a missing file resolves `exists: false`.
 */
export async function readConfigFile(filePath: string): Promise<ConfigFileSnapshot> {
  let handle: fs.FileHandle;
  try {
    // Non-blocking: opening a pipe for reading would otherwise wait for a writer. No effect on a regular file.
    handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
      return { path: filePath, exists: false, text: "", hash: null };
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`);
    if (stat.size > MAX_CONFIG_FILE_BYTES) throw new Error(`${filePath} is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_CONFIG_FILE_BYTES + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
      if (total > MAX_CONFIG_FILE_BYTES) throw new Error(`${filePath} is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return { path: filePath, exists: true, text, hash: sha256(text) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Pi's settings lock (proper-lockfile with `realpath: false`: an atomic `mkdir <file>.lock`)
// ---------------------------------------------------------------------------------------------------------

/** proper-lockfile treats a lock whose mtime is older than this as abandoned. */
const LOCK_STALE_MS = 10_000;

export class LockedError extends Error {
  constructor(readonly file: string) {
    super(`${file} is locked by another process`);
    this.name = "LockedError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes the same lock Pi's SettingsManager takes before it writes settings.json. Resolves with a release
 * function; rejects with LockedError after `timeoutMs`.
 */
export async function acquirePiFileLock(filePath: string, timeoutMs = 2_000): Promise<() => Promise<void>> {
  const lockDir = `${filePath}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.mkdir(lockDir);
      return async () => {
        await fs.rmdir(lockDir).catch(() => undefined);
      };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      const stat = await fs.stat(lockDir).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await fs.rmdir(lockDir).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw new LockedError(filePath);
      await sleep(25);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------------------------------------

export const DEFAULT_BACKUP_GENERATIONS = 5;

/** Folder for one file's backups: `<backupDir>/<basename>-<first 12 hex of sha256(path)>`. */
export function backupFolderFor(backupDir: string, filePath: string): string {
  return path.join(backupDir, `${path.basename(filePath)}-${sha256(path.resolve(filePath)).slice(0, 12)}`);
}

function timestampName(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(".", "");
}

/** Deletes all but the newest `keep` backups (names sort by time). */
export async function rotateBackups(folder: string, keep = DEFAULT_BACKUP_GENERATIONS): Promise<void> {
  let names: string[];
  try {
    names = (await fs.readdir(folder)).filter((name) => name.endsWith(".bak")).sort();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  const excess = names.slice(0, Math.max(0, names.length - keep));
  await Promise.all(excess.map((name) => fs.rm(path.join(folder, name), { force: true })));
}

async function writeBackup(
  backupDir: string,
  filePath: string,
  text: string,
  now: number,
  keep: number,
): Promise<string> {
  const folder = backupFolderFor(backupDir, filePath);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, `${timestampName(now)}-${randomBytes(3).toString("hex")}.bak`);
  // Backups may contain literal keys: keep them private.
  await fs.writeFile(file, text, { encoding: "utf8", mode: 0o600 });
  await rotateBackups(folder, keep);
  return file;
}

// ---------------------------------------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------------------------------------

/** Resolves a symlinked config file to the file it points at, so a rename does not replace the link. */
async function realTarget(filePath: string): Promise<string> {
  return (await resolveThroughLinks(filePath)) ?? filePath;
}

/**
 * Where a path leads once every link on the way is followed, also when its last parts do not exist yet: the real path
 * of the nearest folder that exists, then the rest. Undefined when that cannot be told (a dangling link, no access):
 * `fs.realpath` alone fails for a file that does not exist yet, which let a link to a folder outside the project pass
 * as the project's own folder, and refused new files in a workspace opened through a link or a `subst` drive (security
 * audit 2026-12-08, S-4).
 */
export async function resolveThroughLinks(filePath: string): Promise<string | undefined> {
  let current = path.resolve(filePath);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      if (!isErrno(error, "ENOENT")) return undefined;
      // A link whose target is missing exists itself: where a write through it lands is not this folder.
      const exists = await fs.lstat(current).then(
        () => true,
        () => false,
      );
      const parent = path.dirname(current);
      if (exists || parent === current) return undefined;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function writeAtomic(filePath: string, text: string, mode: number): Promise<void> {
  const dir = path.dirname(filePath);
  const temp = path.join(dir, `.${path.basename(filePath)}.pia-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temp, text, { encoding: "utf8", mode, flag: "wx" });
    await fs.chmod(temp, mode).catch(() => undefined);
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------------------

export type ValidationOutcome = { ok: true } | { ok: false; message: string };

export interface ApplyOptions {
  /** `<extension global storage>/config-backups`. */
  backupDir: string;
  /** Backup generations kept per file. Default 5. */
  keepBackups?: number;
  /** `pi-settings`: take Pi's settings.json lock around the write. */
  lock?: "pi-settings" | "none";
  /** Checks the written file (for example with `pi --list-models`); a failure restores the old content. */
  validate?: (filePath: string) => Promise<ValidationOutcome>;
  /** Mode for a file that does not exist yet. Default 0o600. */
  newFileMode?: number;
  now?: () => number;
}

/**
 * Writes `proposal.after` to `proposal.target.path`. Call only after the user explicitly accepted the
 * proposal. Never throws: failures come back as `{ ok: false, reason }`.
 */
export async function applyProposal(proposal: ConfigProposal, options: ApplyOptions): Promise<ApplyResult> {
  const fail = (reason: Extract<ApplyResult, { ok: false }>["reason"], message?: string): ApplyResult =>
    message === undefined
      ? { ok: false, proposalId: proposal.id, reason }
      : { ok: false, proposalId: proposal.id, reason, message };
  const now = options.now ?? Date.now;
  const target = await realTarget(proposal.target.path);
  // A project's file is the repository's: a link out of the project (the file, or a folder on the way such as `.pi`)
  // would make the write land elsewhere, after a diff that named the project file (security audit 2026-12-03, B-8).
  // The user's own files may be links (dotfiles).
  if (proposal.target.scope === "project") {
    const project = path.dirname(path.dirname(proposal.target.path));
    const [realProject, realFile] = await Promise.all([
      resolveThroughLinks(project),
      resolveThroughLinks(proposal.target.path),
    ]);
    if (realProject === undefined || realFile === undefined) {
      return fail("write-failed", `cannot tell where ${proposal.target.path} leads`);
    }
    const inside = path.relative(realProject, realFile);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
      return fail("write-failed", `${proposal.target.path} is a link to ${realFile}, outside the project`);
    }
  }

  let current: ConfigFileSnapshot;
  try {
    current = await readConfigFile(target);
  } catch (error) {
    return fail("write-failed", error instanceof Error ? error.message : String(error));
  }
  if (current.hash !== proposal.baseHash) return fail("stale");

  let mode = options.newFileMode ?? 0o600;
  if (current.exists) {
    try {
      mode = (await fs.stat(target)).mode & 0o777;
    } catch {
      // keep the default
    }
  }

  let backupPath: string | undefined;
  if (current.exists) {
    try {
      backupPath = await writeBackup(
        options.backupDir,
        proposal.target.path,
        current.text,
        now(),
        options.keepBackups ?? DEFAULT_BACKUP_GENERATIONS,
      );
    } catch (error) {
      return fail(
        "write-failed",
        `could not back up ${proposal.target.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let release: (() => Promise<void>) | undefined;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Pi locks the path it was given (`realpath: false`), not a symlink's target.
    if (options.lock === "pi-settings") release = await acquirePiFileLock(proposal.target.path);
    // Optimistic lock: the file must still be what the user saw in the diff.
    const again = await readConfigFile(target);
    if (again.hash !== proposal.baseHash) return fail("stale");
    await writeAtomic(target, proposal.after, mode);
  } catch (error) {
    return fail("write-failed", error instanceof Error ? error.message : String(error));
  } finally {
    await release?.();
  }

  if (options.validate) {
    let outcome: ValidationOutcome;
    try {
      outcome = await options.validate(target);
    } catch (error) {
      outcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (!outcome.ok) {
      const lockPath = options.lock === "pi-settings" ? proposal.target.path : undefined;
      const restored = await restore(target, current, proposal.after, mode, lockPath);
      return fail(
        "validation-failed",
        restored === "restored"
          ? outcome.message
          : restored === "changed"
            ? `${outcome.message}; the file was changed meanwhile, so the previous content was not put back`
            : `${outcome.message}; restoring the previous content also failed`,
      );
    }
  }

  const result: ApplyResult = { ok: true, proposalId: proposal.id, newHash: sha256(proposal.after) };
  if (backupPath !== undefined) result.backupPath = backupPath;
  return result;
}

/**
 * Puts the previous content back (or removes a file we created), only while the file still holds what we wrote:
 * someone may have saved it during the validation, and that save must not be lost ("changed").
 */
async function restore(
  target: string,
  previous: ConfigFileSnapshot,
  written: string,
  mode: number,
  lockPath: string | undefined,
): Promise<"restored" | "changed" | "failed"> {
  let release: (() => Promise<void>) | undefined;
  try {
    if (lockPath) release = await acquirePiFileLock(lockPath);
    const now = await readConfigFile(target);
    if (now.hash !== sha256(written)) return "changed";
    if (previous.exists) await writeAtomic(target, previous.text, mode);
    else await fs.rm(target, { force: true });
    return "restored";
  } catch {
    return "failed";
  } finally {
    await release?.();
  }
}
