// Session entries (`get_entries`) → transcript rows. Pure apart from the body store, which keeps large bodies
// and image bytes out of the rows.
//
// Only the active branch (leaf → root) is shown, like Pi's own UI. Rows built here use ids derived from the
// entry id (`e:<entryId>`), so webview state keyed by row id survives a reload of the same session.

import { estimateTokens } from "@shared/budget";
import type { EntryId, ToolCallId } from "@shared/protocol/common";
import {
  type AgentMessage,
  type AssistantMessage,
  type BashExecutionMessage,
  contentText,
  isImageContent,
  isKnownEntry,
  isTextContent,
  isThinkingContent,
  isToolCall,
  type NestedToolCallRecord,
  type SessionEntry,
  type SystemMessage,
  type ToolCall,
  type ToolResultMessage,
  type UserMessage,
} from "@shared/protocol/pi-rpc";
import {
  type AssistantRowVM,
  type AttachmentVM,
  type BlockVM,
  type CompactionRowVM,
  type CustomRowVM,
  type NoticeRowVM,
  type RowId,
  type RowVM,
  type SystemRowVM,
  type ToolCallVM,
  UI_LIMITS,
  type UserBashRowVM,
  type UserRowVM,
} from "@shared/protocol/viewmodel";
import { parseSentPrompt, sentAttachments } from "../ide/sentPrompt";
import { type BodyStore, safeJson } from "./bodies";
import { diffFromPatch, diffMeta } from "./diffs";
import {
  argsForView,
  buildResult,
  codePreview,
  deriveView,
  languageOf,
  newToolCall,
  type PathContext,
  recognizeDenial,
} from "./tools";

export interface BuildContext extends PathContext {
  bodies: BodyStore;
}

export function rowIdForEntry(entryId: EntryId): RowId {
  return `e:${entryId}`;
}

export interface BuiltTranscript {
  rows: RowVM[];
  /** Tool call id → id of the row holding it (nested calls included). */
  toolRows: Map<ToolCallId, RowId>;
  /** Entry id → row id, for rows on the branch. */
  entryRows: Map<EntryId, RowId>;
  /** Entry ids on the active branch. */
  branch: Set<EntryId>;
  /** Last entry in append order: the cursor for the next `get_entries(since)`. */
  lastEntryId: EntryId | undefined;
  leafId: EntryId | null;
  sessionName: string | undefined;
}

