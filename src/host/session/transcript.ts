// The transcript: rows built from session entries (the confirmed part) plus the live tail built from Pi's
// events, kept in the snapshot through deltas.
//
//   load()        full rebuild from `get_entries` (start, restart, navigation); returns the first page
//   onEvent()     live events → rows, blocks, tool cards
//   reconcile()   after `turn_end` / `agent_settled`: new entries from `get_entries(since)` give live rows
//                 their entry ids; entries without a live row become rows
//   loadBefore()  paging: the previous page of rows as a `rows.prepend`
//
// Streaming content is reassembled by `contentIndex`. Partial tool arguments are parsed leniently to drive
// titles and edit / write previews while they stream. `*_end` events and `message_end` replace the buffered
// content with the authoritative value.

import { estimateTokens } from "@shared/budget";
import type { EntryId, ToolCallId } from "@shared/protocol/common";
import {
  findRowIndex,
  findTool,
  type ToolClearKey,
  type ToolPatch,
  trimTail,
  type UiDelta,
} from "@shared/protocol/delta";
import {
  type AgentMessage,
  type AssistantMessage,
  contentText,
  isKnownAssistantMessageEvent,
  isKnownEvent,
  isTextContent,
  isThinkingContent,
  isToolCall,
  type KnownAssistantMessageEvent,
  type KnownPiEvent,
  type PiEvent,
  type PiEventOf,
  type SessionEntry,
  type ToolCall,
  type ToolResultMessage,
  type UserMessage,
} from "@shared/protocol/pi-rpc";
import {
  type AssistantRowVM,
  type BlockVM,
  type CompactionRowVM,
  type NoticeCode,
  type NoticeRowVM,
  type PageVM,
  type RowId,
  type RowVM,
  type ToolCallVM,
  type ToolPreviewVM,
  UI_LIMITS,
  type UserBashRowVM,
} from "@shared/protocol/viewmodel";
import { parse as parsePartialJson } from "partial-json";
import type { Logger } from "../ports";
import { type BodyStore, contentKey, safeJson } from "./bodies";
import type { Clock } from "./clock";
import { applyEditsLoosely, diffContents, diffFromPatch, diffMeta } from "./diffs";
import {
  assistantRow as assistantRowFromMessage,
  assistantStatus,
  type BuildContext,
  type BuiltTranscript,
  entryRow,
  indexTools,
  messageRow,
  toolCallWithResult,
  usageVM,
} from "./entries";
import type { RunTracker } from "./run";
import { argsForView, buildResult, codePreview, deriveView, newToolCall, type PathContext } from "./tools";

/** Minimum time between two provisional preview recomputations of one streaming tool call. */
const PREVIEW_INTERVAL_MS = 250;

/** Tools that never change a file: the file contents read for provisional previews stay valid when they end. */
const READ_ONLY_KINDS: ReadonlySet<ToolCallVM["kind"]> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "webSearch",
  "webFetch",
]);

export type FileReader = (abs: string) => Promise<string | null | undefined>;

export interface TranscriptDeps {
  clock: Clock;
  logger: Logger;
  bodies: BodyStore;
  paths: PathContext;
  store: { readonly current: { rows: RowVM[] }; apply(deltas: readonly UiDelta[]): void };
  run: RunTracker;
  /**
   * Reads a file for provisional edit / write previews: its text, `null` when it does not exist, `undefined`
   * when it cannot be previewed (binary, too large, unreadable).
   */
  readFile?: FileReader;
  /** An assistant message ended. */
  onAssistantEnd?(message: AssistantMessage): void;
  /** A tool call ended (used to detect calls that should have been gated). */
  onToolEnd?(event: PiEventOf<"tool_execution_end">): void;
}

interface StreamBlock {
  index: number;
  kind: "text" | "thinking" | "tool";
  text: string;
  startedAt: number;
  done: boolean;
  toolId?: ToolCallId;
}

interface StreamState {
  rowId: RowId;
  blocks: Map<number, StreamBlock>;
}

interface ToolStream {
  rowId: RowId;
  name: string;
  argsText: string;
  viewKey: string;
  lastPreviewAt: number;
  /** An exact preview (from the approval gate or the result) is in place: stop provisional updates. */
  finalPreview: boolean;
  /** Last terminal text shown, to send appends instead of the whole tail. */
  tail: string;
  /** Fingerprint (a hash) of the result content shown, to skip identical `message_end(toolResult)` updates. */
  resultKey?: string;
}

export class Transcript {
  /** Rows of the last full build, oldest first. Those before `loadedFrom` are not in the snapshot. */
  private history: RowVM[] = [];
  private loadedFrom = 0;
  private readonly toolRows = new Map<ToolCallId, RowId>();
  private readonly entryRows = new Map<EntryId, RowId>();
  private branch = new Set<EntryId>();
  private lastEntry: EntryId | undefined;
  private leaf: EntryId | null = null;

  /** Live rows waiting for their entry, by `<role>:<timestamp>`. */
  private readonly pendingByKey = new Map<string, RowId>();
  /** Live rows that have no timestamp to match on, in order. */
  private readonly pendingCustom: { customType: string; rowId: RowId }[] = [];
  private readonly pendingCompactions: RowId[] = [];
  private readonly pendingNotices: { code: NoticeCode; rowId: RowId }[] = [];
  private readonly pendingBash: { command: string; rowId: RowId }[] = [];

  private counter = 0;
  private stream: StreamState | undefined;
  private readonly tools = new Map<ToolCallId, ToolStream>();
  private compactionRowId: RowId | undefined;
  private expectedPrompt: string | undefined;
  private dequeued: { text: string; via: "steer" | "followUp" }[] = [];
  /**
   * File contents read for provisional edit / write previews, by absolute path. Only valid until a call that may
   * change files ends, and never beyond the run: a later preview reads the file again.
   */
  private readonly files = new Map<string, string | null | undefined | Promise<void>>();

  constructor(private readonly deps: TranscriptDeps) {}

  private get ctx(): BuildContext {
    return { ...this.deps.paths, bodies: this.deps.bodies };
  }

  private get rows(): RowVM[] {
    return this.deps.store.current.rows;
  }

  private emit(...deltas: UiDelta[]): void {
    this.deps.store.apply(deltas);
  }

  get lastEntryId(): EntryId | undefined {
    return this.lastEntry;
  }

  get leafId(): EntryId | null {
    return this.leaf;
  }

  /** Rows not loaded into the snapshot. */
  get hiddenBefore(): number {
    return this.loadedFrom;
  }

