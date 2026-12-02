// Incremental updates to a ChatSnapshot.
//
// The host applies every delta to its own snapshot with `applyDelta` and sends the same deltas to the
// webview, which applies them with the same function. Both are pure and share structure: a delta that
// touches one row leaves every other row (and every untouched block inside that row) identical by
// reference, so React can skip them.
//
// A delta that does not fit the snapshot (unknown row, wrong block kind, bad index) is a no-op and is
// reported through the optional reporter. On the webview a report means the mirror is out of sync and a
// fresh snapshot must be requested; on the host it is a bug.

import type { ToolCallId } from "@shared/protocol/common";
import {
  type AssistantRowVM,
  type BlockVM,
  type ChatSnapshot,
  type PageVM,
  type RowId,
  type RowKind,
  type RowVM,
  type TextBlockVM,
  type ThinkingBlockVM,
  type ToolCallVM,
  UI_LIMITS,
} from "@shared/protocol/viewmodel";

// ---------------------------------------------------------------------------------------------
// Delta types
// ---------------------------------------------------------------------------------------------

/** Fields of a row that a `row.patch` may set. `id` and `kind` never change. */
export type RowPatch = {
  [K in RowKind]: Partial<Omit<Extract<RowVM, { kind: K }>, "id" | "kind">>;
}[RowKind];

/** Fields of a text or thinking block that a `block.patch` may set. `text` replaces the whole text. */
export type BlockPatch = Partial<Omit<TextBlockVM, "kind">> & Partial<Omit<ThinkingBlockVM, "kind">>;

/** Fields of a tool call that a `tool.patch` may set. */
export type ToolPatch = Partial<Omit<ToolCallVM, "id">>;

/** Optional fields of a tool call that a `tool.patch` may remove. */
export type ToolClearKey =
  | "server"
  | "serverTool"
  | "argsRef"
  | "args"
  | "meta"
  | "file"
  | "preview"
  | "result"
  | "children"
  | "childrenResultsPersisted"
  | "approvalId"
  | "denied"
  | "userEdited"
  | "t0"
  | "t1";

/** Top-level snapshot fields that a `set` delta may replace. Rows have their own deltas. */
export type SettableKey = Exclude<keyof ChatSnapshot, "schema" | "sessionKey" | "seq" | "rows">;

/** Optional top-level snapshot fields that an `unset` delta may remove. */
export type UnsettableKey = "plan" | "onboarding";

export type SetDelta = {
  [K in SettableKey]: { t: "set"; key: K; value: Exclude<ChatSnapshot[K], undefined> };
}[SettableKey];

export type UiDelta =
  /** Append a row, or insert it before another row. */
  | { t: "row.add"; row: RowVM; before?: RowId }
  /** Replace the row `id` with `row`. The new row may carry a different id. */
  | { t: "row.replace"; id: RowId; row: RowVM }
  /** Shallow-merge `patch` into a row, then delete the keys in `clear`. */
  | { t: "row.patch"; id: RowId; patch: RowPatch; clear?: string[] }
  | { t: "row.remove"; id: RowId }
  /** Older rows loaded by paging. They go in front of the existing rows. */
  | { t: "rows.prepend"; rows: RowVM[]; page: PageVM }
  /** Insert a block into an assistant row. `index` is normally the current block count (append). */
  | { t: "block.add"; rowId: RowId; index: number; block: BlockVM }
  /** Append streamed text to a text or thinking block. */
  | { t: "block.text"; rowId: RowId; index: number; append: string; done?: boolean }
  /** Set fields of a text or thinking block (finalize, replace text with the provider's final value). */
  | { t: "block.patch"; rowId: RowId; index: number; patch: BlockPatch }
  /**
   * Update a tool call anywhere in a row, including nested children. Applied in this order:
   * merge `patch`, delete `clear`, append `appendArgs` to `argsText`, append `appendTail` to the terminal preview.
   */
  | {
      t: "tool.patch";
      rowId: RowId;
      toolId: ToolCallId;
      patch?: ToolPatch;
      clear?: ToolClearKey[];
      appendArgs?: string;
      appendTail?: string;
    }
  /** Add (or replace, by id) a nested call under a tool call. */
  | { t: "tool.child"; rowId: RowId; parentId: ToolCallId; child: ToolCallVM }
  | SetDelta
  | { t: "unset"; key: UnsettableKey };