/** Maps a full entry list to rows for the branch that ends at `leafId`. */
export function buildTranscript(
  entries: readonly SessionEntry[],
  leafId: EntryId | null,
  ctx: BuildContext,
): BuiltTranscript {
  const byId = new Map<EntryId, SessionEntry>();
  const children = new Map<EntryId | null, SessionEntry[]>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    const list = children.get(entry.parentId) ?? [];
    list.push(entry);
    children.set(entry.parentId, list);
  }

  // Active branch, root first.
  const path: SessionEntry[] = [];
  const seen = new Set<EntryId>();
  for (let id = leafId; id !== null && id !== undefined; ) {
    const entry = byId.get(id);
    if (!entry || seen.has(id)) break;
    seen.add(id);
    path.push(entry);
    id = entry.parentId;
  }
  path.reverse();
  const pathIndex = new Map(path.map((entry, index) => [entry.id, index]));

  // Context: the latest compaction on the path hides what precedes its first kept entry.
  let contextStart = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i];
    if (entry?.type === "compaction") {
      const kept = pathIndex.get(String((entry as { firstKeptEntryId?: unknown }).firstKeptEntryId));
      contextStart = kept === undefined ? i : Math.min(kept, i);
      break;
    }
  }
  const omitted = new Set<EntryId>();
  for (const entry of path) {
    if (entry.type !== "context_edit") continue;
    const target = String((entry as { targetId?: unknown }).targetId);
    if ((entry as { replacement?: unknown }).replacement === null) omitted.add(target);
    else omitted.delete(target);
  }

  // Labels apply wherever the target is; the latest label entry wins.
  const labels = new Map<EntryId, string | undefined>();
  let sessionName: string | undefined;
  for (const entry of entries) {
    if (entry.type === "label") {
      const label = (entry as { label?: unknown }).label;
      labels.set(String((entry as { targetId?: unknown }).targetId), typeof label === "string" ? label : undefined);
    } else if (entry.type === "session_info") {
      const name = (entry as { name?: unknown }).name;
      sessionName = typeof name === "string" && name !== "" ? name : undefined;
    }
  }

  const out: BuiltTranscript = {
    rows: [],
    toolRows: new Map(),
    entryRows: new Map(),
    branch: new Set(path.map((e) => e.id)),
    lastEntryId: entries[entries.length - 1]?.id,
    leafId,
    sessionName,
  };

  const items: { pathIndex: number; row: RowVM }[] = [];
  const tools = new Map<ToolCallId, ToolCallVM>();
  let sawMessage = false;
  path.forEach((entry, index) => {
    if (entry.type === "message") sawMessage = true;
    const row = entryRow(entry, ctx, { sawMessage, tools, siblings: (e) => userSiblings(e, children) });
    if (!row) return;
    if (index < contextStart || omitted.has(entry.id)) row.inContext = false;
    const label = labels.get(entry.id);
    if (label !== undefined) row.label = label;
    items.push({ pathIndex: index, row });
  });

  // A compaction divider goes before the first entry it kept.
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item?.row.kind !== "compaction") continue;
    const entry = path[item.pathIndex] as { firstKeptEntryId?: unknown };
    const kept = pathIndex.get(String(entry.firstKeptEntryId));
    if (kept === undefined || kept >= item.pathIndex) continue;
    const target = items.findIndex((other) => other.pathIndex >= kept);
    if (target === -1 || target >= i) continue;
    items.splice(i, 1);
    items.splice(target, 0, item);
  }

  for (const { row } of items) {
    out.rows.push(row);
    if (row.entryId !== undefined) out.entryRows.set(row.entryId, row.id);
    if (row.kind === "assistant") indexTools(row, out.toolRows);
  }
  return out;
}

export function indexTools(row: AssistantRowVM, into: Map<ToolCallId, RowId>): void {
  const visit = (call: ToolCallVM) => {
    into.set(call.id, row.id);
    for (const child of call.children ?? []) visit(child);
  };
  for (const block of row.blocks) if (block.kind === "tool") visit(block.call);
}

function userSiblings(
  entry: SessionEntry,
  children: Map<EntryId | null, SessionEntry[]>,
): { index: number; count: number } | undefined {
  const siblings = (children.get(entry.parentId) ?? []).filter(
    (e) => e.type === "message" && (e as { message?: { role?: unknown } }).message?.role === "user",
  );
  if (siblings.length < 2) return undefined;
  return { index: siblings.findIndex((e) => e.id === entry.id) + 1, count: siblings.length };
}

interface EntryRowState {
  /** A message entry was seen earlier on the path (model and thinking entries before it are setup noise). */
  sawMessage: boolean;
  /** Tool calls built so far, so tool results can attach to them. */
  tools: Map<ToolCallId, ToolCallVM>;
  siblings(entry: SessionEntry): { index: number; count: number } | undefined;
}

/**
 * One entry → one row, or null for entries that are not shown (or that update an earlier row, like tool
 * results, which are attached to their call through `state.tools`).
 */
