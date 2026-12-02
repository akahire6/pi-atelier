// The authoritative ChatSnapshot of one chat, and the delta stream that mirrors it.
//
// Invariant: every change goes through `apply`, which runs the shared `applyDeltas` on the host's copy and
// queues the same deltas for the webview. A mirror that starts from `snapshot()` and applies every emitted
// batch with `applyBatch` therefore always equals `snapshot()`.
//
// Batching: queued deltas are coalesced and emitted at most every `batchIntervalMs`, split so that one batch
// stays near `UI_LIMITS.deltaBatchBytes`. While the webview is hidden nothing is emitted: the snapshot still
// changes (with silent revisions, so a stale mirror sees a gap) and a fresh snapshot is requested on return.

import { applyDeltas, coalesceDeltas, type DeltaBatch, type DeltaIssue, type UiDelta } from "@shared/protocol/delta";
import { type ChatSnapshot, UI_LIMITS } from "@shared/protocol/viewmodel";
import type { Logger, Unsubscribe } from "../ports";
import type { Clock, TimerHandle } from "./clock";

export const BATCH_INTERVAL_MS = 33;

export interface StoreOptions {
  clock: Clock;
  logger: Logger;
  batchIntervalMs?: number;
  maxBatchBytes?: number;
}

export class SnapshotStore {
  private snap: ChatSnapshot;
  private pending: UiDelta[] = [];
  private timer: TimerHandle | undefined;
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  private visible = true;
  /** The snapshot changed while hidden (or was reset): listeners must fetch a fresh one. */
  private stale = false;
  private disposed = false;
  private readonly batchListeners = new Set<(batch: DeltaBatch) => void>();
  private readonly invalidListeners = new Set<() => void>();
  private readonly interval: number;
  private readonly maxBatchBytes: number;

  constructor(
    initial: ChatSnapshot,
    private readonly options: StoreOptions,
  ) {
    this.snap = initial;
    this.interval = options.batchIntervalMs ?? BATCH_INTERVAL_MS;
    this.maxBatchBytes = options.maxBatchBytes ?? UI_LIMITS.deltaBatchBytes;
  }

  /** The current model, including deltas not yet emitted. For the session's own reads only. */
  get current(): ChatSnapshot {
    return this.snap;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /** The snapshot to send to a webview. Emits pending deltas first, so a later batch never repeats them. */
  snapshot(): ChatSnapshot {
    this.flush();
    this.stale = false;
    return this.snap;
  }

  apply(deltas: readonly UiDelta[]): void {
    if (deltas.length === 0 || this.disposed) return;
    const before = this.snap;
    const next = applyDeltas(before, deltas, (issue) => this.reportIssue(issue));
    if (!this.visible) {
      // Nobody is listening. Keep the model current and move the revision so a stale mirror resyncs.
      if (next !== before) this.snap = { ...next, seq: before.seq + 1 };
      this.stale = true;
      return;
    }
    this.snap = next;
    this.pending.push(...deltas);
    this.schedule();
  }

  /** Replaces the whole model (initial load, restart, session switch) and asks listeners for a new snapshot. */
  reset(next: Omit<ChatSnapshot, "seq">): void {
    if (this.disposed) return;
    this.cancelTimer();
    this.pending = [];
    this.snap = { ...next, seq: this.snap.seq + 1 } as ChatSnapshot;
    this.stale = true;
    if (this.visible) this.emitInvalidated();
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible || this.disposed) return;
    if (!visible) {
      // Withheld deltas are part of the snapshot already; the webview gets a fresh snapshot on return.
      if (this.pending.length > 0) {
        this.pending = [];
        this.snap = { ...this.snap, seq: this.snap.seq + 1 };
        this.stale = true;
      }
      this.cancelTimer();
      this.visible = false;
      return;
    }
    this.visible = true;
    if (this.stale) this.emitInvalidated();
  }

  onBatch(listener: (batch: DeltaBatch) => void): Unsubscribe {
    this.batchListeners.add(listener);
    return () => this.batchListeners.delete(listener);
  }

  onInvalidated(listener: () => void): Unsubscribe {
    this.invalidListeners.add(listener);
    return () => this.invalidListeners.delete(listener);
  }