  // ---------------------------------------------------------------------------------------------
  // Full builds and paging
  // ---------------------------------------------------------------------------------------------

  /** Replaces everything with a fresh build. Returns the rows and page for the new snapshot. */
  load(built: BuiltTranscript): { rows: RowVM[]; page: PageVM } {
    this.history = built.rows;
    this.toolRows.clear();
    for (const [tool, row] of built.toolRows) this.toolRows.set(tool, row);
    this.entryRows.clear();
    for (const [entry, row] of built.entryRows) this.entryRows.set(entry, row);
    this.branch = new Set(built.branch);
    this.lastEntry = built.lastEntryId;
    this.leaf = built.leafId;
    this.pendingByKey.clear();
    this.pendingCustom.length = 0;
    this.pendingCompactions.length = 0;
    this.pendingNotices.length = 0;
    this.pendingBash.length = 0;
    this.stream = undefined;
    this.tools.clear();
    this.compactionRowId = undefined;
    this.loadedFrom = pageStart(this.history, this.history.length);
    return { rows: this.history.slice(this.loadedFrom), page: this.page() };
  }

  /** Loads the page before the oldest loaded row. Returns how many rows were added. */
  loadBefore(): number {
    if (this.loadedFrom === 0) return 0;
    const start = pageStart(this.history, this.loadedFrom);
    const rows = this.history.slice(start, this.loadedFrom);
    this.loadedFrom = start;
    this.emit({ t: "rows.prepend", rows, page: this.page() });
    return rows.length;
  }

  private page(): PageVM {
    return { hasMoreBefore: this.loadedFrom > 0, hiddenBefore: this.loadedFrom };
  }

  // ---------------------------------------------------------------------------------------------
  // Row helpers
  // ---------------------------------------------------------------------------------------------

  private nextId(): RowId {
    this.counter += 1;
    return `l:${this.counter}`;
  }

  private isLoaded(rowId: RowId): boolean {
    return findRowIndex(this.rows, rowId) !== -1;
  }

  /** Patches a row wherever it is: in the snapshot (delta) or in the hidden history. */
  private patchRow(rowId: RowId, patch: Record<string, unknown>, clear?: string[]): void {
    if (this.isLoaded(rowId)) {
      this.emit({ t: "row.patch", id: rowId, patch: patch as never, ...(clear && clear.length > 0 ? { clear } : {}) });
      return;
    }
    const at = this.history.findIndex((row) => row.id === rowId);
    const row = this.history[at];
    if (!row) return;
    const next = { ...row, ...patch } as Record<string, unknown>;
    for (const key of clear ?? []) delete next[key];
    this.history[at] = next as unknown as RowVM;
  }

  addNotice(
    code: NoticeCode,
    params?: Record<string, string | number>,
    level: NoticeRowVM["level"] = "info",
    text?: string,
  ): RowId {
    const row: NoticeRowVM = { kind: "notice", id: this.nextId(), level, code, ts: this.deps.clock.now() };
    if (params) row.params = params;
    if (text !== undefined) row.text = text;
    this.emit({ t: "row.add", row });
    if (code === "modelChanged" || code === "thinkingChanged") this.pendingNotices.push({ code, rowId: row.id });
    return row.id;
  }

  /** The text the user typed for the prompt being sent, for the next user row (`text` vs `sentText`). */
  expectPrompt(typed: string | undefined): void {
    this.expectedPrompt = typed;
  }

  /** Items that just left Pi's queue (they arrive as user messages next). */
  noteDequeued(items: { text: string; via: "steer" | "followUp" }[]): void {
    this.dequeued.push(...items);
    if (this.dequeued.length > 20) this.dequeued = this.dequeued.slice(-20);
  }

  // ---------------------------------------------------------------------------------------------
  // Tools: lookups used by approvals
  // ---------------------------------------------------------------------------------------------

  getTool(toolCallId: ToolCallId): { rowId: RowId; call: ToolCallVM } | undefined {
    const rowId = this.toolRows.get(toolCallId);
    if (rowId === undefined) return undefined;
    const row = this.rows[findRowIndex(this.rows, rowId)];
    if (!row) return undefined;
    const call = findTool(row, toolCallId);
    return call ? { rowId, call } : undefined;
  }

  patchTool(toolCallId: ToolCallId, patch: ToolPatch, clear?: ToolClearKey[]): void {
    const found = this.getTool(toolCallId);
    if (!found) return;
    this.emit({
      t: "tool.patch",
      rowId: found.rowId,
      toolId: toolCallId,
      ...(Object.keys(patch).length > 0 ? { patch } : {}),
      ...(clear && clear.length > 0 ? { clear } : {}),
    });
  }

  /** An exact preview arrived (approval gate): it replaces any provisional one from now on. */
  setFinalPreview(toolCallId: ToolCallId, preview: ToolPreviewVM, meta?: string): void {
    const stream = this.tools.get(toolCallId);
    if (stream) stream.finalPreview = true;
    this.patchTool(toolCallId, meta === undefined ? { preview } : { preview, meta });
  }

  /** Position of a top-level call among the tool calls of its assistant message. */
  batchPosition(toolCallId: ToolCallId): { index: number; count: number } | undefined {
    const rowId = this.toolRows.get(toolCallId);
    const row = rowId === undefined ? undefined : this.rows[findRowIndex(this.rows, rowId)];
    if (row?.kind !== "assistant") return undefined;
    const ids = row.blocks.filter((b) => b.kind === "tool").map((b) => (b.kind === "tool" ? b.call.id : ""));
    const index = ids.indexOf(toolCallId);
    return index === -1 ? undefined : { index: index + 1, count: ids.length };
  }

  // ---------------------------------------------------------------------------------------------
  // User shell commands (`!cmd`)
  // ---------------------------------------------------------------------------------------------

  addUserBash(command: string, excluded: boolean): RowId {
    const row: UserBashRowVM = {
      kind: "userBash",
      id: this.nextId(),
      command,
      body: { inline: [] },
      tail: "",
      excluded,
      running: true,
      ts: this.deps.clock.now(),
    };
    this.emit({ t: "row.add", row });
    this.pendingBash.push({ command, rowId: row.id });
    return row.id;
  }

  userBashOutput(rowId: RowId, chunk: string): void {
    const row = this.rows[findRowIndex(this.rows, rowId)];
    if (row?.kind !== "userBash" || !row.running) return;
    this.emit({
      t: "row.patch",
      id: rowId,
      patch: { tail: trimTail((row.tail ?? "") + chunk, UI_LIMITS.terminalTailChars) },
    });
  }