export function entryRow(entry: SessionEntry, ctx: BuildContext, state: EntryRowState): RowVM | null {
  const id = rowIdForEntry(entry.id);
  const ts = Date.parse(entry.timestamp);
  const withBase = <T extends RowVM>(row: T): T => {
    row.entryId = entry.id;
    if (Number.isFinite(ts)) row.ts = ts;
    return row;
  };
  if (!isKnownEntry(entry)) return null;
  switch (entry.type) {
    case "message": {
      const message = entry.message;
      if (message.role === "toolResult") {
        const result = message as ToolResultMessage;
        const call = state.tools.get(result.toolCallId);
        if (call) Object.assign(call, toolCallWithResult(call, result, ctx, entry.id));
        return null;
      }
      const row = messageRow(id, message, ctx);
      if (!row) return null;
      if (row.kind === "user") {
        const branch = state.siblings(entry);
        if (branch) row.branch = branch;
      }
      if (row.kind === "assistant") {
        for (const block of row.blocks) if (block.kind === "tool") state.tools.set(block.call.id, block.call);
      }
      return withBase(row);
    }
    case "compaction":
      return withBase<CompactionRowVM>({
        kind: "compaction",
        id,
        reason: "threshold",
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        running: false,
      });
    case "branch_summary":
      return withBase({ kind: "branchSummary", id, summary: entry.summary });
    case "custom_message":
      return withBase<CustomRowVM>(customRow(id, entry.customType, entry.content, entry.display, entry.details));
    case "model_change":
      if (!state.sawMessage) return null;
      return withBase<NoticeRowVM>({
        kind: "notice",
        id,
        level: "info",
        code: "modelChanged",
        params: { provider: entry.provider, model: entry.modelId },
      });
    case "thinking_level_change":
      if (!state.sawMessage) return null;
      return withBase<NoticeRowVM>({
        kind: "notice",
        id,
        level: "info",
        code: "thinkingChanged",
        params: { level: entry.thinkingLevel },
      });
    default:
      // custom (extension state), usage, label, session_info, context_edit: no row of their own.
      return null;
  }
}

/** A message (from an entry or a live event) → row. Tool results are not rows. */
export function messageRow(id: RowId, message: AgentMessage, ctx: BuildContext): RowVM | null {
  switch (message.role) {
    case "user":
      return userRow(id, message as UserMessage, ctx);
    case "assistant":
      return assistantRow(id, message as AssistantMessage, ctx);
    case "system":
      return systemRow(id, message as SystemMessage, ctx);
    case "bashExecution":
      return bashRow(id, message as BashExecutionMessage, ctx);
    case "custom": {
      const m = message as { customType?: unknown; content?: unknown; display?: unknown; details?: unknown };
      return customRow(
        id,
        typeof m.customType === "string" ? m.customType : "custom",
        m.content as string | unknown[],
        m.display !== false,
        m.details,
      );
    }
    case "branchSummary":
      return { kind: "branchSummary", id, summary: String((message as { summary?: unknown }).summary ?? "") };
    case "compactionSummary": {
      const m = message as { summary?: unknown; tokensBefore?: unknown };
      const row: CompactionRowVM = {
        kind: "compaction",
        id,
        reason: "threshold",
        summary: String(m.summary ?? ""),
        running: false,
      };
      if (typeof m.tokensBefore === "number") row.tokensBefore = m.tokensBefore;
      return row;
    }
    case "toolResult":
      return null;
    default: {
      // A role we do not know: show it rather than hide it.
      const m = message as { content?: unknown };
      return customRow(id, message.role, (m.content as string | unknown[]) ?? safeJson(message), true, undefined);
    }
  }
}

export function userRow(id: RowId, message: UserMessage, ctx: BuildContext): UserRowVM {
  const sentText = contentText(message.content as string | unknown[]);
  // A message sent with attachments stores only the expanded text: take the typed text and the chips back out of it
  // (src/host/ide/sentPrompt.ts), so that a reloaded row looks like the live one. A live row gets the exact chips
  // from the tray right after (Tray.userRowPatch).
  const sent = parseSentPrompt(sentText);
  const text = sent?.typed ?? sentText;
  const attachments: AttachmentVM[] = sent ? sentAttachments(`${id}:att`, sent.chips, ctx.cwd) : [];
  if (Array.isArray(message.content)) {
    let n = 0;
    for (const block of message.content) {
      if (!isImageContent(block)) continue;
      n++;
      const image = ctx.bodies.image(block.data, block.mimeType);
      attachments.push({
        id: `${id}:img${n}`,
        kind: "image",
        label: `image ${n}`,
        image,
        state: "on",
        origin: "user",
        inline: true,
      });
    }
  }
  const row: UserRowVM = { kind: "user", id, text, sentText, attachments, via: "prompt" };
  if (typeof message.timestamp === "number") row.ts = message.timestamp;
  return row;
}