export type UiDeltaKind = UiDelta["t"];

/** A group of deltas sent in one message. Applying it moves a snapshot from revision `from` to `to`. */
export interface DeltaBatch {
  from: number;
  to: number;
  deltas: UiDelta[];
}

// ---------------------------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------------------------

export type DeltaIssueReason =
  | "unknownRow"
  | "duplicateRow"
  | "wrongRowKind"
  | "unknownBlock"
  | "wrongBlockKind"
  | "badIndex"
  | "unknownTool"
  | "immutableField";

export interface DeltaIssue {
  reason: DeltaIssueReason;
  delta: UiDelta;
  detail: string;
}

export type DeltaReporter = (issue: DeltaIssue) => void;

// ---------------------------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------------------------

/** Index of a row by id, or -1. Scans from the end because live updates target recent rows. */
export function findRowIndex(rows: readonly RowVM[], id: RowId): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.id === id) return i;
  }
  return -1;
}

export function findRow(snapshot: ChatSnapshot, id: RowId): RowVM | undefined {
  const index = findRowIndex(snapshot.rows, id);
  return index === -1 ? undefined : snapshot.rows[index];
}

/** Finds a tool call in a row by id, searching nested children too. */
export function findTool(row: RowVM, toolId: ToolCallId): ToolCallVM | undefined {
  if (row.kind !== "assistant") return undefined;
  for (const block of row.blocks) {
    if (block.kind !== "tool") continue;
    const found = findToolIn(block.call, toolId);
    if (found) return found;
  }
  return undefined;
}

