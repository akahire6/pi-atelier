// Checkpoint journal contract.
//
// Before an approved `edit` / `write` runs, the host stores the file's previous content as a blob and
// appends a record to a per-workspace journal. The working tree is one physical resource shared by
// every session and every branch of a session tree, so the journal is kept outside Pi's session files
// and is ordered by physical time (`seq`). Records are tied back to the session tree through
// `(sessionId, toolCallId)` and, when known, the user message that started the turn.
//
// Layout under the extension's global storage:
//   checkpoints/<cwdHash>/journal.jsonl          one JSON record per line, append-only
//   checkpoints/<cwdHash>/blobs/<aa>/<sha256>.gz previous file contents, gzip, named by SHA-256
//
// Shell commands and other tools can change files without passing through the journal. Those turns
// get an `untracked` marker so the UI can say that a rewind may be incomplete.

import type { EntryId, ToolCallId } from "@shared/protocol/common";

/** Lower-case hex SHA-256 of a file's bytes. */
export type BlobHash = string;

const BLOB_HASH = /^[0-9a-f]{64}$/;

export function isBlobHash(value: unknown): value is BlobHash {
  return typeof value === "string" && BLOB_HASH.test(value);
}

export const CHECKPOINT_LAYOUT = {
  rootDir: "checkpoints",
  journalFile: "journal.jsonl",
  blobDir: "blobs",
  blobExtension: ".gz",
} as const;

/** Path of a blob relative to the workspace's checkpoint directory. */
export function blobRelativePath(hash: BlobHash): string {
  return `${CHECKPOINT_LAYOUT.blobDir}/${hash.slice(0, 2)}/${hash}${CHECKPOINT_LAYOUT.blobExtension}`;
}

export const CHECKPOINT_LIMITS = {
  /** Larger files are not snapshotted; the change is recorded as untracked instead. */
  maxFileBytes: 5 * 1024 * 1024,
  /** Default cap for all blobs of one workspace. Oldest records are dropped first. */
  maxTotalBytes: 200 * 1024 * 1024,
  /** Default retention. */
  maxAgeDays: 30,
} as const;

interface JournalBase {
  /** Physical order within the workspace journal. Strictly increasing. */
  seq: number;
  /** Epoch milliseconds when the record was written. */
  ts: number;
  sessionId: string;
  /** The tool call that made the change. Restore records use `restoreToolCallId()`. */
  toolCallId: ToolCallId;
  /** Entry id of the user message that started the turn, once it is known. */
  userEntryId?: EntryId;
}

/** One file changed through the journal. */
export interface FileChangeRecord extends JournalBase {
  /** `edit` / `write`: the agent changed the file. `restore`: a rewind put older content back. */
  kind: "edit" | "write" | "restore";
  /** Absolute, normalized path (forward slashes). */
  path: string;
  /** Blob with the content before the change, or null when the file did not exist. */
  pre: BlobHash | null;
  /** Hash of the content after the change, or null when the change removed the file. */
  postHash: BlobHash | null;
  /**
   * Where `path` really led when the change was recorded (links resolved). A rewind writes only while it still
   * leads there: a folder replaced by a link since (`git pull`) must not take the old content elsewhere (security
   * audit 2026-12-03, B-8). Missing in records made before it existed.
   */
  real?: string;
}

/** Something changed (or may have changed) files without a snapshot. */
export interface UntrackedRecord extends JournalBase {
  kind: "untracked";
  /** Why there is no snapshot. */
  cause: "shell" | "tool" | "tooLarge" | "binary";
  /** Tool that ran (`bash`, an MCP tool name, …). */
  tool: string;
  /** The file, when the cause concerns a single known file. */
  path?: string;
}

export type JournalRecord = FileChangeRecord | UntrackedRecord;

export function isFileChange(record: JournalRecord): record is FileChangeRecord {
  return record.kind !== "untracked";
}

/** Synthetic tool call id for the records written by one rewind. */
export function restoreToolCallId(restoreId: string): ToolCallId {
  return `restore:${restoreId}`;
}

function isHashOrNull(value: unknown): value is BlobHash | null {
  return value === null || isBlobHash(value);
}