  finishUserBash(
    rowId: RowId,
    result:
      | { output: string; exitCode?: number; cancelled: boolean; truncated: boolean; fullOutputPath?: string }
      | { error: string },
  ): void {
    if (!this.isLoaded(rowId)) return;
    if ("error" in result) {
      this.emit({
        t: "row.patch",
        id: rowId,
        patch: { running: false, body: this.deps.bodies.textBody(result.error) },
        clear: ["tail"],
      });
      return;
    }
    const patch: Partial<UserBashRowVM> = { running: false, body: this.deps.bodies.textBody(result.output) };
    if (result.exitCode !== undefined) patch.exitCode = result.exitCode;
    if (result.cancelled) patch.cancelled = true;
    if (result.truncated) patch.truncated = true;
    if (result.fullOutputPath) patch.fullOutputPath = result.fullOutputPath;
    this.emit({ t: "row.patch", id: rowId, patch, clear: ["tail"] });
  }

  // ---------------------------------------------------------------------------------------------
  // Live events
  // ---------------------------------------------------------------------------------------------

  onEvent(event: PiEvent): void {
    if (!isKnownEvent(event)) return;
    try {
      this.handle(event);
    } catch (error) {
      this.deps.logger.error(`transcript: failed to handle ${event.type}`, error);
    }
  }

  private handle(event: KnownPiEvent): void {
    switch (event.type) {
      case "message_start":
        this.messageStart(event.message);
        break;
      case "message_update":
        this.messageUpdate(event.assistantMessageEvent, event.usage?.output);
        break;
      case "message_end":
        this.messageEnd(event.message);
        break;
      case "tool_execution_start":
        this.toolStart(event);
        break;
      case "tool_execution_update":
        this.toolUpdate(event);
        break;
      case "tool_execution_end":
        this.toolEnd(event);
        break;
      case "compaction_start":
        this.compactionStart(event.reason);
        break;
      case "compaction_end":
        this.compactionEnd(event);
        break;
      case "entry_appended":
        this.entryAppended(event.entry);
        break;
      case "extension_error":
        this.addNotice("extensionError", { extension: event.extensionPath, event: event.event }, "error", event.error);
        break;
      default:
        break;
    }
  }

  private messageStart(message: AgentMessage): void {
    if (message.role === "assistant") {
      this.closeStream("aborted");
      const id = this.nextId();
      const row: AssistantRowVM = { kind: "assistant", id, blocks: [], status: "streaming" };
      const m = message as AssistantMessage;
      if (typeof m.timestamp === "number") {
        row.ts = m.timestamp;
        this.pendingByKey.set(`assistant:${m.timestamp}`, id);
      }
      if (typeof m.provider === "string" && typeof m.model === "string")
        row.model = { provider: m.provider, id: m.model };
      this.emit({ t: "row.add", row });
      this.stream = { rowId: id, blocks: new Map() };
      this.deps.run.assistantStart(id);
      return;
    }
    if (message.role === "user") {
      const id = this.nextId();
      const row = messageRow(id, message, this.ctx);
      if (row?.kind !== "user") return;
      const text = contentText((message as UserMessage).content as string | unknown[]);
      const dequeued = this.dequeued.findIndex((item) => item.text === text);
      if (dequeued !== -1) {
        row.via = this.dequeued[dequeued]?.via ?? "prompt";
        this.dequeued.splice(dequeued, 1);
      } else if (this.expectedPrompt !== undefined) {
        row.text = this.expectedPrompt;
        this.expectedPrompt = undefined;
      }
      this.emit({ t: "row.add", row });
      if (typeof message.timestamp === "number") this.pendingByKey.set(`user:${message.timestamp}`, id);
    }
  }

  private messageEnd(message: AgentMessage): void {
    switch (message.role) {
      case "assistant":
        this.assistantEnd(message as AssistantMessage);
        return;
      case "toolResult":
        this.toolResultMessage(message as ToolResultMessage);
        return;
      case "user":
        return;
      default: {
        // system, custom, branchSummary, compactionSummary, bashExecution and roles we do not know.
        const id = this.nextId();
        const row = messageRow(id, message, this.ctx);
        if (!row) return;
        this.emit({ t: "row.add", row });
        if (message.role === "custom") {
          const customType = (message as { customType?: unknown }).customType;
          this.pendingCustom.push({ customType: typeof customType === "string" ? customType : "", rowId: id });
        } else if (typeof message.timestamp === "number") {
          this.pendingByKey.set(`${message.role}:${message.timestamp}`, id);
        }
      }
    }
  }

  // --- assistant streaming ----------------------------------------------------------------------

  private streamRow(): AssistantRowVM | undefined {
    if (!this.stream) return undefined;
    const row = this.rows[findRowIndex(this.rows, this.stream.rowId)];
    return row?.kind === "assistant" ? row : undefined;
  }

  private messageUpdate(raw: unknown, usageOutput: number | undefined): void {
    if (!this.stream || raw === null || typeof raw !== "object") return;
    const event = raw as KnownAssistantMessageEvent;
    if (!isKnownAssistantMessageEvent(event)) return;
    switch (event.type) {
      case "text_start":
        this.openBlock(event.contentIndex, "text");
        return;
      case "thinking_start":
        this.openBlock(event.contentIndex, "thinking");
        return;
      case "toolcall_start":
        this.openBlock(event.contentIndex, "tool", event.id, event.toolName);
        return;
      case "text_delta":
      case "thinking_delta": {
        const kind = event.type === "text_delta" ? "text" : "thinking";
        const block = this.ensureBlock(event.contentIndex, kind);
        if (!block || event.delta === "") return;
        block.text += event.delta;
        this.emit({ t: "block.text", rowId: this.stream.rowId, index: block.index, append: event.delta });
        this.deps.run.token(kind === "thinking" ? "thinking" : "generating", event.delta, usageOutput);
        return;
      }
      case "toolcall_delta": {
        const block = this.ensureBlock(event.contentIndex, "tool");
        if (!block?.toolId || event.delta === "") return;
        this.toolArgsDelta(block.toolId, event.delta);
        this.deps.run.token("generating", event.delta, usageOutput);
        return;
      }
      case "text_end":
      case "thinking_end": {
        const kind = event.type === "text_end" ? "text" : "thinking";
        const block = this.ensureBlock(event.contentIndex, kind);
        if (block) this.finishTextBlock(block, event.content);
        return;
      }
      case "toolcall_end": {
        const block = this.ensureBlock(event.contentIndex, "tool", event.toolCall.id, event.toolCall.name);
        if (block?.toolId) {
          block.done = true;
          this.finishToolArgs(block.toolId, event.toolCall);
        }
        return;
      }
      default:
        return;
    }
  }