function findToolIn(call: ToolCallVM, toolId: ToolCallId): ToolCallVM | undefined {
  if (call.id === toolId) return call;
  for (const child of call.children ?? []) {
    const found = findToolIn(child, toolId);
    if (found) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------

/** Applies one delta. Returns the same snapshot object when the delta changed nothing. */
export function applyDelta(snapshot: ChatSnapshot, delta: UiDelta, report?: DeltaReporter): ChatSnapshot {
  return applyDeltas(snapshot, [delta], report);
}

/**
 * Applies deltas in order. The rows array is copied at most once per call, so a batch of many
 * streaming deltas costs one array copy, not one per delta.
 */
export function applyDeltas(snapshot: ChatSnapshot, deltas: readonly UiDelta[], report?: DeltaReporter): ChatSnapshot {
  const draft = new Draft(snapshot);
  for (const delta of deltas) applyOne(draft, delta, report);
  return draft.finish();
}

/** Copy-on-write working state for one applyDeltas call. Never escapes this module. */
class Draft {
  private next: ChatSnapshot | null = null;
  private rowsOwned = false;

  constructor(private readonly base: ChatSnapshot) {}

  get current(): ChatSnapshot {
    return this.next ?? this.base;
  }

  get rows(): readonly RowVM[] {
    return this.current.rows;
  }

  /** A top-level copy that may be mutated. */
  top(): ChatSnapshot {
    if (!this.next) this.next = { ...this.base };
    return this.next;
  }

  /** A rows array that may be mutated. */
  mutableRows(): RowVM[] {
    const top = this.top();
    if (!this.rowsOwned) {
      top.rows = top.rows.slice();
      this.rowsOwned = true;
    }
    return top.rows;
  }

  setRows(rows: RowVM[]): void {
    this.top().rows = rows;
    this.rowsOwned = true;
  }

  finish(): ChatSnapshot {
    return this.next ?? this.base;
  }
}

function applyOne(draft: Draft, delta: UiDelta, report: DeltaReporter | undefined): void {
  const issue = (reason: DeltaIssueReason, detail: string) => report?.({ reason, delta, detail });

  switch (delta.t) {
    case "row.add": {
      if (findRowIndex(draft.rows, delta.row.id) !== -1) {
        issue("duplicateRow", `row ${delta.row.id} already exists`);
        return;
      }
      if (delta.before === undefined) {
        draft.mutableRows().push(delta.row);
        return;
      }
      const at = findRowIndex(draft.rows, delta.before);
      if (at === -1) {
        issue("unknownRow", `row.add before unknown row ${delta.before}`);
        return;
      }
      draft.mutableRows().splice(at, 0, delta.row);
      return;
    }

    case "row.replace": {
      const at = findRowIndex(draft.rows, delta.id);
      if (at === -1) {
        issue("unknownRow", `row.replace of unknown row ${delta.id}`);
        return;
      }
      if (delta.row.id !== delta.id && findRowIndex(draft.rows, delta.row.id) !== -1) {
        issue("duplicateRow", `row.replace would duplicate row ${delta.row.id}`);
        return;
      }
      draft.mutableRows()[at] = delta.row;
      return;
    }

    case "row.patch": {
      const at = findRowIndex(draft.rows, delta.id);
      const row = draft.rows[at];
      if (!row) {
        issue("unknownRow", `row.patch of unknown row ${delta.id}`);
        return;
      }
      const patch = delta.patch as Record<string, unknown>;
      if ("id" in patch || "kind" in patch || delta.clear?.some((key) => key === "id" || key === "kind")) {
        issue("immutableField", "row.patch must not change id or kind");
        return;
      }
      const next = { ...row, ...patch } as Record<string, unknown>;
      for (const key of delta.clear ?? []) delete next[key];
      draft.mutableRows()[at] = next as unknown as RowVM;
      return;
    }

    case "row.remove": {
      const at = findRowIndex(draft.rows, delta.id);
      if (at === -1) {
        issue("unknownRow", `row.remove of unknown row ${delta.id}`);
        return;
      }
      draft.mutableRows().splice(at, 1);
      return;
    }

    case "rows.prepend": {
      const existing = new Set(draft.rows.map((row) => row.id));
      const fresh = delta.rows.filter((row) => !existing.has(row.id));
      if (fresh.length !== delta.rows.length) {
        issue("duplicateRow", `rows.prepend carried ${delta.rows.length - fresh.length} rows that already exist`);
      }
      draft.setRows([...fresh, ...draft.rows]);
      draft.top().page = delta.page;
      return;
    }

    case "block.add": {
      const target = assistantRow(draft, delta.rowId, issue);
      if (!target) return;
      const { at, row } = target;
      if (!Number.isInteger(delta.index) || delta.index < 0 || delta.index > row.blocks.length) {
        issue("badIndex", `block.add at ${delta.index}, row has ${row.blocks.length} blocks`);
        return;
      }
      const blocks = row.blocks.slice();
      blocks.splice(delta.index, 0, delta.block);
      draft.mutableRows()[at] = { ...row, blocks };
      return;
    }

    case "block.text": {
      const target = assistantRow(draft, delta.rowId, issue);
      if (!target) return;
      const { at, row } = target;
      const block = row.blocks[delta.index];
      if (!block) {
        issue("unknownBlock", `block.text at ${delta.index}, row has ${row.blocks.length} blocks`);
        return;
      }
      if (block.kind !== "text" && block.kind !== "thinking") {
        issue("wrongBlockKind", `block.text on a ${block.kind} block`);
        return;
      }
      const nextBlock = {
        ...block,
        text: block.text + delta.append,
        ...(delta.done === undefined ? {} : { done: delta.done }),
      };
      draft.mutableRows()[at] = { ...row, blocks: replaceAt(row.blocks, delta.index, nextBlock) };
      return;
    }

    case "block.patch": {
      const target = assistantRow(draft, delta.rowId, issue);
      if (!target) return;
      const { at, row } = target;
      const block = row.blocks[delta.index];
      if (!block) {
        issue("unknownBlock", `block.patch at ${delta.index}, row has ${row.blocks.length} blocks`);
        return;
      }
      if (block.kind !== "text" && block.kind !== "thinking") {
        issue("wrongBlockKind", `block.patch on a ${block.kind} block`);
        return;
      }
      if ("kind" in (delta.patch as Record<string, unknown>)) {
        issue("immutableField", "block.patch must not change kind");
        return;
      }
      const nextBlock = { ...block, ...delta.patch } as BlockVM;
      draft.mutableRows()[at] = { ...row, blocks: replaceAt(row.blocks, delta.index, nextBlock) };
      return;
    }

    case "tool.patch": {
      const target = assistantRow(draft, delta.rowId, issue);
      if (!target) return;
      if (delta.patch && "id" in (delta.patch as Record<string, unknown>)) {
        issue("immutableField", "tool.patch must not change id");
        return;
      }
      const next = mapToolInRow(target.row, delta.toolId, (call) => patchTool(call, delta));
      if (!next) {
        issue("unknownTool", `tool ${delta.toolId} not found in row ${delta.rowId}`);
        return;
      }
      draft.mutableRows()[target.at] = next;
      return;
    }

    case "tool.child": {
      const target = assistantRow(draft, delta.rowId, issue);
      if (!target) return;
      const next = mapToolInRow(target.row, delta.parentId, (call) => {
        const children = call.children ?? [];
        const existing = children.findIndex((child) => child.id === delta.child.id);
        return {
          ...call,
          children: existing === -1 ? [...children, delta.child] : replaceAt(children, existing, delta.child),
        };
      });
      if (!next) {
        issue("unknownTool", `parent tool ${delta.parentId} not found in row ${delta.rowId}`);
        return;
      }
      draft.mutableRows()[target.at] = next;
      return;
    }

    case "set": {
      (draft.top() as unknown as Record<string, unknown>)[delta.key] = delta.value;
      return;
    }

    case "unset": {
      if (draft.current[delta.key] === undefined) return;
      delete draft.top()[delta.key];
      return;
    }
  }
}

function assistantRow(
  draft: Draft,
  rowId: RowId,
  issue: (reason: DeltaIssueReason, detail: string) => void,
): { at: number; row: AssistantRowVM } | null {
  const at = findRowIndex(draft.rows, rowId);
  const row = draft.rows[at];
  if (!row) {
    issue("unknownRow", `unknown row ${rowId}`);
    return null;
  }
  if (row.kind !== "assistant") {
    issue("wrongRowKind", `row ${rowId} is a ${row.kind} row, expected assistant`);
    return null;
  }
  return { at, row };
}

function replaceAt<T>(items: readonly T[], index: number, value: T): T[] {
  const copy = items.slice();
  copy[index] = value;
  return copy;
}

/** Rebuilds the path from the row down to one tool call. Returns null when the tool is not in the row. */
function mapToolInRow(
  row: AssistantRowVM,
  toolId: ToolCallId,
  update: (call: ToolCallVM) => ToolCallVM,
): AssistantRowVM | null {
  for (let i = 0; i < row.blocks.length; i++) {
    const block = row.blocks[i];
    if (block?.kind !== "tool") continue;
    const call = mapTool(block.call, toolId, update);
    if (call) return { ...row, blocks: replaceAt(row.blocks, i, { kind: "tool", call }) };
  }
  return null;
}

function mapTool(call: ToolCallVM, toolId: ToolCallId, update: (call: ToolCallVM) => ToolCallVM): ToolCallVM | null {
  if (call.id === toolId) return update(call);
  const children = call.children;
  if (!children) return null;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!child) continue;
    const next = mapTool(child, toolId, update);
    if (next) return { ...call, children: replaceAt(children, i, next) };
  }
  return null;
}

