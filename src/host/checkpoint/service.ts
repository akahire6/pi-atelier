// One store per working directory under `<globalStorage>/checkpoints/<cwdHash>/`, shared by every chat in it.
// The first use of a store schedules garbage collection (age, size cap, and sessions that no longer exist when
// the caller can tell), repeated while the window stays open. A session that wrote records recently always counts
// as existing: its file may not be visible yet (another window, a chat that just started).
//
// The stores of folders that are never opened again are swept too: shortly after start, at most once a day across
// windows, every store is collected by age and size (which sessions still exist cannot be told without the folder).

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { CHECKPOINT_LAYOUT, CHECKPOINT_LIMITS } from "@shared/checkpoint";
import type { CheckpointService, Logger } from "../ports";
import { makePrivate } from "./files";
import { DiskCheckpointStore } from "./store";

export interface CheckpointServiceOptions {
  /** The extension's global storage folder (`context.globalStorageUri.fsPath`). */
  storageDir: string;
  logger: Logger;
  now?(): number;
  /** Delay before the first collection of a store, and before the sweep. Default 30 s; negative disables both. */
  gcDelayMs?: number;
  /** Time between two collections of the stores in use. Default 6 h. */
  gcIntervalMs?: number;
  /** Minimum time between two sweeps of every folder's store, across windows. Default 24 h. */
  sweepIntervalMs?: number;
  maxTotalBytes?: number;
  maxAgeDays?: number;
  /** Ids of the Pi sessions that still exist for a folder; undefined when unknown (records of every session kept). */
  liveSessionIds?(cwd: string): Promise<ReadonlySet<string> | undefined>;
}

export interface CheckpointServiceHandle extends CheckpointService {
  forCwd(cwd: string): DiskCheckpointStore;
  /** Where the store of a folder lives. */
  dirFor(cwd: string): string;
  /** Collects the stores of every folder not in use here, unless another window did lately. */
  sweep(): Promise<void>;
  dispose(): void;
}

/** Sessions with records younger than this are never treated as deleted. */
export const RECENT_SESSION_MS = 24 * 60 * 60 * 1000;

/** Marks the last sweep of every store (its modification time), shared by the windows. */
const SWEEP_MARKER = ".last-sweep";

/** Store folders are named by `cwdHash`. */
const STORE_NAME = /^[0-9a-f]{16}$/;

/** Stable short name of a working directory. */
export function cwdHash(cwd: string): string {
  return createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16);
}

/**
 * Checkpoints can hold any file the agent changed (`.env` included). Everything the store writes is created private
 * (folders 0700, files 0600); this fixes the stores of every folder written by earlier versions.
 */
export async function restrictCheckpointPermissions(storageDir: string, logger: Logger): Promise<void> {
  const root = path.join(storageDir, CHECKPOINT_LAYOUT.rootDir);
  await makePrivate(root);
  const names = await fs.readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    const dir = path.join(root, name);
    const stat = await fs.lstat(dir).catch(() => undefined);
    if (!stat?.isDirectory()) continue;
    await new DiskCheckpointStore({ dir, logger }).restrictPermissions();
  }
}

export function createCheckpointService(options: CheckpointServiceOptions): CheckpointServiceHandle {
  const stores = new Map<string, DiskCheckpointStore>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const gcDelay = options.gcDelayMs ?? 30_000;
  const gcInterval = options.gcIntervalMs ?? 6 * 60 * 60 * 1000;
  const sweepInterval = options.sweepIntervalMs ?? 24 * 60 * 60 * 1000;
  const root = path.join(options.storageDir, CHECKPOINT_LAYOUT.rootDir);
  const dirFor = (cwd: string) => path.join(root, cwdHash(cwd));
  const limits = () => ({
    maxAgeDays: options.maxAgeDays ?? CHECKPOINT_LIMITS.maxAgeDays,
    maxTotalBytes: options.maxTotalBytes ?? CHECKPOINT_LIMITS.maxTotalBytes,
  });
  const later = (task: () => Promise<void>, delay: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      void task().catch((error: unknown) => options.logger.warn("checkpoint garbage collection failed", error));
    }, delay);
    timer.unref?.();
    timers.add(timer);
  };
  void restrictCheckpointPermissions(options.storageDir, options.logger).catch((error: unknown) =>
    options.logger.warn("making the checkpoints private failed", error),
  );

  const collect = async (cwd: string, store: DiskCheckpointStore) => {
    const found = await options.liveSessionIds?.(cwd).catch(() => undefined);
    let live: Set<string> | undefined;
    if (found) {
      live = new Set(found);
      const recent = (options.now ?? Date.now)() - RECENT_SESSION_MS;
      for (const record of await store.records()) if (record.ts >= recent) live.add(record.sessionId);
    }
    await store.gc({ ...limits(), ...(live ? { liveSessionIds: live } : {}) });
  };

  /** Collects a store in use now, and again every `gcInterval` while the window lives. */
  const collectNowAndLater = async (cwd: string, store: DiskCheckpointStore) => {
    try {
      await collect(cwd, store);
    } finally {
      if (stores.get(store.dir) === store) later(() => collectNowAndLater(cwd, store), gcInterval);
    }
  };

  const sweep = async () => {
    const marker = path.join(root, SWEEP_MARKER);
    const last = await fs.stat(marker).then(
      (stat) => stat.mtimeMs,
      () => 0,
    );
    if (Date.now() - last < sweepInterval) return;
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.writeFile(marker, "", { mode: 0o600 });
    const names = await fs.readdir(root).catch(() => [] as string[]);
    for (const name of names) {
      const dir = path.join(root, name);
      if (!STORE_NAME.test(name) || stores.has(dir)) continue;
      const stat = await fs.lstat(dir).catch(() => undefined);
      if (!stat?.isDirectory()) continue;
      const store = new DiskCheckpointStore({
        dir,
        logger: options.logger,
        ...(options.now ? { now: options.now } : {}),
      });
      await store
        .gc(limits())
        .catch((error: unknown) => options.logger.warn(`collecting checkpoints in ${name}`, error));
    }
  };
  if (gcDelay >= 0) later(sweep, gcDelay);

  return {
    dirFor,
    sweep,
    forCwd(cwd: string): DiskCheckpointStore {
      const dir = dirFor(cwd);
      const known = stores.get(dir);
      if (known) return known;
      const store = new DiskCheckpointStore({
        dir,
        logger: options.logger,
        ...(options.now ? { now: options.now } : {}),
      });
      stores.set(dir, store);
      if (gcDelay >= 0) later(() => collectNowAndLater(cwd, store), gcDelay);
      return store;
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      stores.clear();
    },
  };
}
