// Strict JSONL framing for Pi's RPC stream and session files.
//
// Pi writes one JSON object per record, terminated by LF. Records must be split on LF only:
// U+2028 and U+2029 are legal inside JSON strings and are NOT record boundaries, which is why
// Node's `readline` cannot be used (docs/rpc.md, "Framing"). A CR before the LF is tolerated.
//
// The decoder works on bytes. The LF byte (0x0A) never occurs inside a multi-byte UTF-8 sequence,
// so splitting bytes on 0x0A and decoding whole records is safe even when a chunk boundary falls
// in the middle of a character.

/**
 * Default cap for one record. Pi can legitimately emit very large records (`get_entries` of a session with many
 * base64 images), but parsing one costs several times its size in memory, in an extension host shared with every
 * other extension.
 */
export const DEFAULT_MAX_RECORD_BYTES = 128 * 1024 * 1024;

/** How much of an oversized record is kept to tell what it was (`overflow.head`). */
const OVERFLOW_HEAD_BYTES = 512;

const LF = 0x0a;
const CR = 0x0d;
const PREVIEW_CHARS = 200;
// The separators and their escapes are built from pieces so that this source file never contains a raw
// U+2028 / U+2029 character or its escape sequence (some tools rewrite those).
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const ESCAPED_LINE_SEPARATOR = "\\" + "u2028";
const ESCAPED_PARAGRAPH_SEPARATOR = "\\" + "u2029";

export type JsonlItem =
  /** One complete, successfully parsed record. `bytes` excludes the line terminator. */
  | { kind: "record"; value: unknown; bytes: number }
  /** A complete line that is not valid JSON. */
  | { kind: "invalid"; error: string; preview: string; bytes: number }
  /**
   * A record grew past `maxRecordBytes`. Emitted once, as soon as the limit is crossed, so the
   * caller can stop the producer. The rest of that record is discarded up to the next LF. `head`
   * is the start of the record (a few hundred bytes), enough to see which response it was.
   */
  | { kind: "overflow"; bytes: number; head: string };

export interface JsonlDecoderOptions {
  /** Maximum size of one record in bytes. Defaults to {@link DEFAULT_MAX_RECORD_BYTES}. */
  maxRecordBytes?: number;
}

/**
 * Incremental JSONL decoder. Feed it chunks as they arrive; it returns the records completed by
 * each chunk. It never throws on bad input: problems come back as `invalid` or `overflow` items.
 */
export class JsonlDecoder {
  private readonly maxRecordBytes: number;
  private readonly textDecoder = new TextDecoder("utf-8");
  private readonly textEncoder = new TextEncoder();
  /** Byte chunks of the record currently being assembled (no LF inside). */
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  /** True while discarding the tail of an oversized record. */
  private discarding = false;

  constructor(options: JsonlDecoderOptions = {}) {
    const max = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    this.maxRecordBytes = Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_MAX_RECORD_BYTES;
  }

  /** Bytes buffered for a record that has not been terminated yet. */
  get bufferedBytes(): number {
    return this.pendingBytes;
  }

  /** Adds a chunk and returns every item it completed, in order. */
  push(chunk: Uint8Array | string): JsonlItem[] {
    const bytes = typeof chunk === "string" ? this.textEncoder.encode(chunk) : chunk;
    const items: JsonlItem[] = [];
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(LF, start);
      if (lf === -1) {
        this.append(bytes.subarray(start), items);
        break;
      }
      this.append(bytes.subarray(start, lf), items);
      this.finishRecord(items);
      start = lf + 1;
    }
    return items;
  }

  /**
   * Signals end of input. A final record without a trailing LF is still parsed.
   * The decoder is reset and can be reused.
   */
  end(): JsonlItem[] {
    const items: JsonlItem[] = [];
    if (this.discarding || this.pendingBytes > 0) this.finishRecord(items);
    this.reset();
    return items;
  }

  /** Drops any partial record. */
  reset(): void {
    this.pending = [];
    this.pendingBytes = 0;
    this.discarding = false;
  }

  private append(segment: Uint8Array, items: JsonlItem[]): void {
    if (segment.length === 0 || this.discarding) return;
    if (this.pendingBytes + segment.length > this.maxRecordBytes) {
      items.push({ kind: "overflow", bytes: this.pendingBytes + segment.length, head: this.head(segment) });
      this.pending = [];
      this.pendingBytes = 0;
      this.discarding = true;
      return;
    }
    // Copy: the caller may reuse its buffer after push() returns.
    this.pending.push(segment.slice());
    this.pendingBytes += segment.length;
  }

  /** The first bytes of the record being assembled, followed by `segment`, as text. */
  private head(segment: Uint8Array): string {
    const out = new Uint8Array(OVERFLOW_HEAD_BYTES);
    let length = 0;
    for (const part of [...this.pending, segment]) {
      const take = Math.min(part.length, OVERFLOW_HEAD_BYTES - length);
      out.set(part.subarray(0, take), length);
      length += take;
      if (length === OVERFLOW_HEAD_BYTES) break;
    }
    return this.textDecoder.decode(out.subarray(0, length));
  }

  private finishRecord(items: JsonlItem[]): void {
    if (this.discarding) {
      this.discarding = false;
      return;
    }
    let line = this.takePending();
    if (line.length > 0 && line[line.length - 1] === CR) line = line.subarray(0, line.length - 1);
    if (line.length === 0) return;
    const text = this.textDecoder.decode(line);
    if (text.trim().length === 0) return;
    try {
      items.push({ kind: "record", value: JSON.parse(text) as unknown, bytes: line.length });
    } catch (err) {
      items.push({
        kind: "invalid",
        error: err instanceof Error ? err.message : String(err),
        preview: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text,
        bytes: line.length,
      });
    }
  }

  private takePending(): Uint8Array {
    const chunks = this.pending;
    const total = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0] as Uint8Array;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

/** Parses a complete JSONL text (for example a session file) in one call. */
export function parseJsonLines(text: string | Uint8Array, options: JsonlDecoderOptions = {}): JsonlItem[] {
  const decoder = new JsonlDecoder(options);
  const items = decoder.push(text);
  items.push(...decoder.end());
  return items;
}

/**
 * Serializes one record as a single LF-terminated line.
 * U+2028 / U+2029 are escaped so that a reader that (wrongly) treats them as line breaks still works.
 * Throws when the value has no JSON representation (`undefined`, a function, a symbol).
 */
export function encodeJsonLine(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("encodeJsonLine: value has no JSON representation");
  return `${json.split(LINE_SEPARATOR).join(ESCAPED_LINE_SEPARATOR).split(PARAGRAPH_SEPARATOR).join(ESCAPED_PARAGRAPH_SEPARATOR)}\n`;
}