  /** A new block starts: everything before it is complete. */
  private openBlock(contentIndex: number, kind: StreamBlock["kind"], toolId?: string, toolName?: string): void {
    if (!this.stream || this.stream.blocks.has(contentIndex)) return;
    for (const block of this.stream.blocks.values()) this.closeBlock(block);
    this.ensureBlock(contentIndex, kind, toolId, toolName);
  }

  private ensureBlock(
    contentIndex: number,
    kind: StreamBlock["kind"],
    toolId?: string,
    toolName?: string,
  ): StreamBlock | undefined {
    const stream = this.stream;
    const row = this.streamRow();
    if (!stream || !row) return undefined;
    const existing = stream.blocks.get(contentIndex);
    if (existing) return existing.kind === kind ? existing : undefined;
    const index = row.blocks.length;
    const block: StreamBlock = { index, kind, text: "", startedAt: this.deps.clock.now(), done: false };
    let vm: BlockVM;
    if (kind === "tool") {
      const id = toolId ?? `${stream.rowId}:${contentIndex}`;
      const call = newToolCall(id, toolName ?? "tool");
      vm = { kind: "tool", call };
      block.toolId = id;
      this.toolRows.set(id, stream.rowId);
      this.tools.set(id, {
        rowId: stream.rowId,
        name: call.name,
        argsText: "",
        viewKey: "",
        lastPreviewAt: 0,
        finalPreview: false,
        tail: "",
      });
    } else {
      vm = kind === "text" ? { kind: "text", text: "", done: false } : { kind: "thinking", text: "", done: false };
    }
    stream.blocks.set(contentIndex, block);
    this.emit({ t: "block.add", rowId: stream.rowId, index, block: vm });
    return block;
  }

  private closeBlock(block: StreamBlock): void {
    if (block.done || !this.stream) return;
    block.done = true;
    if (block.kind === "thinking") {
      this.emit({
        t: "block.patch",
        rowId: this.stream.rowId,
        index: block.index,
        patch: { done: true, ms: this.deps.clock.now() - block.startedAt, estTokens: estimateTokens(block.text) },
      });
    } else if (block.kind === "text") {
      this.emit({ t: "block.patch", rowId: this.stream.rowId, index: block.index, patch: { done: true } });
    } else if (block.toolId) {
      this.finishToolArgs(block.toolId, undefined);
    }
  }

  private finishTextBlock(block: StreamBlock, content: string): void {
    if (!this.stream) return;
    const wasDone = block.done;
    const patch: Record<string, unknown> = {};
    if (content !== block.text) {
      patch.text = content;
      block.text = content;
    }
    if (!wasDone) {
      patch.done = true;
      if (block.kind === "thinking") {
        patch.ms = this.deps.clock.now() - block.startedAt;
        patch.estTokens = estimateTokens(content);
      }
    } else if (block.kind === "thinking" && patch.text !== undefined) {
      patch.estTokens = estimateTokens(content);
    }
    block.done = true;
    if (Object.keys(patch).length > 0)
      this.emit({ t: "block.patch", rowId: this.stream.rowId, index: block.index, patch });
  }

  private assistantEnd(message: AssistantMessage): void {
    const row = this.streamRow();
    const stream = this.stream;
    if (!row || !stream) {
      // No message_start seen: show the final message as it is.
      const id = this.nextId();
      const built = assistantRowFromMessage(id, message, this.ctx);
      built.perf = this.deps.run.assistantEnd(built.usage?.output);
      this.emit({ t: "row.add", row: built });
      indexTools(built, this.toolRows);
      for (const block of built.blocks) {
        if (block.kind !== "tool") continue;
        this.tools.set(block.call.id, {
          rowId: id,
          name: block.call.name,
          argsText: block.call.argsText,
          viewKey: "",
          lastPreviewAt: 0,
          finalPreview: false,
          tail: "",
        });
      }
      if (typeof message.timestamp === "number") this.pendingByKey.set(`assistant:${message.timestamp}`, id);
      this.stream = undefined;
      this.deps.onAssistantEnd?.(message);
      return;
    }
    const content = Array.isArray(message.content) ? message.content : [];
    content.forEach((block, contentIndex) => {
      if (isThinkingContent(block)) {
        const sb = this.ensureBlock(contentIndex, "thinking");
        if (!sb) return;
        this.finishTextBlock(sb, block.thinking);
        if (block.redacted)
          this.emit({ t: "block.patch", rowId: stream.rowId, index: sb.index, patch: { redacted: true } });
      } else if (isTextContent(block)) {
        const sb = this.ensureBlock(contentIndex, "text");
        if (sb) this.finishTextBlock(sb, block.text);
      } else if (isToolCall(block)) {
        const sb = this.ensureBlock(contentIndex, "tool", block.id, block.name);
        if (sb?.toolId) {
          sb.done = true;
          this.finishToolArgs(sb.toolId, block);
        }
      }
    });
    const status = assistantStatus(message.stopReason);
    const usage = usageVM(message.usage);
    const perf = this.deps.run.assistantEnd(usage?.output);
    const patch: Partial<AssistantRowVM> = { status: status === "streaming" ? "stop" : status, perf };
    if (usage) patch.usage = usage;
    const modelId = message.responseModel ?? message.model;
    if (typeof message.provider === "string" && typeof modelId === "string")
      patch.model = { provider: message.provider, id: modelId };
    if (status === "error" && message.errorMessage) patch.error = message.errorMessage;
    if (typeof message.timestamp === "number" && row.ts === undefined) {
      patch.ts = message.timestamp;
      this.pendingByKey.set(`assistant:${message.timestamp}`, stream.rowId);
    }
    this.emit({ t: "row.patch", id: stream.rowId, patch });
    if (status === "aborted" || status === "error") this.abortOpenTools(stream.rowId, ["args", "pending"]);
    this.stream = undefined;
    this.deps.onAssistantEnd?.(message);
  }

  /** Ends a stream that never got its `message_end` (a new message started, abort, crash). */
  private closeStream(status: "aborted"): void {
    const row = this.streamRow();
    const stream = this.stream;
    this.stream = undefined;
    if (!row || !stream || row.status !== "streaming") return;
    for (const block of stream.blocks.values()) {
      if (block.done || block.kind === "tool") continue;
      block.done = true;
      this.emit({ t: "block.patch", rowId: stream.rowId, index: block.index, patch: { done: true } });
    }
    this.emit({ t: "row.patch", id: stream.rowId, patch: { status } });
    this.abortOpenTools(stream.rowId, ["args", "pending", "running", "approval"]);
  }