function patchTool(call: ToolCallVM, delta: Extract<UiDelta, { t: "tool.patch" }>): ToolCallVM {
  const next: ToolCallVM = { ...call, ...delta.patch };
  for (const key of delta.clear ?? []) delete next[key];
  if (delta.appendArgs) next.argsText = next.argsText + delta.appendArgs;
  if (delta.appendTail) {
    const tail = next.preview?.t === "terminal" ? next.preview.tail : "";
    next.preview = { t: "terminal", tail: trimTail(tail + delta.appendTail, UI_LIMITS.terminalTailChars) };
  }
  return next;
}

/** Keeps the end of `text`, at most `max` characters, cut at a line start when one is near. */
export function trimTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  const newline = text.indexOf("\n", start);
  return newline !== -1 && newline - start < 1024 ? text.slice(newline + 1) : text.slice(start);
}

// ---------------------------------------------------------------------------------------------
// Batches and sequence numbers
// ---------------------------------------------------------------------------------------------

/**
 * apply     — the batch starts at the receiver's revision: apply it
 * duplicate — the batch ends at or before the receiver's revision: it was already applied, drop it
 * gap       — the receiver missed something: request a fresh snapshot
 */
export type BatchStatus = "apply" | "duplicate" | "gap";

export function checkBatch(seq: number, batch: Pick<DeltaBatch, "from" | "to">): BatchStatus {
  if (batch.to <= seq) return "duplicate";
  return batch.from === seq ? "apply" : "gap";
}

