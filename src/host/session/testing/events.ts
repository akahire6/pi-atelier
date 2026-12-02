// Builders for Pi events and session entries in unit tests. The sequences follow what the smoke test
// observed with Pi 1.0.2 (test/e2e/smoke.test.ts, header): `*_end` block events arrive together when the model
// stream ends, `message_end(assistant)` precedes `tool_execution_start`, results come as `toolResult`
// messages, then `turn_end`.

import type {
  AgentMessage,
  AssistantContent,
  AssistantMessage,
  PiEvent,
  SessionEntry,
  ToolResultMessage,
  Usage,
} from "@shared/protocol/pi-rpc";

export function usage(input = 0, output = 0): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function iso(ms: number): string {
  return new Date(Date.UTC(2026, 11, 2, 5, 0, 0) + ms * 1000).toISOString();
}

export function entry(id: string, parentId: string | null, body: Record<string, unknown>): SessionEntry {
  return { id, parentId, timestamp: iso(Number.parseInt(id.replace(/\D/g, "") || "0", 10)), ...body } as SessionEntry;
}

export function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: iso(typeof message.timestamp === "number" ? message.timestamp : 0),
    message,
  } as SessionEntry;
}

export function userMessage(text: string, timestamp: number): AgentMessage {
  return { role: "user", content: text, timestamp };
}

export function userEntry(id: string, parentId: string | null, text: string, timestamp: number): SessionEntry {
  return messageEntry(id, parentId, userMessage(text, timestamp));
}

export function assistantMessage(
  content: AssistantContent[],
  options: Partial<Omit<AssistantMessage, "role" | "content">> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "qwen",
    usage: usage(),
    stopReason: "stop",
    timestamp: 0,
    ...options,
  };
}

export function assistantEntry(
  id: string,
  parentId: string | null,
  content: AssistantContent[],
  options: Partial<Omit<AssistantMessage, "role" | "content">> = {},
): SessionEntry {
  return messageEntry(id, parentId, assistantMessage(content, options));
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  isError: boolean,
  timestamp: number,
  extra: Partial<ToolResultMessage> = {},
): ToolResultMessage {
  return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp, ...extra };
}

export function toolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  isError: boolean,
  timestamp: number,
): SessionEntry {
  return messageEntry(id, parentId, toolResultMessage(toolCallId, toolName, text, isError, timestamp));
}

// ---------------------------------------------------------------------------------------------
// Live events
// ---------------------------------------------------------------------------------------------

export function update(assistantMessageEvent: Record<string, unknown>, output = 0): PiEvent {
  return { type: "message_update", usage: usage(0, output), assistantMessageEvent } as PiEvent;
}

function chunks(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

/** `text_start` + deltas (no end: Pi sends the `*_end` events when the stream finishes). */
export function streamText(contentIndex: number, text: string, size = 4): PiEvent[] {
  return [
    update({ type: "text_start", contentIndex }),
    ...chunks(text, size).map((delta) => update({ type: "text_delta", contentIndex, delta })),
  ];
}

export function streamThinking(contentIndex: number, text: string, size = 4): PiEvent[] {
  return [
    update({ type: "thinking_start", contentIndex }),
    ...chunks(text, size).map((delta) => update({ type: "thinking_delta", contentIndex, delta })),
  ];
}

export function streamToolCall(contentIndex: number, id: string, toolName: string, json: string, size = 6): PiEvent[] {
  return [
    update({ type: "toolcall_start", contentIndex, id, toolName }),
    ...chunks(json, size).map((delta) => update({ type: "toolcall_delta", contentIndex, delta })),
  ];
}

/** The deferred `*_end` events for a finished message, in block order. */
export function blockEnds(content: AssistantContent[]): PiEvent[] {
  return content.map((block, contentIndex) => {
    const b = block as { type: string; text?: string; thinking?: string };
    if (b.type === "text") return update({ type: "text_end", contentIndex, content: b.text ?? "" });
    if (b.type === "thinking") return update({ type: "thinking_end", contentIndex, content: b.thinking ?? "" });
    return update({ type: "toolcall_end", contentIndex, toolCall: block });
  });
}

export function messageStart(message: AgentMessage): PiEvent {
  if (message.role === "assistant") {
    return { type: "message_start", message: { ...message, content: [], stopReason: "pending" } } as PiEvent;
  }
  return { type: "message_start", message } as PiEvent;
}

export function messageEnd(message: AgentMessage): PiEvent {
  return { type: "message_end", message } as PiEvent;
}

export function toolStart(toolCallId: string, toolName: string, args: unknown, parentToolCallId?: string): PiEvent {
  return {
    type: "tool_execution_start",
    toolCallId,
    toolName,
    args,
    ...(parentToolCallId ? { parentToolCallId } : {}),
  } as PiEvent;
}

export function toolEnd(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
  extra: { details?: unknown; parentToolCallId?: string } = {},
): PiEvent {
  return {
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: { content: [{ type: "text", text }], ...(extra.details !== undefined ? { details: extra.details } : {}) },
    isError,
    ...(extra.parentToolCallId ? { parentToolCallId: extra.parentToolCallId } : {}),
  } as PiEvent;
}

export const ev = {
  agentStart: (): PiEvent => ({ type: "agent_start" }),
  turnStart: (): PiEvent => ({ type: "turn_start" }),
  turnEnd: (message: AgentMessage, toolResults: ToolResultMessage[] = []): PiEvent =>
    ({ type: "turn_end", message, toolResults }) as PiEvent,
  agentEnd: (willRetry = false): PiEvent => ({ type: "agent_end", messages: [], willRetry }) as PiEvent,
  settled: (aborted?: boolean): PiEvent => ({ type: "agent_settled", ...(aborted ? { aborted } : {}) }) as PiEvent,
  queue: (steering: string[], followUp: string[]): PiEvent => ({ type: "queue_update", steering, followUp }) as PiEvent,
};