  private abortOpenTools(rowId: RowId, phases: ToolCallVM["phase"][]): void {
    const row = this.rows[findRowIndex(this.rows, rowId)];
    if (row?.kind !== "assistant") return;
    const visit = (call: ToolCallVM) => {
      if (phases.includes(call.phase)) {
        // A provisional diff of a call that will not run describes nothing: it goes.
        const clear: ToolClearKey[] = isProvisional(call) ? ["approvalId", "preview"] : ["approvalId"];
        this.emit({ t: "tool.patch", rowId, toolId: call.id, patch: { phase: "aborted" }, clear });
      }
      for (const child of call.children ?? []) visit(child);
    };
    for (const block of row.blocks) if (block.kind === "tool") visit(block.call);
  }

  /** The run ended (settled, stopped, or the process died): nothing is streaming or running any more. */
  finishRun(interrupted: boolean): void {
    this.files.clear();
    this.closeStream("aborted");
    if (!interrupted) return;
    for (const row of this.rows) {
      if (row.kind === "assistant") this.abortOpenTools(row.id, ["args", "pending", "running", "approval"]);
      if (row.kind === "userBash" && row.running) {
        this.emit({ t: "row.patch", id: row.id, patch: { running: false, cancelled: true } });
      }
      if (row.kind === "compaction" && row.running) {
        this.emit({ t: "row.patch", id: row.id, patch: { running: false } });
      }
    }
    this.compactionRowId = undefined;
  }

  // --- tool arguments ------------------------------------------------------------------------

  private toolArgsDelta(toolId: ToolCallId, delta: string): void {
    const stream = this.tools.get(toolId);
    if (!stream) return;
    stream.argsText += delta;
    this.emit({ t: "tool.patch", rowId: stream.rowId, toolId, appendArgs: delta });
    let args: unknown;
    try {
      args = parsePartialJson(stream.argsText);
    } catch {
      return;
    }
    this.updateView(toolId, stream, args);
    const now = this.deps.clock.now();
    if (now - stream.lastPreviewAt >= PREVIEW_INTERVAL_MS) {
      stream.lastPreviewAt = now;
      this.provisionalPreview(toolId, stream, args);
    }
  }

  private updateView(toolId: ToolCallId, stream: ToolStream, args: unknown): void {
    const found = this.getTool(toolId);
    if (!found) return;
    const view = deriveView(stream.name, found.call.kind, args, this.deps.paths);
    const key = safeJson(view);
    if (key === stream.viewKey) return;
    stream.viewKey = key;
    const patch: ToolPatch = { title: view.title };
    if (view.file) patch.file = view.file;
    if (view.meta !== undefined && found.call.kind !== "edit" && found.call.kind !== "write") patch.meta = view.meta;
    this.emit({ t: "tool.patch", rowId: stream.rowId, toolId, patch });
  }

  /** Arguments are complete: parse them, derive the header and preview, phase `pending`. */
  private finishToolArgs(toolId: ToolCallId, toolCall: ToolCall | undefined): void {
    const stream = this.tools.get(toolId);
    const found = this.getTool(toolId);
    if (!stream || !found) return;
    let args: unknown = toolCall?.arguments;
    if (args === undefined) {
      try {
        args = stream.argsText === "" ? {} : JSON.parse(stream.argsText);
      } catch {
        try {
          args = parsePartialJson(stream.argsText);
        } catch {
          args = undefined;
        }
      }
    }
    const patch: ToolPatch = {};
    if (found.call.argsText === "" && args !== undefined) {
      const text = safeJson(args);
      patch.argsText = text;
      stream.argsText = text;
    }
    const kept = argsForView(args);
    if (kept !== undefined) patch.args = kept;
    if (toolCall && toolCall.name !== found.call.name) {
      patch.name = toolCall.name;
      stream.name = toolCall.name;
    }
    const preview = codePreview(found.call.kind, args);
    if (preview && !stream.finalPreview) patch.preview = preview;
    if (found.call.phase === "args") patch.phase = "pending";
    if (Object.keys(patch).length > 0) this.emit({ t: "tool.patch", rowId: stream.rowId, toolId, patch });
    this.updateView(toolId, stream, args);
    this.provisionalPreview(toolId, stream, args);
  }

  /** Edit / write previews computed from the arguments and the file on disk. Marked `final: false`. */
  private provisionalPreview(toolId: ToolCallId, stream: ToolStream, args: unknown): void {
    if (stream.finalPreview || args === null || typeof args !== "object") return;
    const found = this.getTool(toolId);
    if (!found || (found.call.kind !== "edit" && found.call.kind !== "write") || !found.call.file?.abs) return;
    const file = found.call.file;
    const abs = file.abs ?? "";
    const cached = this.files.get(abs);
    if (cached instanceof Promise) return;
    if (!this.files.has(abs)) {
      const reader = this.deps.readFile;
      if (!reader) return;
      const pending = reader(abs)
        .catch(() => undefined)
        .then((content) => {
          this.files.set(abs, content);
          const current = this.getTool(toolId);
          if (current && (current.call.phase === "args" || current.call.phase === "pending")) {
            this.provisionalPreview(toolId, stream, current.call.args ?? safeParse(stream.argsText));
          }
        });
      this.files.set(abs, pending);
      return;
    }
    if (cached === undefined) return;
    const a = args as { content?: unknown; edits?: unknown };
    let after: string | undefined;
    if (found.call.kind === "write") {
      if (typeof a.content === "string") after = a.content;
    } else if (typeof cached === "string" && Array.isArray(a.edits)) {
      after = applyEditsLoosely(cached, a.edits as { oldText?: unknown; newText?: unknown }[]);
    }
    if (after === undefined) return;
    const diff = diffContents(file, cached, after);
    this.emit({
      t: "tool.patch",
      rowId: stream.rowId,
      toolId,
      patch: { preview: { t: "diff", diff, final: false }, meta: diffMeta(diff) },
    });
  }

  // --- tool execution ------------------------------------------------------------------------