/**
 * Applies a batch when it fits the snapshot's revision and advances `seq` to `batch.to`.
 * For `duplicate` and `gap` the snapshot is returned unchanged.
 */
export function applyBatch(
  snapshot: ChatSnapshot,
  batch: DeltaBatch,
  report?: DeltaReporter,
): { snapshot: ChatSnapshot; status: BatchStatus } {
  const status = checkBatch(snapshot.seq, batch);
  if (status !== "apply") return { snapshot, status };
  const applied = applyDeltas(snapshot, batch.deltas, report);
  return { snapshot: { ...applied, seq: batch.to }, status };
}

/**
 * Merges deltas that can be combined without changing the result, to shrink a batch before sending:
 *   - consecutive `block.text` on the same block become one append
 *   - consecutive append-only `tool.patch` on the same tool become one (but never two `appendTail`s: see below)
 *   - of several `set` / `unset` for the same key, only the last is kept
 * Applying the result gives the same snapshot as applying the input.
 */
export function coalesceDeltas(deltas: readonly UiDelta[]): UiDelta[] {
  const lastForKey = new Map<string, number>();
  deltas.forEach((delta, index) => {
    if (delta.t === "set" || delta.t === "unset") lastForKey.set(delta.key, index);
  });

  const out: UiDelta[] = [];
  deltas.forEach((delta, index) => {
    if ((delta.t === "set" || delta.t === "unset") && lastForKey.get(delta.key) !== index) return;

    const prev = out[out.length - 1];
    if (
      delta.t === "block.text" &&
      prev?.t === "block.text" &&
      prev.rowId === delta.rowId &&
      prev.index === delta.index
    ) {
      const done = delta.done ?? prev.done;
      out[out.length - 1] = {
        t: "block.text",
        rowId: prev.rowId,
        index: prev.index,
        append: prev.append + delta.append,
        ...(done === undefined ? {} : { done }),
      };
      return;
    }
    if (
      delta.t === "tool.patch" &&
      prev?.t === "tool.patch" &&
      prev.rowId === delta.rowId &&
      prev.toolId === delta.toolId &&
      isAppendOnly(prev) &&
      isAppendOnly(delta) &&
      // `trimTail` runs after every append, so two tail appends are only equal to their concatenation while
      // neither trim cuts: keep them apart, the receiver then trims exactly like the sender.
      !(prev.appendTail && delta.appendTail)
    ) {
      const appendArgs = (prev.appendArgs ?? "") + (delta.appendArgs ?? "");
      const appendTail = (prev.appendTail ?? "") + (delta.appendTail ?? "");
      out[out.length - 1] = {
        t: "tool.patch",
        rowId: prev.rowId,
        toolId: prev.toolId,
        ...(appendArgs ? { appendArgs } : {}),
        ...(appendTail ? { appendTail } : {}),
      };
      return;
    }
    out.push(delta);
  });
  return out;
}

function isAppendOnly(delta: Extract<UiDelta, { t: "tool.patch" }>): boolean {
  return delta.patch === undefined && (delta.clear === undefined || delta.clear.length === 0);
}
