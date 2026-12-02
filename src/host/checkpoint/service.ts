// One store per working directory under `<globalStorage>/checkpoints/<cwdHash>/`, shared by every chat in it.
// The first use of a store schedules garbage collection (age, size cap, and sessions that no longer exist when
// the caller can tell).

import { createHash } from "node:crypto";
import path from "node:path";
import { CHECKPOINT_LAYOUT, CHECKPOINT_LIMITS } from "@shared/checkpoint";
import type { CheckpointService, Logger } from "../ports";
import { DiskCheckpointStore } from "./store";

export interface CheckpointServiceOptions {
  /** The extension's global storage folder (`context.globalStorageUri.fsPath`). */
  storageDir: string;
  logger: Logger;
  now?(): number;
  /** Delay before the first collection of a store. Default 30 s; negative disables collection. */
  gcDelayMs?: number;
  maxTotalBytes?: number;
  maxAgeDays?: number;
  /** Ids of the Pi sessions that still exist for a folder; undefined when unknown (records of every session kept). */
  liveSessionIds?(cwd: string): Promise<ReadonlySet<string> | undefined>;
}

export interface CheckpointServiceHandle extends CheckpointService {
  forCwd(cwd: string): DiskCheckpointStore;
  /** Where the store of a folder lives. */
  dirFor(cwd: string): string;
  dispose(): void;
}

/** Stable short name of a working directory. */
export function cwdHash(cwd: string): string {
  return createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16);
}

export function createCheckpointService(options: CheckpointServiceOptions): CheckpointServiceHandle {
  const stores = new Map<string, DiskCheckpointStore>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const gcDelay = options.gcDelayMs ?? 30_000;
  const dirFor = (cwd: string) => path.join(options.storageDir, CHECKPOINT_LAYOUT.rootDir, cwdHash(cwd));

  const collect = async (cwd: string, store: DiskCheckpointStore) => {
    const live = await options.liveSessionIds?.(cwd).catch(() => undefined);
    await store.gc({
      maxAgeDays: options.maxAgeDays ?? CHECKPOINT_LIMITS.maxAgeDays,
      maxTotalBytes: options.maxTotalBytes ?? CHECKPOINT_LIMITS.maxTotalBytes,
      ...(live ? { liveSessionIds: live } : {}),
    });
  };

  return {
    dirFor,
    forCwd(cwd: string): DiskCheckpointStore {
      const dir = dirFor(cwd);
      let store = stores.get(dir);
      if (store) return store;
      store = new DiskCheckpointStore({
        dir,
        logger: options.logger,
        ...(options.now ? { now: options.now } : {}),
      });
      stores.set(dir, store);
      if (gcDelay >= 0) {
        const created = store;
        const timer = setTimeout(() => {
          timers.delete(timer);
          void collect(cwd, created).catch((error: unknown) =>
            options.logger.warn("checkpoint garbage collection failed", error),
          );
        }, gcDelay);
        timer.unref?.();
        timers.add(timer);
      }
      return store;
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      stores.clear();
    },
  };
}