  private toolStart(event: PiEventOf<"tool_execution_start">): void {
    const now = this.deps.clock.now();
    this.deps.run.toolStart();
    if (event.parentToolCallId !== undefined) {
      const rowId = this.toolRows.get(event.parentToolCallId);
      if (rowId === undefined || !this.isLoaded(rowId)) {
        this.deps.logger.warn(`nested tool call ${event.toolCallId}: parent ${event.parentToolCallId} not found`);
        return;
      }
      const child = this.callFromArgs(event.toolCallId, event.toolName, event.args);
      child.phase = "running";
      child.t0 = now;
      this.toolRows.set(event.toolCallId, rowId);
      this.tools.set(event.toolCallId, {
        rowId,
        name: event.toolName,
        argsText: child.argsText,
        viewKey: "",
        lastPreviewAt: 0,
        finalPreview: false,
        tail: "",
      });
      this.emit({ t: "tool.child", rowId, parentId: event.parentToolCallId, child });
      return;
    }
    let found = this.getTool(event.toolCallId);
    if (!found) {
      // The call was not streamed (or its row is gone): attach it to the latest assistant row.
      const row = [...this.rows].reverse().find((r) => r.kind === "assistant");
      if (row?.kind !== "assistant") {
        this.deps.logger.warn(`tool call ${event.toolCallId} has no assistant row`);
        return;
      }
      const call = this.callFromArgs(event.toolCallId, event.toolName, event.args);
      this.emit({ t: "block.add", rowId: row.id, index: row.blocks.length, block: { kind: "tool", call } });
      this.toolRows.set(event.toolCallId, row.id);
      this.tools.set(event.toolCallId, {
        rowId: row.id,
        name: event.toolName,
        argsText: call.argsText,
        viewKey: "",
        lastPreviewAt: 0,
        finalPreview: false,
        tail: "",
      });
      found = this.getTool(event.toolCallId);
      if (!found) return;
    }
    const patch: ToolPatch = { t0: now };
    if (found.call.phase === "args" || found.call.phase === "pending") patch.phase = "running";
    if (found.call.args === undefined) {
      const kept = argsForView(event.args);
      if (kept !== undefined) patch.args = kept;
    }
    this.emit({ t: "tool.patch", rowId: found.rowId, toolId: event.toolCallId, patch });
  }

  private callFromArgs(id: ToolCallId, name: string, args: unknown): ToolCallVM {
    const call = newToolCall(id, name);
    const view = deriveView(name, call.kind, args, this.deps.paths);
    call.title = view.title;
    if (view.meta !== undefined) call.meta = view.meta;
    if (view.file !== undefined) call.file = view.file;
    call.argsText = args === undefined ? "" : safeJson(args);
    const kept = argsForView(args);
    if (kept !== undefined) call.args = kept;
    const preview = codePreview(call.kind, args);
    if (preview) call.preview = preview;
    call.phase = "pending";
    return call;
  }

  private toolUpdate(event: PiEventOf<"tool_execution_update">): void {
    const found = this.getTool(event.toolCallId);
    const stream = this.tools.get(event.toolCallId);
    if (!found || !stream || found.call.kind !== "bash") return;
    const text = contentText(event.partialResult?.content as unknown[] | undefined);
    if (text === stream.tail) return;
    if (text.startsWith(stream.tail) && found.call.preview?.t === "terminal") {
      const append = text.slice(stream.tail.length);
      stream.tail = text;
      this.emit({ t: "tool.patch", rowId: found.rowId, toolId: event.toolCallId, appendTail: append });
      return;
    }
    stream.tail = text;
    this.emit({
      t: "tool.patch",
      rowId: found.rowId,
      toolId: event.toolCallId,
      patch: { preview: { t: "terminal", tail: trimTail(text, UI_LIMITS.terminalTailChars) } },
    });
  }

  private toolEnd(event: PiEventOf<"tool_execution_end">): void {
    const found = this.getTool(event.toolCallId);
    if (!found) {
      this.deps.onToolEnd?.(event);
      return;
    }
    const raw = {
      content: event.result?.content,
      details: event.result?.details,
      structuredContent: event.result?.structuredContent,
      isError: event.isError,
    };
    const patch = this.resultPatch(found.call, raw);
    const stream = this.tools.get(event.toolCallId);
    if (stream) stream.resultKey = resultKey(raw.content, raw.isError);
    const clear: ToolClearKey[] = [];
    if (found.call.phase === "denied" || found.call.phase === "aborted") delete patch.phase;
    else patch.phase = event.isError ? "error" : "done";
    if (found.call.approvalId !== undefined) clear.push("approvalId");
    if (patch.preview === undefined && isProvisional(found.call)) {
      this.settleProvisional(found.call, stream, !event.isError, patch, clear);
    }
    // The call may have changed files: contents read for other previews are no longer reliable.
    if (!READ_ONLY_KINDS.has(found.call.kind)) this.files.clear();
    patch.t1 = this.deps.clock.now();
    if (found.call.t0 === undefined && typeof event.durationMs === "number") patch.t0 = patch.t1 - event.durationMs;
    this.emit({
      t: "tool.patch",
      rowId: found.rowId,
      toolId: event.toolCallId,
      patch,
      ...(clear.length > 0 ? { clear } : {}),
    });
    this.deps.onToolEnd?.(event);
  }

  /**
   * A call ended while its preview was still the provisional one, computed while its arguments streamed (no gate
   * gave an exact preview: Auto mode without checkpoints, or no dry run). A write whose file was read in this run,
   * before any call that could change it ended, gets the diff of that content and what it wrote. Otherwise the
   * preview goes, and the card shows the result as it does after a reload.
   */
  private settleProvisional(
    call: ToolCallVM,
    stream: ToolStream | undefined,
    succeeded: boolean,
    patch: ToolPatch,
    clear: ToolClearKey[],
  ): void {
    const before = call.file?.abs === undefined ? undefined : this.files.get(call.file.abs);
    const args = (call.args ?? (stream ? safeParse(stream.argsText) : undefined)) as { content?: unknown } | undefined;
    const content = args?.content;
    if (succeeded && call.kind === "write" && call.file && typeof content === "string") {
      if (before === null || typeof before === "string") {
        const diff = diffContents(call.file, before, content);
        patch.preview = { t: "diff", diff, final: true };
        patch.meta = diffMeta(diff);
        if (stream) stream.finalPreview = true;
        return;
      }
    }
    clear.push("preview");
    const view = deriveView(call.name, call.kind, args, this.deps.paths);
    if (patch.meta === undefined) {
      if (view.meta !== undefined) patch.meta = view.meta;
      else clear.push("meta");
    }
  }

