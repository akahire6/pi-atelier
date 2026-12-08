// The checkpoint store of one working directory: blobs plus the journal, with an in-memory copy of the records.
// Appends and garbage collection are serialized within the window, and run under a lock file shared with the other
// windows on the same folder (./lock); reads pick up what other chats and windows appended.

import path from "node:path";
import {
  type BlobHash,
  CHECKPOINT_LAYOUT,
  type GcOptions,
  isFileChange,
  isJournalRecord,
  type JournalRecord,
  nextSeq,
  planGc,
} from "@shared/checkpoint";
import type { CheckpointStore, Logger, Unsubscribe } from "../ports";
import { BlobStore } from "./blobs";
import { makePrivate } from "./files";
import { JournalFile } from "./journal";
import { type FileLockOptions, withFileLock } from "./lock";

/** The lock file next to the journal. */
const LOCK_FILE = "journal.lock";

/** Blobs younger than this are never collected: a chat may have saved one for a record it has not written yet. */
const BLOB_GRACE_MS = 60 * 60 * 1000;

export interface StoreOptions {
  /** `<globalStorage>/checkpoints/<cwdHash>`. */
  dir: string;
  logger: Logger;
  now?(): number;
  /** Timings of the lock shared with other windows (tests). */
  lock?: FileLockOptions;
}

export interface GcResult {
  droppedRecords: number;
  removedBlobs: number;
  keptBytes: number;
}

export class DiskCheckpointStore implements CheckpointStore {
  readonly blobs: BlobStore;
  /** `<globalStorage>/checkpoints/<cwdHash>`. */
  readonly dir: string;
  private readonly journal: JournalFile;
  private readonly logger: Logger;
  private readonly now: () => number;
  private records_: JournalRecord[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly lockOptions: FileLockOptions;

  constructor(options: StoreOptions) {
    this.dir = options.dir;
    this.lockOptions = {
      ...options.lock,
      onTimeout: () => options.logger.warn("the checkpoint journal stayed locked by another window; going ahead"),
    };
    this.blobs = new BlobStore(options.dir);
    this.journal = new JournalFile(path.join(options.dir, CHECKPOINT_LAYOUT.journalFile));
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  /**
   * Makes the store private to the user: folders 0700, journal and blobs 0600. New entries are created that way;
   * this fixes stores written by earlier versions (run once when the store is first used).
   */
  async restrictPermissions(): Promise<void> {
    await makePrivate(this.dir);
    await makePrivate(this.journal.file);
    await this.blobs.restrictPermissions();
  }

  /** Runs `task` after every earlier append, refresh and collection. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  /** Like `serial`, and holding the lock other windows on this folder respect. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.serial(() => withFileLock(path.join(this.dir, LOCK_FILE), task, this.lockOptions));
  }

  cachedRecords(): readonly JournalRecord[] {
    return this.records_;
  }

  records(): Promise<readonly JournalRecord[]> {
    return this.serial(async () => {
      await this.refresh();
      return this.records_;
    });
  }

  /** Reads what was appended since the last read. Notifies listeners when something changed. */
  private async refresh(): Promise<boolean> {
    let read: Awaited<ReturnType<JournalFile["readNew"]>>;
    try {
      read = await this.journal.readNew();
    } catch (error) {
      this.logger.warn("reading the checkpoint journal failed", error);
      return false;
    }
    if (read.skipped > 0) this.logger.warn(`checkpoint journal: ${read.skipped} unreadable line(s) skipped`);
    if (!read.reset && read.records.length === 0) return false;
    const merged = read.reset ? read.records : [...this.records_, ...read.records];
    this.records_ = merged.sort((a, b) => a.seq - b.seq);
    this.notify();
    return true;
  }

  saveBlob(data: Uint8Array): Promise<BlobHash> {
    return this.blobs.put(data);
  }

  readBlob(hash: BlobHash): Promise<Uint8Array | undefined> {
    return this.blobs.get(hash);
  }

  append(build: (startSeq: number) => JournalRecord[]): Promise<JournalRecord[]> {
    return this.exclusive(async () => {
      await this.refresh();
      const records = build(nextSeq(this.records_));
      for (const record of records) {
        if (!isJournalRecord(record)) throw new Error(`not a valid journal record: ${JSON.stringify(record)}`);
      }
      if (records.length === 0) return [];
      await this.journal.append(records);
      await this.refresh();
      return records;
    });
  }

  onDidChange(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.logger.error("checkpoint listener failed", error);
      }
    }
  }

  /**
   * Forgets old records (age, missing sessions, size cap: `planGc`) and deletes the blobs nothing refers to
   * any more. Both the previous and the resulting content of a change count as references, so finished edits
   * can still be shown as diffs.
   */
  gc(options: Omit<GcOptions, "now" | "blobSizes"> = {}): Promise<GcResult> {
    return this.exclusive(async () => {
      await this.refresh();
      const now = this.now();
      const stored = await this.blobs.list(now);
      const sizes = new Map<BlobHash, number>();
      for (const [hash, info] of stored) sizes.set(hash, info.bytes);
      const plan = planGc(this.records_, { ...options, now, blobSizes: sizes });
      if (plan.drop.length > 0) {
        await this.journal.rewrite(plan.keep);
        this.records_ = [];
        await this.refresh();
      }
      const live = new Set(plan.liveBlobs);
      for (const record of this.records_) {
        if (isFileChange(record) && record.postHash !== null) live.add(record.postHash);
      }
      let removed = 0;
      let keptBytes = 0;
      for (const [hash, info] of stored) {
        if (live.has(hash) || now - info.mtimeMs < BLOB_GRACE_MS) {
          keptBytes += info.bytes;
          continue;
        }
        await this.blobs.remove(hash).catch((error: unknown) => this.logger.warn("removing a blob failed", error));
        removed += 1;
      }
      if (plan.drop.length > 0 || removed > 0) {
        this.logger.info(`checkpoints: forgot ${plan.drop.length} record(s), removed ${removed} blob(s)`);
      }
      return { droppedRecords: plan.drop.length, removedBlobs: removed, keptBytes };
    });
  }
}