export function isJournalRecord(value: unknown): value is JournalRecord {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (typeof r.seq !== "number" || !Number.isInteger(r.seq) || r.seq < 0) return false;
  if (typeof r.ts !== "number" || typeof r.sessionId !== "string" || typeof r.toolCallId !== "string") return false;
  if (r.userEntryId !== undefined && typeof r.userEntryId !== "string") return false;
  if (r.kind === "untracked") {
    const causes = ["shell", "tool", "tooLarge", "binary"];
    return typeof r.tool === "string" && typeof r.cause === "string" && causes.includes(r.cause);
  }
  if (r.kind === "edit" || r.kind === "write" || r.kind === "restore") {
    return typeof r.path === "string" && r.path !== "" && isHashOrNull(r.pre) && isHashOrNull(r.postHash);
  }
  return false;
}

/** One journal line, including the trailing newline. */
export function serializeJournalRecord(record: JournalRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/**
 * Parses journal text. Lines that are not valid records are skipped and counted: a crash can leave
 * a truncated last line, and that must not make older checkpoints unreadable.
 */
export function parseJournal(text: string): { records: JournalRecord[]; skipped: number } {
  const records: JournalRecord[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isJournalRecord(value)) records.push(value);
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { records: sortBySeq(records), skipped };
}

function sortBySeq<T extends JournalRecord>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => a.seq - b.seq);
}

export function nextSeq(journal: readonly JournalRecord[]): number {
  let max = -1;
  for (const record of journal) if (record.seq > max) max = record.seq;
  return max + 1;
}

/** Records written during one turn, in physical order. */
export function recordsForTurn(
  journal: readonly JournalRecord[],
  sessionId: string,
  userEntryId: EntryId,
): JournalRecord[] {
  return sortBySeq(journal.filter((r) => r.sessionId === sessionId && r.userEntryId === userEntryId));
}

/** True when the turn ran something whose file changes were not snapshotted (a rewind may be incomplete). */
export function turnHasUntrackedChanges(
  journal: readonly JournalRecord[],
  sessionId: string,
  userEntryId: EntryId,
): boolean {
  return journal.some((r) => r.kind === "untracked" && r.sessionId === sessionId && r.userEntryId === userEntryId);
}

// ---------------------------------------------------------------------------------------------
// Restore planning
// ---------------------------------------------------------------------------------------------

/**
 * Where to rewind to: the state just before the first matching record. Resolution order:
 * `fromSeq`, then the first record of `(sessionId, userEntryId)`, then the first record of the
 * session written at or after `fromTs` (for a user message whose own turn changed nothing).
 */
export interface RestoreTarget {
  sessionId: string;
  fromSeq?: number;
  userEntryId?: EntryId;
  /** Epoch milliseconds, e.g. the timestamp of the user message entry. */
  fromTs?: number;
}

export interface RestoreOptions {
  /**
   * `session` (default): undo only the changes this session made after the target. Changes other
   * sessions made to the same files are reported in `otherSessions` so the user can be warned.
   * `workspace`: undo every journaled change after the target, whichever session made it.
   */
  scope?: "session" | "workspace";
  /**
   * The key two record paths are compared by. On a file system that ignores case (macOS and Windows by default),
   * `/w/A.txt` and `/w/a.txt` are one file and must be one step. Default: the path itself.
   */
  pathKey?: (path: string) => string;
}

export interface RestoreStep {
  path: string;
  /** Blob to write back, or null to delete the file (it did not exist at the target). */
  restoreTo: BlobHash | null;
  /**
   * What the file should contain right now if nothing outside the journal touched it: the `postHash`
   * of the latest record for this path (null: the file should be absent). A different current hash
   * is a conflict the user must confirm.
   */
  expectedCurrentHash: BlobHash | null;
  /** `seq` of the records this step undoes, newest first. */
  undoes: number[];
  /** `FileChangeRecord.real` of the newest record this step undoes, when it has one. */
  real?: string;
  /** Other sessions that also changed this file after the target (their work is overwritten too). */
  otherSessions: string[];
}

export interface RestorePlan {
  /** First record that is undone, or null when there is nothing to do. */
  fromSeq: number | null;
  /** One step per file, most recently changed file first. Files already at the target are omitted. */
  steps: RestoreStep[];
  /** Markers in range: changes that cannot be undone from the journal. */
  untracked: UntrackedRecord[];
}

export function resolveRestoreStart(journal: readonly JournalRecord[], target: RestoreTarget): number | undefined {
  if (target.fromSeq !== undefined) return target.fromSeq;
  const sorted = sortBySeq(journal.filter((r) => r.sessionId === target.sessionId));
  if (target.userEntryId !== undefined) {
    const first = sorted.find((r) => r.userEntryId === target.userEntryId);
    if (first) return first.seq;
  }
  const fromTs = target.fromTs;
  if (fromTs !== undefined) {
    const first = sorted.find((r) => r.ts >= fromTs);
    if (first) return first.seq;
  }
  return undefined;
}

