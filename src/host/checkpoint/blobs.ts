// Content-addressed blob store: `blobs/<aa>/<sha256>.gz`, gzip-compressed, deduplicated by hash
// (src/shared/checkpoint.ts, `blobRelativePath`). Writes go through a temporary file that is flushed to disk and
// renamed, so a crash never leaves a truncated blob under its final name, and a blob a journal record refers to
// is on disk before the record is.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { type BlobHash, blobRelativePath, CHECKPOINT_LAYOUT, isBlobHash } from "@shared/checkpoint";
import { makePrivate, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, sha256, syncFolder } from "./files";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** Temporary files older than this are leftovers of a crash and may be deleted. */
const STALE_TEMP_MS = 60 * 60 * 1000;

export class BlobStore {
  constructor(private readonly dir: string) {}

  private file(hash: BlobHash): string {
    return path.join(this.dir, ...blobRelativePath(hash).split("/"));
  }

  /**
   * Stores the bytes and returns their hash. Storing the same content twice is cheap: the existing blob is only
   * marked as used now, so garbage collection keeps it through its grace period even when the old records that
   * referred to it are dropped before the new one is written.
   */
  async put(data: Uint8Array): Promise<BlobHash> {
    const hash = sha256(data);
    const file = this.file(hash);
    if (await touch(file)) return hash;
    const zipped = await gzipAsync(data);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = await fs.open(temp, "wx", PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(zipped);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    await syncFolder(path.dirname(file));
    return hash;
  }

  /** The stored bytes, or undefined when the blob is missing or damaged. */
  async get(hash: BlobHash): Promise<Buffer | undefined> {
    if (!isBlobHash(hash)) return undefined;
    let zipped: Buffer;
    try {
      zipped = await fs.readFile(this.file(hash));
    } catch {
      return undefined;
    }
    try {
      const data = await gunzipAsync(zipped);
      return sha256(data) === hash ? data : undefined;
    } catch {
      return undefined;
    }
  }

  async has(hash: BlobHash): Promise<boolean> {
    return isBlobHash(hash) && exists(this.file(hash));
  }

  /** Every stored blob with its compressed size and modification time. Removes stale temporary files. */
  async list(now: number): Promise<Map<BlobHash, { bytes: number; mtimeMs: number }>> {
    const out = new Map<BlobHash, { bytes: number; mtimeMs: number }>();
    const root = path.join(this.dir, CHECKPOINT_LAYOUT.blobDir);
    let shards: string[];
    try {
      shards = await fs.readdir(root);
    } catch {
      return out;
    }
    for (const shard of shards) {
      let names: string[];
      try {
        names = await fs.readdir(path.join(root, shard));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(root, shard, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (!stat?.isFile()) continue;
        if (name.endsWith(".tmp")) {
          if (now - stat.mtimeMs > STALE_TEMP_MS) await fs.rm(file, { force: true }).catch(() => {});
          continue;
        }
        if (!name.endsWith(CHECKPOINT_LAYOUT.blobExtension)) continue;
        const hash = name.slice(0, -CHECKPOINT_LAYOUT.blobExtension.length);
        if (isBlobHash(hash)) out.set(hash, { bytes: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    return out;
  }

  async remove(hash: BlobHash): Promise<void> {
    if (!isBlobHash(hash)) return;
    await fs.rm(this.file(hash), { force: true });
  }

  /** Makes the blob folders and every blob private (stores written by earlier versions were readable by all). */
  async restrictPermissions(): Promise<void> {
    const root = path.join(this.dir, CHECKPOINT_LAYOUT.blobDir);
    await makePrivate(root);
    const shards = await fs.readdir(root).catch(() => [] as string[]);
    for (const shard of shards) {
      const dir = path.join(root, shard);
      await makePrivate(dir);
      const names = await fs.readdir(dir).catch(() => [] as string[]);
      for (const name of names) await makePrivate(path.join(dir, name));
    }
  }
}

/** Sets the modification time of an existing file to now. False when there is no such file. */
async function touch(file: string): Promise<boolean> {
  const now = new Date();
  try {
    await fs.utimes(file, now, now);
    return true;
  } catch {
    return exists(file);
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
