// Small constructors for view-model data, used by the scenario fixtures and by tests.
// Everything here is deterministic: no clocks, no random ids.

import type { ToolCallId, ToolKind } from "@shared/protocol/common";
import type { UiDelta } from "@shared/protocol/delta";
import {
  type ApprovalVM,
  type AssistantRowVM,
  type AttachmentVM,
  type BlockVM,
  type BodyRef,
  type ChatSnapshot,
  type DiffHunkVM,
  type DiffLineVM,
  type DiffVM,
  emptySnapshot,
  type ModelVM,
  type RowId,
  type TextBlockVM,
  type ThinkingBlockVM,
  type ToolBlockVM,
  type ToolCallVM,
  type UserRowVM,
} from "@shared/protocol/viewmodel";

/** Fixed "now" for fixtures: 2026-12-02T05:00:00Z. */
export const T0 = 1_796_187_600_000;

export const LOCAL_MODEL: ModelVM = {
  provider: "local",
  id: "qwen3-coder-30b",
  name: "Qwen3 Coder 30B (local)",
  contextWindow: 32_768,
  maxTokens: 8_192,
  vision: false,
  reasoning: true,
  local: true,
  health: "ok",
  thinking: "medium",
  thinkingLevels: ["off", "low", "medium", "high"],
};

/** A connected chat with a local model and an empty transcript. */
export function readySnapshot(sessionKey: string, overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    ...emptySnapshot(sessionKey, T0),
    link: { state: "ready", piVersion: "1.0.2" },
    session: {
      id: "0193a7c2-5b1e-7c44-9d2f-3e8a6f1b2c3d",
      file: "/home/dev/.pi/agent/sessions/--home-dev-app--/2026-12-02T05-00-00_0193a7c2.jsonl",
      cwd: "/home/dev/app",
      leafId: null,
    },
    model: LOCAL_MODEL,
    context: { tokens: 1_250, window: 32_768, percent: 4, autoCompact: true },
    commands: [
      { name: "new", description: "Start a new session", source: "builtin", supported: true },
      {
        name: "compact",
        description: "Compact the context",
        source: "builtin",
        supported: true,
        argHint: "[instructions]",
      },
      { name: "model", description: "Change the model", source: "builtin", supported: true },
      { name: "tree", description: "Show the session tree", source: "builtin", supported: true },
      { name: "review", description: "Review the working tree", source: "prompt", scope: "user", supported: true },
      { name: "share", description: "Share the session", source: "builtin", supported: false },
    ],
    ...overrides,
  };
}

export function userRow(id: RowId, text: string, extra: Partial<Omit<UserRowVM, "id" | "kind">> = {}): UserRowVM {
  return { kind: "user", id, text, sentText: text, attachments: [], via: "prompt", ...extra };
}

export function assistantRow(
  id: RowId,
  blocks: BlockVM[],
  extra: Partial<Omit<AssistantRowVM, "id" | "kind" | "blocks">> = {},
): AssistantRowVM {
  return {
    kind: "assistant",
    id,
    blocks,
    status: "stop",
    model: { provider: LOCAL_MODEL.provider, id: LOCAL_MODEL.id, name: LOCAL_MODEL.name },
    ...extra,
  };
}

export function textBlock(text: string, done = true): TextBlockVM {
  return { kind: "text", text, done };
}

export function thinkingBlock(text: string, done = true, extra: Partial<ThinkingBlockVM> = {}): ThinkingBlockVM {
  return { kind: "thinking", text, done, ...extra };
}

export function toolCall(
  id: ToolCallId,
  name: string,
  kind: ToolKind,
  extra: Partial<Omit<ToolCallVM, "id" | "name" | "kind">> = {},
): ToolCallVM {
  return { id, name, kind, phase: "done", argsText: "", title: name, ...extra };
}

export function toolBlock(call: ToolCallVM): ToolBlockVM {
  return { kind: "tool", call };
}

export function inlineText(text: string): BodyRef {
  return { inline: [{ t: "text", text }] };
}

export function fileChip(id: string, path: string, extra: Partial<AttachmentVM> = {}): AttachmentVM {
  const label = path.split("/").pop() ?? path;
  return { id, kind: "file", label, detail: path, path, state: "on", origin: "user", inline: false, ...extra };
}

/**
 * Builds a hunk from prefixed lines: `" context"`, `"-removed"`, `"+added"`.
 * Line numbers are derived from the start positions.
 */
export function hunk(oldStart: number, newStart: number, prefixed: string[]): DiffHunkVM {
  let oldNo = oldStart;
  let newNo = newStart;
  const lines: DiffLineVM[] = prefixed.map((raw) => {
    const text = raw.slice(1);
    if (raw.startsWith("+")) return { t: "add", text, new: newNo++ };
    if (raw.startsWith("-")) return { t: "del", text, old: oldNo++ };
    return { t: "ctx", text, old: oldNo++, new: newNo++ };
  });
  return { oldStart, oldLines: oldNo - oldStart, newStart, newLines: newNo - newStart, lines };
}

export function diff(path: string, hunks: DiffHunkVM[], extra: Partial<DiffVM> = {}): DiffVM {
  let added = 0;
  let removed = 0;
  let firstChangedLine: number | undefined;
  for (const h of hunks) {
    for (const line of h.lines) {
      if (line.t === "add") {
        added++;
        firstChangedLine ??= line.new;
      } else if (line.t === "del") {
        removed++;
      }
    }
  }
  return {
    path,
    abs: `/home/dev/app/${path}`,
    isNew: false,
    added,
    removed,
    hunks,
    ...(firstChangedLine === undefined ? {} : { firstChangedLine }),
    ...extra,
  };
}

export function approval(
  id: string,
  toolCallId: ToolCallId,
  kind: ApprovalVM["kind"],
  title: string,
  extra: Partial<Omit<ApprovalVM, "id" | "toolCallId" | "kind" | "title">> = {},
): ApprovalVM {
  return {
    id,
    toolCallId,
    kind,
    toolName: kind === "webFetch" ? "web_fetch" : kind,
    title,
    reasons: ["mode"],
    suggestedRules: [],
    canEdit: kind === "edit" || kind === "write",
    rev: 1,
    ts: T0,
    ...extra,
  };
}

/** Splits text into chunks of roughly `size` characters without cutting surrogate pairs. */
export function chunks(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

export interface TimedDeltas {
  at: number;
  deltas: UiDelta[];
}

/** Streams text into a text or thinking block, one chunk per step. Returns the steps and the time after the last. */
export function streamText(
  rowId: RowId,
  index: number,
  text: string,
  startAt: number,
  options: { chunk?: number; interval?: number } = {},
): { steps: TimedDeltas[]; end: number } {
  const interval = options.interval ?? 40;
  let at = startAt;
  const steps = chunks(text, options.chunk ?? 12).map((append) => {
    const step: TimedDeltas = { at, deltas: [{ t: "block.text", rowId, index, append }] };
    at += interval;
    return step;
  });
  return { steps, end: at };
}

/** Streams raw tool arguments into a tool call, one chunk per step. */
export function streamArgs(
  rowId: RowId,
  toolId: ToolCallId,
  argsText: string,
  startAt: number,
  options: { chunk?: number; interval?: number } = {},
): { steps: TimedDeltas[]; end: number } {
  const interval = options.interval ?? 40;
  let at = startAt;
  const steps = chunks(argsText, options.chunk ?? 24).map((appendArgs) => {
    const step: TimedDeltas = { at, deltas: [{ t: "tool.patch", rowId, toolId, appendArgs }] };
    at += interval;
    return step;
  });
  return { steps, end: at };
}