  /** Emits everything that is queued, now. */
  flush(): void {
    this.cancelTimer();
    if (this.pending.length === 0 || !this.visible) return;
    const deltas = coalesceDeltas(mergePatches(this.pending));
    this.pending = [];
    this.lastFlushAt = this.options.clock.now();
    let seq = this.snap.seq;
    const batches: DeltaBatch[] = [];
    for (const group of splitBySize(deltas, this.maxBatchBytes)) {
      batches.push({ from: seq, to: seq + 1, deltas: group });
      seq += 1;
    }
    this.snap = { ...this.snap, seq };
    for (const batch of batches) {
      for (const listener of [...this.batchListeners]) {
        try {
          listener(batch);
        } catch (error) {
          this.options.logger.error("batch listener failed", error);
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.pending = [];
    this.batchListeners.clear();
    this.invalidListeners.clear();
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    const wait = Math.max(0, this.lastFlushAt + this.interval - this.options.clock.now());
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private emitInvalidated(): void {
    for (const listener of [...this.invalidListeners]) {
      try {
        listener();
      } catch (error) {
        this.options.logger.error("snapshot listener failed", error);
      }
    }
  }

  private reportIssue(issue: DeltaIssue): void {
    // On the host a delta that does not fit is a bug in the session code.
    this.options.logger.error(`view-model delta did not apply (${issue.reason}): ${issue.detail}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Batch shaping
// ---------------------------------------------------------------------------------------------

/**
 * Merges adjacent `row.patch` deltas on the same row, and adjacent patch-only `tool.patch` deltas on the same
 * tool, into one. Applying the result gives the same snapshot as applying the input (the shared
 * `coalesceDeltas` covers appends and `set`).
 */
export function mergePatches(deltas: readonly UiDelta[]): UiDelta[] {
  const out: UiDelta[] = [];
  for (const delta of deltas) {
    const prev = out[out.length - 1];
    if (delta.t === "row.patch" && prev?.t === "row.patch" && prev.id === delta.id) {
      const patch = { ...(prev.patch as Record<string, unknown>), ...(delta.patch as Record<string, unknown>) };
      const clear = mergeClear(prev.clear, delta.patch as Record<string, unknown>, delta.clear);
      for (const key of delta.clear ?? []) delete patch[key];
      out[out.length - 1] = {
        t: "row.patch",
        id: delta.id,
        patch: patch as typeof delta.patch,
        ...(clear.length > 0 ? { clear } : {}),
      };
      continue;
    }
    if (
      delta.t === "tool.patch" &&
      prev?.t === "tool.patch" &&
      prev.rowId === delta.rowId &&
      prev.toolId === delta.toolId &&
      !prev.appendArgs &&
      !prev.appendTail &&
      !delta.appendArgs &&
      !delta.appendTail
    ) {
      const patch = { ...(prev.patch ?? {}), ...(delta.patch ?? {}) } as Record<string, unknown>;
      const clear = mergeClear(prev.clear, (delta.patch ?? {}) as Record<string, unknown>, delta.clear);
      for (const key of delta.clear ?? []) delete patch[key];
      out[out.length - 1] = {
        t: "tool.patch",
        rowId: delta.rowId,
        toolId: delta.toolId,
        ...(Object.keys(patch).length > 0 ? { patch } : {}),
        ...(clear.length > 0 ? { clear: clear as NonNullable<typeof delta.clear> } : {}),
      };
      continue;
    }
    out.push(delta);
  }
  return out;
}

function mergeClear(
  first: readonly string[] | undefined,
  secondPatch: Record<string, unknown>,
  second: readonly string[] | undefined,
): string[] {
  const keys = new Set<string>();
  for (const key of first ?? []) if (!(key in secondPatch)) keys.add(key);
  for (const key of second ?? []) keys.add(key);
  return [...keys];
}

function splitBySize(deltas: readonly UiDelta[], maxBytes: number): UiDelta[][] {
  const groups: UiDelta[][] = [];
  let current: UiDelta[] = [];
  let size = 0;
  for (const delta of deltas) {
    const bytes = JSON.stringify(delta).length;
    if (current.length > 0 && size + bytes > maxBytes) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(delta);
    size += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