export function assistantRow(id: RowId, message: AssistantMessage, ctx: BuildContext): AssistantRowVM {
  const blocks: BlockVM[] = [];
  for (const block of message.content ?? []) {
    if (isThinkingContent(block)) {
      const thinking: BlockVM = {
        kind: "thinking",
        text: block.thinking,
        done: true,
        estTokens: estimateTokens(block.thinking),
      };
      if (block.redacted) thinking.redacted = true;
      blocks.push(thinking);
    } else if (isTextContent(block)) {
      blocks.push({ kind: "text", text: block.text, done: true });
    } else if (isToolCall(block)) {
      blocks.push({ kind: "tool", call: toolCallFromContent(block, ctx) });
    }
  }
  const row: AssistantRowVM = { kind: "assistant", id, blocks, status: assistantStatus(message.stopReason) };
  if (typeof message.timestamp === "number") row.ts = message.timestamp;
  const modelId = message.responseModel ?? message.model;
  if (typeof message.provider === "string" && typeof modelId === "string")
    row.model = { provider: message.provider, id: modelId };
  const usage = usageVM(message.usage);
  if (usage) row.usage = usage;
  if (typeof message.durationMs === "number") row.perf = { durationMs: message.durationMs };
  if (row.status === "error" && message.errorMessage) row.error = message.errorMessage;
  return row;
}

export function assistantStatus(stopReason: unknown): AssistantRowVM["status"] {
  switch (stopReason) {
    case "toolUse":
    case "length":
    case "error":
    case "aborted":
    case "stop":
      return stopReason;
    case "pending":
      return "streaming";
    default:
      return "stop";
  }
}

export function usageVM(usage: AssistantMessage["usage"] | undefined): AssistantRowVM["usage"] | undefined {
  if (!usage || typeof usage.input !== "number" || typeof usage.output !== "number") return undefined;
  const out: NonNullable<AssistantRowVM["usage"]> = { input: usage.input, output: usage.output };
  if (usage.cacheRead) out.cacheRead = usage.cacheRead;
  if (usage.cacheWrite) out.cacheWrite = usage.cacheWrite;
  if (usage.cost && typeof usage.cost.total === "number" && usage.cost.total > 0) out.cost = usage.cost.total;
  return out;
}

/** A finished tool call as stored in an assistant message (phase `pending` until its result is known). */
export function toolCallFromContent(block: ToolCall, ctx: BuildContext): ToolCallVM {
  const call = newToolCall(block.id, block.name);
  const argsText = safeJson(block.arguments ?? {});
  const view = deriveView(block.name, call.kind, block.arguments, ctx);
  call.phase = "pending";
  call.title = view.title;
  if (view.meta !== undefined) call.meta = view.meta;
  if (view.file !== undefined) call.file = view.file;
  if (argsText.length > UI_LIMITS.inlineArgsBytes) {
    call.argsText = argsText.slice(0, UI_LIMITS.inlineArgsBytes);
    call.argsRef = ctx.bodies.defer(argsText);
  } else call.argsText = argsText;
  const args = argsForView(block.arguments);
  if (args !== undefined) call.args = args;
  const preview = codePreview(call.kind, block.arguments);
  if (preview) call.preview = preview;
  if (call.kind === "write" && call.file) {
    const content = (block.arguments as { content?: unknown }).content;
    if (typeof content === "string" && content.length <= 8 * 1024) {
      const lang = languageOf(call.file.path);
      call.preview = lang === undefined ? { t: "code", text: content } : { t: "code", text: content, lang };
    }
  }
  return call;
}

