// The checkpoint store of an incognito chat (core.md §9.6): records and blobs live in memory only and go away with
// the chat. Nothing is shared with other chats, so their rewinds never see this chat's changes (and the reverse);
// a file both changed is still caught by the hash check before a restore.

import { type BlobHash, isJournalRecord, type JournalRecord, nextSeq } from "@shared/checkpoint";
import type { CheckpointService, CheckpointStore, Logger, Unsubscribe } from "../ports";
import { sha256 } from "./files";

/** Default cap for the blobs of one incognito chat. */
export const MEMORY_CHECKPOINT_MAX_BYTES = 100 * 1024 * 1024;

export class MemoryCheckpointStore implements CheckpointStore {
  private records_: JournalRecord[] = [];
  private readonly blobs = new Map<BlobHash, Uint8Array>();
  private bytes = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: { logger: Logger; maxBytes?: number } = { logger: silent() }) {}

  /** Bytes held by the blobs. */
  get size(): number {
    return this.bytes;
  }

  cachedRecords(): readonly JournalRecord[] {
    return this.records_;
  }

  records(): Promise<readonly JournalRecord[]> {
    return this.serial(async () => this.records_);
  }

  /**
   * Keeps a copy of the bytes. Over the cap it throws: the recorder then records the change as untracked (it cannot
   * be rewound), as it does for a file it could not save.
   */
  async saveBlob(data: Uint8Array): Promise<BlobHash> {
    const hash = sha256(data);
    if (this.blobs.has(hash)) return hash;
    const max = this.options.maxBytes ?? MEMORY_CHECKPOINT_MAX_BYTES;
    if (this.bytes + data.byteLength > max) {
      throw new Error(`the incognito checkpoint memory is full (${max} bytes)`);
    }
    this.blobs.set(hash, Uint8Array.from(data));
    this.bytes += data.byteLength;
    return hash;
  }

  async readBlob(hash: BlobHash): Promise<Uint8Array | undefined> {
    const data = this.blobs.get(hash);
    return data ? Uint8Array.from(data) : undefined;
  }

  append(build: (startSeq: number) => JournalRecord[]): Promise<JournalRecord[]> {
    return this.serial(async () => {
      const records = build(nextSeq(this.records_));
      for (const record of records) {
        if (!isJournalRecord(record)) throw new Error("not a valid journal record");
      }
      if (records.length === 0) return [];
      this.records_ = [...this.records_, ...records].sort((a, b) => a.seq - b.seq);
      this.notify();
      return records;
    });
  }

  onDidChange(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Forgets everything (the chat is gone). */
  clear(): void {
    this.records_ = [];
    this.blobs.clear();
    this.bytes = 0;
    this.listeners.clear();
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.options.logger.error("checkpoint listener failed", error);
      }
    }
  }
}

/** A checkpoint service with one memory store, whatever the folder (one incognito chat has one folder). */
export function memoryCheckpointService(store: MemoryCheckpointStore): CheckpointService {
  return { forCwd: () => store };
}

function silent(): Logger {
  const nothing = () => {};
  return { debug: nothing, info: nothing, warn: nothing, error: nothing };
}