/**
 * Computes how to put the working tree back to the state before `target`.
 *
 * Records at or after the target are walked newest to oldest. For each file the content to restore
 * is the `pre` of its oldest record in range (what the file held just before the first change being
 * undone); the content expected on disk now is the `postHash` of its newest record in the whole
 * journal. A rewind is itself journaled as `restore` records (see `buildRestoreRecords`), so undoing
 * a rewind is just another `planRestore` starting at its first record.
 */
export function planRestore(
  journal: readonly JournalRecord[],
  target: RestoreTarget,
  options: RestoreOptions = {},
): RestorePlan {
  const scope = options.scope ?? "session";
  const fromSeq = resolveRestoreStart(journal, target);
  if (fromSeq === undefined) return { fromSeq: null, steps: [], untracked: [] };

  const inRange = sortBySeq(journal.filter((r) => r.seq >= fromSeq));
  const inScope = (r: JournalRecord) => scope === "workspace" || r.sessionId === target.sessionId;
  const keyOf = options.pathKey ?? ((path: string) => path);

  // What each file should hold right now: the result of its newest record, whoever wrote it. That
  // record is always in range when the file has any in-scope record in range.
  const newestPost = new Map<string, BlobHash | null>();
  for (const record of inRange) if (isFileChange(record)) newestPost.set(keyOf(record.path), record.postHash);

  const steps = new Map<string, RestoreStep>();
  const untracked: UntrackedRecord[] = [];
  for (let i = inRange.length - 1; i >= 0; i--) {
    const record = inRange[i];
    if (record === undefined || !inScope(record)) continue;
    if (!isFileChange(record)) {
      untracked.unshift(record);
      continue;
    }
    const key = keyOf(record.path);
    const step = steps.get(key);
    if (step === undefined) {
      steps.set(key, {
        path: record.path,
        restoreTo: record.pre,
        expectedCurrentHash: newestPost.get(key) ?? null,
        undoes: [record.seq],
        otherSessions: [],
        ...(record.real !== undefined ? { real: record.real } : {}),
      });
    } else {
      step.restoreTo = record.pre; // an older record: its `pre` is the state closer to the target
      step.undoes.push(record.seq);
    }
  }

  // Other sessions' changes to the same files after the target are overwritten too: list them.
  for (const record of inRange) {
    if (!isFileChange(record) || inScope(record)) continue;
    const step = steps.get(keyOf(record.path));
    if (step !== undefined && !step.otherSessions.includes(record.sessionId)) step.otherSessions.push(record.sessionId);
  }

  const result = [...steps.values()].filter((step) => step.restoreTo !== step.expectedCurrentHash);
  if (result.length === 0 && untracked.length === 0) return { fromSeq: null, steps: [], untracked: [] };
  return { fromSeq, steps: result, untracked };
}

// ---------------------------------------------------------------------------------------------
// Conflicts and journaling a restore
// ---------------------------------------------------------------------------------------------

/** Current content hash per path; null means the file does not exist. Paths not present are unknown. */
export type CurrentHashes = ReadonlyMap<string, BlobHash | null>;

export interface RestoreConflict {
  path: string;
  expected: BlobHash | null;
  /** Undefined when the current state could not be determined. */
  actual: BlobHash | null | undefined;
  /**
   * modified — content differs from what the journal expects;
   * missing — the file was deleted outside the journal;
   * unexpected — a file exists where none is expected;
   * unknown — the current state was not provided.
   */
  kind: "modified" | "missing" | "unexpected" | "unknown";
}

/**
 * Compares the working tree with what the journal expects. Each conflict means the file was changed
 * outside the journal (by the user, a shell command, another tool) and the user must confirm before
 * it is overwritten. A file that already has the content being restored is not a conflict.
 */
export function detectConflicts(plan: RestorePlan, current: CurrentHashes): RestoreConflict[] {
  const conflicts: RestoreConflict[] = [];
  for (const step of plan.steps) {
    if (!current.has(step.path)) {
      conflicts.push({ path: step.path, expected: step.expectedCurrentHash, actual: undefined, kind: "unknown" });
      continue;
    }
    const actual = current.get(step.path) ?? null;
    if (actual === step.expectedCurrentHash || actual === step.restoreTo) continue;
    const kind = actual === null ? "missing" : step.expectedCurrentHash === null ? "unexpected" : "modified";
    conflicts.push({ path: step.path, expected: step.expectedCurrentHash, actual, kind });
  }
  return conflicts;
}

