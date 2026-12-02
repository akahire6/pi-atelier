// Rewinding files (docs/design/core.md §7.2–7.3).
//
// A rewind point is a user message, found in the journal by time: every record written at or after the message's
// timestamp is undone, newest first, whichever branch or chat wrote it (the working tree has one timeline). The
// plan is `planRestore` with workspace scope. When that would also undo what other chats (other Pi sessions in the
// folder) changed, the caller decides first: everything, only this chat's changes (`planRestore` with session
// scope), or nothing. Files whose current content is not what the journal expects are conflicts, and the caller
// decides whether to overwrite them, leave them alone, or cancel. The restore is itself journaled (`restore`
// records, with the overwritten content saved as blobs), so it can be undone the same way.

import {
  type BlobHash,
  buildRestoreRecords,
  detectConflicts,
  type FileChangeRecord,
  type JournalRecord,
  planRestore,
  type RestoreConflict,
  type RestorePlan,
  type RestoreStep,
} from "@shared/checkpoint";
import type { CheckpointVM } from "@shared/protocol/viewmodel";
import type { CheckpointStore, Logger, RewindConflictChoice, RewindScopeChoice } from "../ports";
import { type FileOps, type FileSnapshot, snapshotFile, snapshotHash } from "./files";

/** First record (lowest `seq`) written at or after `fromTs`. */
export function startSeqAt(records: readonly JournalRecord[], fromTs: number): number | undefined {
  let first: number | undefined;
  for (const record of records) {
    if (record.ts >= fromTs && (first === undefined || record.seq < first)) first = record.seq;
  }
  return first;
}

/**
 * What rewinding the working tree to `fromTs` would do: undo every chat's changes since then (`workspace`), or only
 * those of `sessionId` (`session`).
 */
export function planAt(
  records: readonly JournalRecord[],
  sessionId: string,
  fromTs: number,
  scope: "workspace" | "session" = "workspace",
): RestorePlan {
  const fromSeq = startSeqAt(records, fromTs);
  if (fromSeq === undefined) return { fromSeq: null, steps: [], untracked: [] };
  return planRestore(records, { sessionId, fromSeq }, { scope });
}

/** What other sessions changed that a plan would undo. */
export interface OtherSessionChanges {
  /** Absolute paths of the files with such changes, in plan order. */
  files: string[];
  /** The other sessions, in the order of their first change. */
  sessionIds: string[];
}