  private resultPatch(
    call: ToolCallVM,
    raw: { content: unknown; details?: unknown; structuredContent?: unknown; isError: boolean },
  ): ToolPatch {
    const view = buildResult(call.kind, raw, this.deps.bodies, {
      args: call.args,
      ...(call.file ? { file: call.file } : {}),
    });
    const patch: ToolPatch = { result: view.result };
    if (view.meta !== undefined) patch.meta = view.meta;
    if (view.preview !== undefined && call.preview === undefined) patch.preview = view.preview;
    const details = raw.details as { patch?: unknown } | undefined;
    if (call.kind === "edit" && !raw.isError && typeof details?.patch === "string" && call.file) {
      const diff = diffFromPatch(call.file, details.patch);
      if (diff) {
        patch.preview = { t: "diff", diff, final: true };
        patch.meta = diffMeta(diff);
        const stream = this.tools.get(call.id);
        if (stream) stream.finalPreview = true;
      }
    }
    return patch;
  }

  /** The persisted tool result: authoritative content (extensions may have changed it after execution). */
  private toolResultMessage(message: ToolResultMessage): void {
    const found = this.getTool(message.toolCallId);
    if (!found) return;
    const stream = this.tools.get(message.toolCallId);
    const key = resultKey(message.content, message.isError);
    if (stream?.resultKey === key && found.call.result) {
      if (message.nestedCalls && !found.call.children) this.attachNested(found.rowId, found.call, message);
      return;
    }
    if (stream) stream.resultKey = key;
    const patch = this.resultPatch(found.call, {
      content: message.content,
      details: message.details,
      isError: message.isError,
    });
    if (found.call.phase !== "denied" && found.call.phase !== "aborted")
      patch.phase = message.isError ? "error" : "done";
    this.emit({ t: "tool.patch", rowId: found.rowId, toolId: message.toolCallId, patch });
    if (message.nestedCalls && !found.call.children) this.attachNested(found.rowId, found.call, message);
  }

  private attachNested(rowId: RowId, call: ToolCallVM, message: ToolResultMessage): void {
    const withChildren = toolCallWithResult(call, message, { ...this.ctx });
    if (!withChildren.children) return;
    this.emit({
      t: "tool.patch",
      rowId,
      toolId: call.id,
      patch: { children: withChildren.children, childrenResultsPersisted: false },
    });
    for (const child of withChildren.children) this.toolRows.set(child.id, rowId);
  }

  // --- compaction ------------------------------------------------------------------------------

  private compactionStart(reason: CompactionRowVM["reason"]): void {
    this.deps.run.compactionStart();
    const row: CompactionRowVM = {
      kind: "compaction",
      id: this.nextId(),
      reason,
      summary: "",
      running: true,
      ts: this.deps.clock.now(),
    };
    this.compactionRowId = row.id;
    this.emit({ t: "row.add", row });
  }

  private compactionEnd(event: PiEventOf<"compaction_end">): void {
    const rowId = this.compactionRowId;
    this.compactionRowId = undefined;
    if (rowId === undefined || !this.isLoaded(rowId)) return;
    const current = this.rows[findRowIndex(this.rows, rowId)];
    if (current?.kind !== "compaction") return;
    if (!event.result) {
      if (event.aborted) this.emit({ t: "row.remove", id: rowId });
      else
        this.emit({
          t: "row.patch",
          id: rowId,
          patch: { running: false, error: event.errorMessage ?? "Compaction failed" },
        });
      return;
    }
    const result = event.result;
    const done: CompactionRowVM = {
      ...current,
      reason: event.reason,
      running: false,
      summary: result.summary,
      tokensBefore: result.tokensBefore,
    };
    if (typeof result.estimatedTokensAfter === "number") done.tokensAfter = result.estimatedTokensAfter;
    if (current.entryId === undefined) this.pendingCompactions.push(rowId);
    this.placeCompaction(done, result.firstKeptEntryId);
  }

  /** Moves the divider before the first kept row and dims everything before it. */
  private placeCompaction(row: CompactionRowVM, firstKept: EntryId): void {
    const keptRowId = this.entryRows.get(firstKept);
    const keptLoaded = keptRowId !== undefined ? findRowIndex(this.rows, keptRowId) : -1;
    const ownIndex = findRowIndex(this.rows, row.id);
    if (keptRowId !== undefined && keptLoaded !== -1 && keptLoaded < ownIndex) {
      this.emit({ t: "row.remove", id: row.id }, { t: "row.add", row, before: keptRowId });
      const rows = this.rows;
      const keptAt = findRowIndex(rows, keptRowId);
      for (let i = 0; i < keptAt - 1; i++) {
        const r = rows[i];
        if (r && r.inContext !== false && r.id !== row.id)
          this.emit({ t: "row.patch", id: r.id, patch: { inContext: false } });
      }
      this.dimHistory(this.loadedFrom);
      return;
    }
    const hiddenAt =
      keptRowId === undefined ? -1 : this.history.findIndex((r, i) => i < this.loadedFrom && r.id === keptRowId);
    if (hiddenAt !== -1) {
      this.emit({ t: "row.remove", id: row.id });
      this.history.splice(hiddenAt, 0, row);
      this.loadedFrom += 1;
      this.dimHistory(hiddenAt);
      this.emit({ t: "set", key: "page", value: this.page() });
      return;
    }
    // The kept entry is unknown (or the compaction kept nothing): finish the divider where it is.
    this.emit({ t: "row.replace", id: row.id, row });
    if (keptRowId === undefined) {
      const at = findRowIndex(this.rows, row.id);
      for (let i = 0; i < at; i++) {
        const r = this.rows[i];
        if (r && r.inContext !== false) this.emit({ t: "row.patch", id: r.id, patch: { inContext: false } });
      }
      this.dimHistory(this.loadedFrom);
    }
  }

  private dimHistory(end: number): void {
    for (let i = 0; i < end; i++) {
      const row = this.history[i];
      if (row && row.inContext !== false && row.kind !== "compaction") this.history[i] = { ...row, inContext: false };
    }
  }

  private entryAppended(entry: SessionEntry): void {
    if (entry.type === "context_edit") this.applyContextEdit(entry);
  }

  private applyContextEdit(entry: SessionEntry): void {
    const target = String((entry as { targetId?: unknown }).targetId);
    const rowId = this.entryRows.get(target);
    if (rowId === undefined) return;
    if ((entry as { replacement?: unknown }).replacement === null) this.patchRow(rowId, { inContext: false });
    else this.patchRow(rowId, {}, ["inContext"]);
  }

  // ---------------------------------------------------------------------------------------------
  // Reconciliation with persisted entries
  // ---------------------------------------------------------------------------------------------