/** Attaches a persisted tool result to its call: phase, result body, edit diff, denial, nested calls. */
export function toolCallWithResult(
  call: ToolCallVM,
  message: ToolResultMessage,
  ctx: BuildContext,
  entryId?: EntryId,
): ToolCallVM {
  const view = buildResult(
    call.kind,
    { content: message.content, details: message.details, isError: message.isError },
    ctx.bodies,
    {
      args: call.args,
      ...(call.file ? { file: call.file } : {}),
    },
  );
  const next: ToolCallVM = { ...call, result: view.result, phase: message.isError ? "error" : "done" };
  if (entryId !== undefined) next.result = { ...view.result, entryId };
  if (view.meta !== undefined) next.meta = view.meta;
  if (view.preview !== undefined && next.preview === undefined) next.preview = view.preview;
  if (message.isError) {
    const denial = recognizeDenial(contentText(message.content));
    if (denial) {
      next.phase = "denied";
      next.denied = { ...denial, reason: contentText(message.content) };
    }
  }
  const details = message.details as { patch?: unknown } | undefined;
  if (call.kind === "edit" && !message.isError && typeof details?.patch === "string" && call.file) {
    const diff = diffFromPatch(call.file, details.patch);
    if (diff) {
      next.preview = { t: "diff", diff, final: true };
      next.meta = diffMeta(diff);
    }
  }
  if (message.nestedCalls && message.nestedCalls.calls.length > 0) {
    next.children = message.nestedCalls.calls.map((record) => nestedCall(record, ctx));
    next.childrenResultsPersisted = false;
  }
  if (typeof message.durationMs === "number" && next.t0 === undefined) {
    const end = typeof message.timestamp === "number" ? message.timestamp : undefined;
    if (end !== undefined) {
      next.t1 = end;
      next.t0 = end - message.durationMs;
    }
  }
  return next;
}

function nestedCall(record: NestedToolCallRecord, ctx: BuildContext): ToolCallVM {
  const call = newToolCall(record.id, record.name);
  const view = deriveView(record.name, call.kind, record.arguments, ctx);
  call.title = view.title;
  if (view.meta !== undefined) call.meta = view.meta;
  if (view.file !== undefined) call.file = view.file;
  call.argsText = record.arguments ? safeJson(record.arguments) : "";
  const args = argsForView(record.arguments);
  if (args !== undefined) call.args = args;
  call.phase =
    record.status === "ok"
      ? "done"
      : record.status === "error"
        ? "error"
        : record.status === "unfinished"
          ? "aborted"
          : "done";
  if (record.error) {
    call.result = { body: ctx.bodies.textBody(record.error), isError: true, estTokens: estimateTokens(record.error) };
  }
  return call;
}

export function systemRow(id: RowId, message: SystemMessage, ctx: BuildContext): SystemRowVM {
  const sections: { name: string; chars: number }[] = [];
  let full = "";
  const content = typeof message.content === "string" ? message.content : contentText(message.content);
  if (content !== "") {
    sections.push({ name: "content", chars: content.length });
    full += `${content}\n\n`;
  }
  for (const [name, text] of Object.entries(message.sections ?? {})) {
    if (typeof text !== "string") continue;
    sections.push({ name, chars: text.length });
    full += `[${name}]\n${text}\n\n`;
  }
  const toolsAdded = (message.toolsAdded ?? []).map((tool) => tool.name);
  const toolsRemoved = (message.toolsRemoved ?? []).map((tool) => tool.name);
  if (toolsAdded.length > 0) full += `[tools]\n${safeJson(message.toolsAdded, 2)}\n`;
  const row: SystemRowVM = { kind: "system", id, sections, toolsAdded, toolsRemoved, estTokens: estimateTokens(full) };
  if (full !== "") row.body = { deferred: ctx.bodies.defer(full) };
  if (typeof message.timestamp === "number") row.ts = message.timestamp;
  return row;
}

export function bashRow(id: RowId, message: BashExecutionMessage, ctx: BuildContext): UserBashRowVM {
  const row: UserBashRowVM = {
    kind: "userBash",
    id,
    command: message.command,
    body: ctx.bodies.textBody(message.output ?? ""),
    excluded: message.excludeFromContext === true,
    running: false,
  };
  if (typeof message.exitCode === "number") row.exitCode = message.exitCode;
  if (message.cancelled) row.cancelled = true;
  if (message.truncated) row.truncated = true;
  if (message.fullOutputPath) row.fullOutputPath = message.fullOutputPath;
  if (typeof message.timestamp === "number") row.ts = message.timestamp;
  return row;
}

export function customRow(
  id: RowId,
  customType: string,
  content: string | readonly unknown[] | undefined,
  display: boolean,
  details: unknown,
): CustomRowVM {
  const row: CustomRowVM = { kind: "custom", id, customType, text: contentText(content), display };
  if (details !== undefined && safeJson(details).length <= 4 * 1024) row.details = details;
  return row;
}
