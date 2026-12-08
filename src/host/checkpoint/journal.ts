// The append-only journal file (`journal.jsonl`). Several chats, and VS Code windows on the same folder, append
// to one file: reads pick up only the bytes added since the last read, and a rewrite by garbage collection
// (a different inode or a shorter file) makes the next read start over.

import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { type JournalRecord, parseJournal, serializeJournalRecord } from "@shared/checkpoint";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, syncFolder } from "./files";

export interface JournalRead {
  /** Records found in the new bytes (all records when `reset`). */
  records: JournalRecord[];
  /** The file was replaced or truncated: `records` is the whole journal, not an addition. */
  reset: boolean;
  /** Lines that were not valid records (a crash can leave a torn line). */
  skipped: number;
}

export class JournalFile {
  private offset = 0;
  private ino: number | undefined;
  /** Bytes of a last line that has no newline yet (another process is writing it). */
  private tail = Buffer.alloc(0);

  constructor(readonly file: string) {}

  async readNew(): Promise<JournalRead> {
    let stat: { size: number; ino: number };
    try {
      stat = await fs.stat(this.file);
    } catch {
      const reset = this.offset > 0 || this.ino !== undefined;
      this.offset = 0;
      this.ino = undefined;
      this.tail = Buffer.alloc(0);
      return { records: [], reset, skipped: 0 };
    }
    let reset = false;
    if (this.ino !== stat.ino || stat.size < this.offset) {
      reset = this.ino !== undefined || this.offset > 0;
      this.offset = 0;
      this.tail = Buffer.alloc(0);
      this.ino = stat.ino;
    }
    if (stat.size === this.offset) return { records: [], reset, skipped: 0 };

    const handle = await fs.open(this.file, "r");
    let chunk: Buffer;
    try {
      const length = stat.size - this.offset;
      chunk = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(chunk, read, length - read, this.offset + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      chunk = chunk.subarray(0, read);
    } finally {
      await handle.close();
    }
    this.offset += chunk.length;
    const data = Buffer.concat([this.tail, chunk]);
    const lastNewline = data.lastIndexOf(0x0a);
    const complete = lastNewline === -1 ? Buffer.alloc(0) : data.subarray(0, lastNewline + 1);
    this.tail = Buffer.from(lastNewline === -1 ? data : data.subarray(lastNewline + 1));
    const parsed = parseJournal(complete.toString("utf8"));
    return { records: parsed.records, reset, skipped: parsed.skipped };
  }

  async append(records: readonly JournalRecord[]): Promise<void> {
    if (records.length === 0) return;
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: PRIVATE_DIR_MODE });
    // A torn last line (a crash in another writer) would swallow our first record: start on a new line.
    const prefix = this.tail.length > 0 ? "\n" : "";
    // Flushed to disk before this resolves: a rewind journals its intent before it writes any file.
    const handle = await fs.open(this.file, "a", PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(prefix + records.map(serializeJournalRecord).join(""), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Replaces the whole journal (garbage collection). */
  async rewrite(records: readonly JournalRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: PRIVATE_DIR_MODE });
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const handle = await fs.open(temp, "wx", PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(records.map(serializeJournalRecord).join(""), "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    await handle.close();
    await fs.rename(temp, this.file);
    await syncFolder(path.dirname(this.file));
    this.offset = 0;
    this.ino = undefined;
    this.tail = Buffer.alloc(0);
  }
}
