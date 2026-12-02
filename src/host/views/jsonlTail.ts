// Incremental reading of an append-only JSONL file (Pi's session files, core.md §9.1).
//
// A cursor remembers how far a file was read (up to the last complete line), the file's size and mtime, and a
// few bytes at the start and just before the cursor. The next read:
//   - does nothing when `(mtime, size)` did not change;
//   - reads only the appended bytes when the file grew and the remembered bytes are still there;
//   - reads the whole file again otherwise (Pi rewrote it, for example when it migrated an old version).
// A rewrite that grows the file and keeps both remembered byte ranges is not noticed; Pi does not do that (it
// only appends, and its rewrites change the header line).
// A last line without its LF is not consumed: it is read again, complete, next time. Lines that are not JSON
// are skipped, as Pi does. Never writes anything. No `vscode` import.

import fs from "node:fs/promises";
import { JsonlDecoder } from "@shared/protocol/jsonl";

export interface FileCursor {
  size: number;
  mtimeMs: number;
  /** Bytes consumed: everything up to and including the last LF that was read. */
  offset: number;
  /** Hex of the first bytes of the file (never past `offset`). */
  head: string;
  /** Hex of the bytes just before `offset`. */
  tail: string;
}

export interface ReadOutcome {
  cursor: FileCursor;
  /** Nothing changed since `previous`: no record was delivered. */
  unchanged: boolean;
  /** The file was read from the beginning (first read, or it was rewritten): the caller must start over. */
  reset: boolean;
  /** Complete lines that were not valid JSON (or were too large) and were skipped. */
  skipped: number;
}

const HEAD_BYTES = 64;
const TAIL_BYTES = 64;
const CHUNK_BYTES = 1024 * 1024;
/** One record larger than this is skipped (base64 images are large, but not this large). */
export const MAX_RECORD_BYTES = 64 * 1024 * 1024;

async function readHex(handle: fs.FileHandle, position: number, length: number): Promise<string> {
  if (length <= 0) return "";
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead).toString("hex");
}

export interface ReadCallbacks {
  /** Called before the first record when the file is read from the beginning: drop what was built so far. */
  onReset?(): void;
  /** Called for each complete, valid line, in order. */
  onRecord(value: unknown): void;
}

/**
 * Reads what was appended to `file` since `previous` and delivers each complete line, in order.
 * Resolves undefined when the file does not exist (any longer). Other I/O errors reject.
 */
export async function readAppended(
  file: string,
  previous: FileCursor | undefined,
  callbacks: ReadCallbacks,
): Promise<ReadOutcome | undefined> {
  const { onRecord } = callbacks;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      return { cursor: previous, unchanged: true, reset: false, skipped: 0 };
    }
    let start = 0;
    // Appending always grows the file. The same size with another mtime is an in-place rewrite: read it all.
    if (previous && previous.offset > 0 && stat.size > previous.size) {
      const headOk = (await readHex(handle, 0, previous.head.length / 2)) === previous.head;
      const tailLength = previous.tail.length / 2;
      const tailOk = headOk && (await readHex(handle, previous.offset - tailLength, tailLength)) === previous.tail;
      if (tailOk) start = previous.offset;
    }
    if (start === 0) callbacks.onReset?.();

    const decoder = new JsonlDecoder({ maxRecordBytes: MAX_RECORD_BYTES });
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, stat.size - start)));
    let position = start;
    let skipped = 0;
    while (position < stat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
      // The decoder copies what it keeps, so the buffer can be reused.
      for (const item of decoder.push(buffer.subarray(0, bytesRead))) {
        if (item.kind === "record") onRecord(item.value);
        else skipped++;
      }
    }
    const offset = position - decoder.bufferedBytes;
    const cursor: FileCursor = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset,
      head: await readHex(handle, 0, Math.min(HEAD_BYTES, offset)),
      tail: await readHex(handle, Math.max(0, offset - TAIL_BYTES), Math.min(TAIL_BYTES, offset)),
    };
    return { cursor, unchanged: false, reset: start === 0, skipped };
  } finally {
    await handle.close();
  }
}

export function isMissing(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