/** The changes of sessions other than `sessionId` among the records a plan undoes. */
export function otherSessionChanges(
  records: readonly JournalRecord[],
  plan: RestorePlan,
  sessionId: string,
): OtherSessionChanges {
  const bySeq = new Map(records.map((record) => [record.seq, record]));
  const files: string[] = [];
  const firstChange = new Map<string, number>();
  for (const step of plan.steps) {
    let other = false;
    for (const seq of step.undoes) {
      const owner = bySeq.get(seq)?.sessionId;
      if (owner === undefined || owner === sessionId) continue;
      other = true;
      firstChange.set(owner, Math.min(seq, firstChange.get(owner) ?? seq));
    }
    if (other) files.push(step.path);
  }
  const sessionIds = [...firstChange.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  return { files, sessionIds };
}

/** The checkpoint a user row offers: files a rewind would restore, and whether shell commands ran since. */
export function checkpointAt(records: readonly JournalRecord[], fromTs: number): CheckpointVM | undefined {
  const plan = planAt(records, "", fromTs);
  if (plan.fromSeq === null) return undefined;
  const vm: CheckpointVM = { id: `cp${plan.fromSeq}`, files: plan.steps.length };
  if (plan.untracked.length > 0) vm.incomplete = true;
  return vm;
}

export function sameCheckpoint(a: CheckpointVM | undefined, b: CheckpointVM | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.id === b.id && a.files === b.files && (a.incomplete ?? false) === (b.incomplete ?? false);
}

export interface RestoreDeps {
  store: CheckpointStore;
  fs: FileOps;
  logger: Logger;
  now(): number;
  newId(): string;
}

export interface RestoreRequest {
  /** The chat asking (recorded on the restore records). */
  sessionId: string;
  /** Timestamp of the user message to rewind to. */
  fromTs: number;
  /** Called when files changed outside the journal. Not called otherwise. */
  decide(conflicts: RestoreConflict[]): Promise<RewindConflictChoice>;
  /**
   * Called when the rewind would also undo what other sessions changed since `fromTs`. Not called otherwise; without
   * it only this session's changes are undone.
   */
  decideScope?(others: OtherSessionChanges): Promise<RewindScopeChoice>;
}

export interface RestoreOutcome {
  cancelled: boolean;
  /** Absolute paths written or deleted. */
  restored: string[];
  /** Absolute paths left alone because they changed outside the agent. */
  conflicts: string[];
  /** Files that could not be restored (missing blob, write error). */
  failed: { path: string; error: string }[];
  /** Untracked markers in range: shell commands or tools whose changes could not be undone. */
  untracked: number;
}

export async function restoreFiles(deps: RestoreDeps, request: RestoreRequest): Promise<RestoreOutcome> {
  const outcome: RestoreOutcome = { cancelled: false, restored: [], conflicts: [], failed: [], untracked: 0 };
  const records = await deps.store.records();
  let plan = planAt(records, request.sessionId, request.fromTs);
  const others = otherSessionChanges(records, plan, request.sessionId);
  if (others.sessionIds.length > 0) {
    const scope = request.decideScope ? await request.decideScope(others) : "thisChat";
    if (scope === "cancel") return { ...outcome, cancelled: true };
    if (scope === "thisChat") plan = planAt(records, request.sessionId, request.fromTs, "session");
  }
  outcome.untracked = plan.untracked.length;
  if (plan.steps.length === 0) return outcome;

  const snapshots = new Map<string, FileSnapshot>();
  const current = new Map<string, BlobHash | null>();
  for (const step of plan.steps) {
    const snapshot = await snapshotFile(deps.fs, step.path);
    snapshots.set(step.path, snapshot);
    const hash = snapshotHash(snapshot);
    if (hash !== undefined) current.set(step.path, hash);
  }

  const conflicts = detectConflicts(plan, current);
  const leaveAlone = new Set<string>();
  if (conflicts.length > 0) {
    const choice = await request.decide(conflicts);
    if (choice === "cancel") return { ...outcome, cancelled: true };
    for (const conflict of conflicts) {
      // An unreadable file is never overwritten blindly.
      if (choice === "skip" || conflict.kind === "unknown") leaveAlone.add(conflict.path);
    }
  }

  const applied: RestoreStep[] = [];
  for (const step of plan.steps) {
    if (leaveAlone.has(step.path)) {
      outcome.conflicts.push(step.path);
      continue;
    }
    const snapshot = snapshots.get(step.path);
    if (snapshot && snapshotHash(snapshot) === step.restoreTo) continue; // already restored
    let data: Uint8Array | undefined;
    if (step.restoreTo !== null) {
      data = await deps.store.readBlob(step.restoreTo);
      if (data === undefined) {
        outcome.failed.push({ path: step.path, error: "the saved content is missing" });
        continue;
      }
    }
    try {
      // Keep what is overwritten, so that this rewind can be undone as well.
      if (snapshot?.kind === "content") await deps.store.saveBlob(snapshot.data);
      if (data === undefined) await deps.fs.remove(step.path);
      else await deps.fs.write(step.path, Buffer.from(data));
      applied.push(step);
      outcome.restored.push(step.path);
    } catch (error) {
      deps.logger.warn(`restoring ${step.path} failed`, error);
      outcome.failed.push({ path: step.path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (applied.length > 0) {
    const restoreId = deps.newId();
    const ts = deps.now();
    await deps.store.append((startSeq) =>
      buildRestoreRecords(
        { fromSeq: plan.fromSeq, steps: applied, untracked: [] },
        { startSeq, ts, sessionId: request.sessionId, restoreId, current },
      ),
    );
  }
  return outcome;
}

/** The record of a finished edit / write, for showing it as a diff. Prefers the given session and timestamp. */
export function findChange(
  records: readonly JournalRecord[],
  toolCallId: string,
  sessionId: string | undefined,
  nearTs: number | undefined,
): FileChangeRecord | undefined {
  const candidates = records.filter(
    (r): r is FileChangeRecord => (r.kind === "edit" || r.kind === "write") && r.toolCallId === toolCallId,
  );
  if (candidates.length <= 1) return candidates[0];
  const scored = candidates.map((record) => ({
    record,
    score:
      (record.sessionId === sessionId ? 0 : 1e15) + (nearTs === undefined ? -record.seq : Math.abs(record.ts - nearTs)),
  }));
  scored.sort((a, b) => a.score - b.score);
  return scored[0]?.record;
}