export interface RestoreRecordContext {
  /** `nextSeq(journal)` at the time of writing. */
  startSeq: number;
  ts: number;
  /** Session that asked for the rewind. */
  sessionId: string;
  /** Unique id of this rewind. */
  restoreId: string;
  userEntryId?: EntryId;
  /**
   * Content of each file just before it is overwritten. The host must have stored these as blobs
   * (they become `pre`, which is what makes the rewind itself undoable).
   */
  current: CurrentHashes;
}

/**
 * The journal records for carrying out a plan, one per file that actually changes, in plan order.
 * Steps whose file already holds the restored content are skipped.
 */
export function buildRestoreRecords(plan: RestorePlan, ctx: RestoreRecordContext): FileChangeRecord[] {
  const records: FileChangeRecord[] = [];
  let seq = ctx.startSeq;
  for (const step of plan.steps) {
    const before = ctx.current.has(step.path) ? (ctx.current.get(step.path) ?? null) : step.expectedCurrentHash;
    if (before === step.restoreTo) continue;
    const record: FileChangeRecord = {
      seq: seq++,
      ts: ctx.ts,
      sessionId: ctx.sessionId,
      toolCallId: restoreToolCallId(ctx.restoreId),
      kind: "restore",
      path: step.path,
      pre: before,
      postHash: step.restoreTo,
    };
    if (ctx.userEntryId !== undefined) record.userEntryId = ctx.userEntryId;
    records.push(record);
  }
  return records;
}

// ---------------------------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------------------------

/** Blobs still needed by the given records. */
export function referencedBlobs(records: readonly JournalRecord[]): Set<BlobHash> {
  const blobs = new Set<BlobHash>();
  for (const record of records) if (isFileChange(record) && record.pre !== null) blobs.add(record.pre);
  return blobs;
}

export interface GcOptions {
  /** Epoch milliseconds. */
  now: number;
  /** Defaults to `CHECKPOINT_LIMITS.maxAgeDays`. */
  maxAgeDays?: number;
  /** Defaults to `CHECKPOINT_LIMITS.maxTotalBytes`. Only applied when `blobSizes` is given. */
  maxTotalBytes?: number;
  /** Stored (compressed) size of each blob. */
  blobSizes?: ReadonlyMap<BlobHash, number>;
  /** Sessions that still exist. Records of any other session are dropped. Omit to keep all sessions. */
  liveSessionIds?: ReadonlySet<string>;
}

export interface GcPlan {
  keep: JournalRecord[];
  drop: JournalRecord[];
  /** Blobs referenced by `keep`; every other blob file can be deleted. */
  liveBlobs: Set<BlobHash>;
}

/**
 * Chooses what to forget: records past the retention age, records of sessions that no longer
 * exist, then the oldest records until the blobs fit the size cap. Dropping old records only
 * shortens how far back a rewind can go; it never changes the meaning of the records that remain.
 */
export function planGc(journal: readonly JournalRecord[], options: GcOptions): GcPlan {
  const maxAgeMs = (options.maxAgeDays ?? CHECKPOINT_LIMITS.maxAgeDays) * 24 * 60 * 60 * 1000;
  const keep: JournalRecord[] = [];
  const drop: JournalRecord[] = [];
  for (const record of sortBySeq(journal)) {
    const expired = options.now - record.ts > maxAgeMs;
    const orphaned = options.liveSessionIds !== undefined && !options.liveSessionIds.has(record.sessionId);
    (expired || orphaned ? drop : keep).push(record);
  }

  const sizes = options.blobSizes;
  if (sizes !== undefined) {
    const cap = options.maxTotalBytes ?? CHECKPOINT_LIMITS.maxTotalBytes;
    const total = (records: readonly JournalRecord[]) => {
      let sum = 0;
      for (const hash of referencedBlobs(records)) sum += sizes.get(hash) ?? 0;
      return sum;
    };
    while (keep.length > 0 && total(keep) > cap) {
      const oldest = keep.shift();
      if (oldest !== undefined) drop.push(oldest);
    }
  }
  return { keep, drop, liveBlobs: referencedBlobs(keep) };
}