  /**
   * Applies entries appended since the last cursor. Returns "reload" when they do not continue the branch
   * this transcript shows (the session tree moved), in which case the caller rebuilds from scratch.
   */
  reconcile(entries: readonly SessionEntry[], leafId: EntryId | null): "ok" | "reload" {
    if (entries.length > 0 && this.branch.size > 0) {
      const first = entries[0];
      if (first && first.parentId !== null && !this.branch.has(first.parentId) && first.parentId !== this.leaf) {
        return "reload";
      }
    }
    let cursor = this.cursorStart();
    const ctx = this.ctx;
    const state = { sawMessage: true, tools: new Map<ToolCallId, ToolCallVM>(), siblings: () => undefined };
    for (const entry of entries) {
      this.branch.add(entry.id);
      const matched = this.matchEntry(entry);
      if (matched === "handled") continue;
      if (matched !== undefined) {
        this.entryRows.set(entry.id, matched);
        this.patchRow(matched, { entryId: entry.id, ...userRowTime(entry) });
        const at = findRowIndex(this.rows, matched);
        if (at !== -1) cursor = Math.max(cursor, at + 1);
        continue;
      }
      const row = entryRow(entry, ctx, state);
      if (!row) continue;
      const before = this.rows[cursor];
      this.emit(before ? { t: "row.add", row, before: before.id } : { t: "row.add", row });
      this.entryRows.set(entry.id, row.id);
      if (row.kind === "assistant") indexTools(row, this.toolRows);
      cursor = findRowIndex(this.rows, row.id) + 1;
    }
    if (entries.length > 0) this.lastEntry = entries[entries.length - 1]?.id;
    this.leaf = leafId;
    return "ok";
  }

  /** Index after the last row that already has its entry. */
  private cursorStart(): number {
    const rows = this.rows;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]?.entryId !== undefined) return i + 1;
    return 0;
  }

  /** Finds the live row for an entry. "handled" means the entry was applied without a row of its own. */
  private matchEntry(entry: SessionEntry): RowId | "handled" | undefined {
    switch (entry.type) {
      case "message": {
        const message = (entry as { message: AgentMessage }).message;
        if (message.role === "toolResult") {
          this.resultEntry(entry.id, message as ToolResultMessage);
          return "handled";
        }
        if (message.role === "bashExecution") {
          const command = String((message as { command?: unknown }).command);
          const at = this.pendingBash.findIndex((p) => p.command === command);
          if (at === -1) return undefined;
          const [hit] = this.pendingBash.splice(at, 1);
          return hit?.rowId;
        }
        const key = `${message.role}:${String(message.timestamp)}`;
        const rowId = this.pendingByKey.get(key);
        if (rowId === undefined) return undefined;
        this.pendingByKey.delete(key);
        return rowId;
      }
      case "custom_message": {
        const customType = String((entry as { customType?: unknown }).customType);
        const at = this.pendingCustom.findIndex((p) => p.customType === customType);
        if (at === -1) return undefined;
        return this.pendingCustom.splice(at, 1)[0]?.rowId;
      }
      case "compaction":
        // Pi persists the entry just before `compaction_end`; a reconciliation can see it first.
        return this.pendingCompactions.shift() ?? this.compactionRowId;
      case "model_change":
      case "thinking_level_change": {
        const code: NoticeCode = entry.type === "model_change" ? "modelChanged" : "thinkingChanged";
        const at = this.pendingNotices.findIndex((p) => p.code === code);
        if (at === -1) return undefined;
        return this.pendingNotices.splice(at, 1)[0]?.rowId;
      }
      case "label": {
        const target = this.entryRows.get(String((entry as { targetId?: unknown }).targetId));
        const label = (entry as { label?: unknown }).label;
        if (target !== undefined) {
          if (typeof label === "string") this.patchRow(target, { label });
          else this.patchRow(target, {}, ["label"]);
        }
        return "handled";
      }
      case "context_edit":
        this.applyContextEdit(entry);
        return "handled";
      default:
        return undefined;
    }
  }

  private resultEntry(entryId: EntryId, message: ToolResultMessage): void {
    const found = this.getTool(message.toolCallId);
    if (!found) return;
    if (found.call.result) {
      if (found.call.result.entryId !== entryId) {
        this.emit({
          t: "tool.patch",
          rowId: found.rowId,
          toolId: message.toolCallId,
          patch: { result: { ...found.call.result, entryId } },
        });
      }
    } else {
      const next = toolCallWithResult(found.call, message, this.ctx, entryId);
      const patch: ToolPatch = { phase: next.phase };
      if (next.result) patch.result = next.result;
      if (next.meta !== undefined) patch.meta = next.meta;
      if (next.denied) patch.denied = next.denied;
      if (next.preview && !found.call.preview) patch.preview = next.preview;
      this.emit({ t: "tool.patch", rowId: found.rowId, toolId: message.toolCallId, patch });
    }
    // Long arguments are kept out of later snapshots once the call is settled.
    const args = found.call.argsText;
    if (args.length > UI_LIMITS.inlineArgsBytes && !found.call.argsRef) {
      this.emit({
        t: "tool.patch",
        rowId: found.rowId,
        toolId: message.toolCallId,
        patch: { argsText: args.slice(0, UI_LIMITS.inlineArgsBytes), argsRef: this.deps.bodies.defer(args) },
      });
    }
  }
}

/**
 * A user row's time is its rewind point. A live row has the message's own time, which for a steer or follow-up is
 * when it was queued, not when it was delivered: take the entry's time, as a reload does (correctness review F7).
 */
function userRowTime(entry: SessionEntry): { ts?: number } {
  if (entry.type !== "message" || (entry as { message?: { role?: unknown } }).message?.role !== "user") return {};
  const ts = Date.parse(entry.timestamp);
  return Number.isFinite(ts) ? { ts } : {};
}

/** The call shows a diff computed while its arguments streamed, not an exact one. */
function isProvisional(call: ToolCallVM): boolean {
  return call.preview?.t === "diff" && !call.preview.final;
}

function safeParse(text: string): unknown {
  try {
    return parsePartialJson(text);
  } catch {
    return undefined;
  }
}

/** A fingerprint of a result, not the result itself: images and long outputs are not kept twice. */
function resultKey(content: unknown, isError: boolean): string {
  return `${isError ? "E" : "O"}:${contentKey(safeJson(content))}`;
}

/**
 * Where the page that ends before `end` starts: at most `UI_LIMITS.pageTurns` turns (a turn starts at a
 * user row) and about `UI_LIMITS.pageBytes`, but always at least one turn.
 */
export function pageStart(rows: readonly RowVM[], end: number): number {
  let turns = 0;
  let bytes = 0;
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    bytes += safeJson(row).length;
    start = i;
    if (row.kind === "user") {
      turns += 1;
      if (turns >= UI_LIMITS.pageTurns || bytes >= UI_LIMITS.pageBytes) break;
    }
  }
  return start;
}
