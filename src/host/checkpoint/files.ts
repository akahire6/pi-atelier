// File access for checkpoints: hashing, snapshots with the size and binary limits, writes for a restore.
// Everything goes through `FileOps` so tests can use an in-memory file system.

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { type BlobHash, CHECKPOINT_LIMITS } from "@shared/checkpoint";

/** What `FileOps.read` found: the bytes, nothing (no such file), or only the hash of a file over the size limit. */
export type FileRead = Buffer | null | { tooLarge: true; hash: BlobHash };

export interface FileOps {
  /**
   * File bytes, or null when the file does not exist. A file larger than `maxBytes` is hashed without being kept.
   * Anything that is not a regular file (a device, a pipe, a folder) and other failures throw.
   */
  read(abs: string, maxBytes?: number): Promise<FileRead>;
  /** Size of a regular file, or null when there is none (missing, or a directory). */
  size(abs: string): Promise<number | null>;
  /**
   * Replaces the file with the bytes, creating parent folders: a temporary file next to it is written, flushed to
   * disk and renamed over it, so a crash leaves either the old or the new content. An existing file keeps its
   * permissions. A symbolic link in the last place is refused, never written through.
   */
  write(abs: string, data: Buffer): Promise<void>;
  /** Deletes a file; a missing file is not an error. */
  remove(abs: string): Promise<void>;
  /** True when a folder exists at `abs`. */
  isDir(abs: string): Promise<boolean>;
  /** Removes the folder only when it is empty. Resolves false when it is not (or is missing, or is not a folder). */
  removeEmptyDir(abs: string): Promise<boolean>;
  /** Where `abs` really leads (links resolved; for a missing file, its nearest existing folder plus the rest). */
  realPath?(abs: string): Promise<string | undefined>;
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Chunk size for hashing a file that is too large to keep. */
const HASH_CHUNK_BYTES = 1024 * 1024;

/** The SHA-256 of the first `size` bytes, read in chunks (a file too large to keep in memory). */
async function hashHandle(handle: fs.FileHandle, size: number): Promise<BlobHash> {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(Math.min(HASH_CHUNK_BYTES, Math.max(1, size)));
  let position = 0;
  while (position < size) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

/**
 * Flushes a folder's entries to disk, so that a rename or a new file in it survives a crash. Best effort: nothing is
 * done on Windows, which cannot open a folder this way, and failures are ignored.
 */
export async function syncFolder(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, "r");
    await handle.sync();
  } catch {
    // not supported here, or the folder is gone
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Folders a write to `abs` would create: its missing ancestors, nearest first (at most `max`). */
export async function missingParents(ops: FileOps, abs: string, max = 32): Promise<string[]> {
  const missing: string[] = [];
  let dir = path.dirname(path.resolve(abs));
  while (missing.length < max && !(await ops.isDir(dir))) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    missing.push(dir);
    dir = parent;
  }
  return missing;
}

export const nodeFileOps: FileOps = {
  async read(abs, maxBytes = Number.POSITIVE_INFINITY) {
    // Non-blocking open: a named pipe must not wait for a writer before `stat` can refuse it.
    const nonBlocking = process.platform === "win32" ? 0 : constants.O_NONBLOCK;
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(abs, constants.O_RDONLY | nonBlocking);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      // Only regular files, within the limit: a device or a pipe could feed bytes without end.
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error(`${abs} is not a regular file`);
      if (stat.size > maxBytes) return { tooLarge: true, hash: await hashHandle(handle, stat.size) };
      const data = Buffer.alloc(stat.size);
      let read = 0;
      while (read < stat.size) {
        const { bytesRead } = await handle.read(data, read, stat.size - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return read === stat.size ? data : data.subarray(0, read);
    } finally {
      await handle.close();
    }
  },
  async size(abs) {
    try {
      const stat = await fs.stat(abs);
      return stat.isFile() ? stat.size : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  },
  async write(abs, data) {
    const dir = path.dirname(abs);
    await fs.mkdir(dir, { recursive: true });
    let mode: number | undefined;
    try {
      const stat = await fs.lstat(abs);
      // Never through a link in the last place: a file replaced by a link since must not be written through (B-8).
      // The rename below replaces the entry itself, so it cannot write through one either.
      if (stat.isSymbolicLink()) throw Object.assign(new Error(`${abs} is a symbolic link`), { code: "ELOOP" });
      if (!stat.isFile()) throw new Error(`${abs} is not a regular file`);
      mode = stat.mode & 0o7777;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    // A file that cannot be written in place (read-only) is not replaced either.
    if (mode !== undefined) await fs.access(abs, constants.W_OK);
    const temp = path.join(dir, `.${path.basename(abs)}.pia-${randomBytes(4).toString("hex")}.tmp`);
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    const handle = await fs.open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      mode ?? 0o666,
    );
    try {
      await handle.writeFile(data);
      // The mode given to `open` is reduced by the umask: put the file's own permissions back.
      if (mode !== undefined && process.platform !== "win32") await handle.chmod(mode).catch(() => {});
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await fs.rename(temp, abs);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      // Windows refuses to replace a file another program holds open: write it in place then (not crash-safe).
      if (process.platform === "win32" && isBusy(error)) {
        await fs.writeFile(abs, data);
        return;
      }
      throw error;
    }
    await syncFolder(dir);
  },
  async remove(abs) {
    try {
      await fs.unlink(abs);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  },
  async isDir(abs) {
    try {
      return (await fs.stat(abs)).isDirectory();
    } catch {
      return false;
    }
  },
  async removeEmptyDir(abs) {
    try {
      // `rmdir` never removes a folder that has entries, so nothing inside can be lost.
      await fs.rmdir(abs);
      return true;
    } catch {
      return false;
    }
  },
  async realPath(abs) {
    const rest: string[] = [];
    let current = path.resolve(abs);
    for (let depth = 0; depth < 256; depth++) {
      try {
        const real = await fs.realpath(current);
        return rest.length === 0 ? real : path.join(real, ...[...rest].reverse());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return undefined;
        rest.push(path.basename(current));
        current = parent;
      }
    }
    return undefined;
  },
};

// Checkpoints can hold the content of any file the agent changed (`.env` included): only the user may read them.
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Takes the group and other permissions away from an existing file or folder (one made before the store created
 * everything private). Missing entries and failures are ignored; nothing is done on Windows, which has no such bits.
 */
export async function makePrivate(target: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || (stat.mode & 0o077) === 0) return;
    await fs.chmod(target, stat.mode & 0o700);
  } catch {
    // missing, or not ours to change
  }
}

export function sha256(data: Uint8Array): BlobHash {
  return createHash("sha256").update(data).digest("hex");
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** NUL bytes in the first 8000 bytes, or bytes that are not valid UTF-8 (the bridge uses the same test). */
export function isBinary(data: Uint8Array): boolean {
  if (data.subarray(0, 8000).includes(0)) return true;
  try {
    strictUtf8.decode(data);
    return false;
  } catch {
    return true;
  }
}

/** The form paths take in the journal: absolute, forward slashes. */
export function journalPath(abs: string): string {
  return path.resolve(abs).replace(/\\/g, "/");
}

/**
 * The key two journal paths are compared by. The usual file systems of macOS and Windows ignore case, and those of
 * macOS the Unicode normalization too, so two spellings of a path there name one file. Elsewhere the path itself.
 */
export function journalPathKey(journal: string, platform: string = process.platform): string {
  return platform === "darwin" || platform === "win32" ? journal.normalize("NFC").toLowerCase() : journal;
}

/**
 * Host-side addition to an `edit` / `write` journal record (not in the shared contract): the folders the agent's
 * write created for a new file (journal paths, nearest first). A rewind that deletes the file removes those of them
 * that are empty again. Older records and other writers simply lack the field.
 */
export interface CreatedDirsField {
  createdDirs?: string[];
}

/** The `createdDirs` of a record: only well-formed ancestors of the record's own path are trusted. */
export function createdDirsOf(record: { path: string } & CreatedDirsField): string[] {
  const dirs = (record as { createdDirs?: unknown }).createdDirs;
  if (!Array.isArray(dirs)) return [];
  return dirs.filter(
    (dir): dir is string =>
      typeof dir === "string" && dir !== "" && record.path.startsWith(`${dir.replace(/\/+$/, "")}/`),
  );
}

/** What a file holds right now, as far as checkpoints are concerned. */
export type FileSnapshot =
  | { kind: "absent" }
  /** Text within the size limit: can be stored as a blob. */
  | { kind: "content"; data: Buffer; hash: BlobHash }
  /** Too large or binary: never stored. `hash` is the content hash (for conflict checks). */
  | { kind: "tooLarge"; hash: BlobHash }
  | { kind: "binary"; hash: BlobHash }
  | { kind: "unreadable"; error: string };

export async function snapshotFile(
  ops: FileOps,
  abs: string,
  maxBytes: number = CHECKPOINT_LIMITS.maxFileBytes,
): Promise<FileSnapshot> {
  let data: FileRead;
  try {
    data = await ops.read(abs, maxBytes);
  } catch (error) {
    return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
  }
  if (data === null) return { kind: "absent" };
  if (!Buffer.isBuffer(data)) return { kind: "tooLarge", hash: data.hash };
  const hash = sha256(data);
  if (data.length > maxBytes) return { kind: "tooLarge", hash };
  if (isBinary(data)) return { kind: "binary", hash };
  return { kind: "content", data, hash };
}

/** Current content hash: null when the file does not exist, undefined when it cannot be read. */
export function snapshotHash(snapshot: FileSnapshot): BlobHash | null | undefined {
  switch (snapshot.kind) {
    case "absent":
      return null;
    case "unreadable":
      return undefined;
    default:
      return snapshot.hash;
  }
}

/** `path` relative to `cwd` when it is inside it (forward slashes), otherwise unchanged. For display. */
export function displayPath(abs: string, cwd: string): string {
  const rel = path.relative(cwd, abs);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.replace(/\\/g, "/");
  return abs;
}
