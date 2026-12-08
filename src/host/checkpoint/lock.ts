// A lock file shared by every VS Code window that uses one checkpoint store (several windows can open the same
// folder). Appends and garbage collection run under it, so a window never numbers a record with a `seq` another
// window just used, and a collection never rewrites the journal over a record another window appended meanwhile.
//
// The lock is a file created exclusively (`wx`). Its holder refreshes its modification time while it works; a lock
// that has not been refreshed for `staleMs` belongs to a window that died and is taken over. A waiter that cannot get
// the lock within `waitMs` goes ahead without it rather than blocking checkpoints forever.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./files";

export interface FileLockOptions {
  /** A lock older than this is taken over. Default 10 s. */
  staleMs?: number;
  /** How long to wait before going ahead without the lock. Default 15 s. */
  waitMs?: number;
  /** Pause between attempts. Default 25 ms. */
  retryMs?: number;
  /** Told when the lock could not be had in time. */
  onTimeout?(): void;
}

const DEFAULTS = { staleMs: 10_000, waitMs: 15_000, retryMs: 25 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function code(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

/** Runs `task` while holding the lock file `file`. */
export async function withFileLock<T>(file: string, task: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const settings = { ...DEFAULTS, ...options };
  const token = await acquire(file, settings);
  if (token === undefined) {
    options.onTimeout?.();
    return task();
  }
  const refresh = Math.max(50, Math.floor(settings.staleMs / 3));
  const heartbeat = setInterval(() => {
    const now = new Date();
    void fs.utimes(file, now, now).catch(() => {});
  }, refresh);
  heartbeat.unref?.();
  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
    await release(file, token);
  }
}

async function acquire(file: string, settings: typeof DEFAULTS): Promise<string | undefined> {
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + settings.waitMs;
  for (;;) {
    try {
      const handle = await fs.open(file, "wx", PRIVATE_FILE_MODE);
      try {
        await handle.writeFile(token, "utf8");
      } finally {
        await handle.close();
      }
      return token;
    } catch (error) {
      if (code(error) === "ENOENT") {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
        continue;
      }
      if (code(error) !== "EEXIST") throw error;
    }
    const stat = await fs.stat(file).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > settings.staleMs) {
      // Moved aside first: of two windows taking over the same stale lock, only one rename succeeds.
      const aside = `${file}.${token}.stale`;
      const moved = await fs.rename(file, aside).then(
        () => true,
        () => false,
      );
      if (moved) await fs.rm(aside, { force: true }).catch(() => {});
      continue;
    }
    if (Date.now() >= deadline) return undefined;
    await sleep(settings.retryMs * (0.5 + Math.random()));
  }
}

/** Removes the lock, unless another window took it over meanwhile (then it is theirs). */
async function release(file: string, token: string): Promise<void> {
  const holder = await fs.readFile(file, "utf8").catch(() => undefined);
  if (holder === token) await fs.rm(file, { force: true }).catch(() => {});
}
