// Wire types for Pi's RPC mode (`pi --mode rpc`): commands on stdin, responses / session events /
// extension UI requests on stdout, one JSON record per LF-terminated line.
//
// These are our own definitions, written against Pi 1.0.2 and checked against 1.7.0:
//   node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-types.d.ts
//   node_modules/@earendil-works/pi-coding-agent/docs/{rpc-commands,json,message-types,session-format,rpc-extension-ui}.md
// We deliberately do not import Pi's packages here: the host and the webview must not depend on them.
//
// Tolerance rule: every union that Pi may extend has a `Known…` side (a strict discriminated union)
// and an `Unknown…` fallback. Narrow with the `isKnown…` guards before switching on the discriminant,
// and render or ignore the fallback instead of failing.

import type { EntryId, ThinkingLevel, ToolCallId } from "./common";

// ---------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Fallback shape for a record whose discriminant we do not recognize. */
export interface UnknownRecord {
  type: string;
  [key: string]: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------
// Content blocks and usage
// ---------------------------------------------------------------------------------------------

export interface TextContent {
  type: "text";
  text: string;
  /** Opaque provider metadata. */
  textSignature?: string;
}

export interface ImageContent {
  type: "image";
  /** Base64-encoded image bytes. */
  data: string;
  mimeType: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** Opaque provider replay data. */
  thinkingSignature?: string;
  /** A redacted block can have empty `thinking` while keeping an encrypted payload in the signature. */
  redacted?: boolean;
}

export interface ToolCall {
  type: "toolCall";
  id: ToolCallId;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
  namespace?: string;
}

export type KnownAssistantContent = TextContent | ThinkingContent | ToolCall;
export type AssistantContent = KnownAssistantContent | UnknownRecord;
export type KnownUserContent = TextContent | ImageContent;
export type UserContent = KnownUserContent | UnknownRecord;

export function isTextContent(block: unknown): block is TextContent {
  return isObject(block) && block.type === "text" && typeof block.text === "string";
}
export function isImageContent(block: unknown): block is ImageContent {
  return isObject(block) && block.type === "image" && typeof block.data === "string";
}
export function isThinkingContent(block: unknown): block is ThinkingContent {
  return isObject(block) && block.type === "thinking" && typeof block.thinking === "string";
}
export function isToolCall(block: unknown): block is ToolCall {
  return isObject(block) && block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string";
}

export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Subset of `cacheWrite` written with one-hour retention. */
  cacheWrite1h?: number;
  /** Already included in `output`; do not add it again. */
  reasoning?: number;
  totalTokens: number;
  cost: UsageCost;
}

// ---------------------------------------------------------------------------------------------
// Messages (docs/message-types.md)
// ---------------------------------------------------------------------------------------------

/** A tool declaration as recorded in system messages. */
export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: unknown;
  [key: string]: unknown;
}

export interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  /** Named prompt sections; `null` removes a section. Replaying system messages in order yields the current prompt. */
  sections?: Record<string, string | null>;
  toolsAdded?: ToolDeclaration[];
  toolsRemoved?: { name: string }[];
  /** When true this message discards earlier prompt state and is a complete new baseline. */
  replace?: boolean;
  timestamp: number;
}

export interface UserMessage {
  role: "user";
  content: string | UserContent[];
  timestamp: number;
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  api: string;
  provider: string;
  /** The model requested. `responseModel` names the concrete model when it differs. */
  model: string;
  responseModel?: string;
  responseId?: string;
  providerThinkingLevel?: string;
  /** Pi thinking level requested for this response (newer messages only). */
  thinkingLevel?: string;
  diagnostics?: unknown[];
  usage: Usage;
  /** `"pending"` only while streaming; never persisted. Widened to `string` for forward compatibility. */
  stopReason: StopReason | (string & {});
  deferred?: unknown;
  errorMessage?: string;
  rawStopReason?: string;
  endTurn?: boolean;
  timestamp: number;
  /** Milliseconds the response took, when recorded. */
  durationMs?: number;
}

/** Bounded record of calls a tool made to other tools (for example from a codemode script). Results are not kept. */
export interface NestedToolCallRecord {
  id: ToolCallId;
  name: string;
  /** Omitted when over Pi's size limits; `argumentsBytes` then gives the size. */
  arguments?: JsonObject;
  argumentsBytes?: number;
  status: "ok" | "error" | "unfinished" | (string & {});
  durationMs?: number;
  error?: string;
}

export interface NestedToolCalls {
  calls: NestedToolCallRecord[];
  /** False when calls were dropped, arguments omitted, or calls had not finished. */
  complete: boolean;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: ToolCallId;
  toolName: string;
  content: UserContent[];
  /** Tool-specific. See the `…ToolDetails` types below for built-in tools. */
  details?: unknown;
  usage?: Usage;
  nestedCalls?: NestedToolCalls;
  isError: boolean;
  timestamp: number;
  durationMs?: number;
}

/** Created by a direct shell command (the RPC `bash` command or `!cmd`). Not an LLM tool result. */
export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  /** When true the output is stored but not sent to the model. */
  excludeFromContext?: boolean;
  timestamp: number;
}

/** Sent by an extension into the conversation. Pi converts `content` to a user message for the model. */
export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | UserContent[];
  /** Whether Pi's own UI shows it. It reaches the model either way. */
  display: boolean;
  details?: unknown;
  timestamp: number;
}

export interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
}

export interface CompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

export type KnownAgentMessage =
  | SystemMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | BashExecutionMessage
  | CustomMessage
  | BranchSummaryMessage
  | CompactionSummaryMessage;

/** A message with a role we do not know (hosts can add roles by declaration merging). */
export interface UnknownAgentMessage {
  role: string;
  timestamp?: number;
  [key: string]: unknown;
}

export type AgentMessage = KnownAgentMessage | UnknownAgentMessage;

export const KNOWN_MESSAGE_ROLES = [
  "system",
  "user",
  "assistant",
  "toolResult",
  "bashExecution",
  "custom",
  "branchSummary",
  "compactionSummary",
] as const;
export type KnownMessageRole = (typeof KNOWN_MESSAGE_ROLES)[number];

const KNOWN_ROLE_SET: ReadonlySet<string> = new Set(KNOWN_MESSAGE_ROLES);

export function isKnownMessage(message: AgentMessage): message is KnownAgentMessage {
  return KNOWN_ROLE_SET.has(message.role);
}

/** Concatenates the text blocks of a string-or-blocks content value. */
export function contentText(content: string | readonly unknown[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) if (isTextContent(block)) out += block.text;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Built-in tool inputs and result details (dist/core/tools/*.d.ts)
// ---------------------------------------------------------------------------------------------

export interface ReadToolInput {
  path: string;
  offset?: number;
  limit?: number;
}
export interface BashToolInput {
  command: string;
  /** Seconds. */
  timeout?: number;
}
export interface EditToolInput {
  path: string;
  edits: { oldText: string; newText: string }[];
}
export interface WriteToolInput {
  path: string;
  content: string;
}
export interface GrepToolInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}
export interface FindToolInput {
  pattern: string;
  path?: string;
  limit?: number;
}
export interface LsToolInput {
  path?: string;
  limit?: number;
}

/** `details` of a successful `edit` tool result. `write` returns no details. */
export interface EditToolDetails {
  /** Human-readable diff with line numbers. */
  diff: string;
  /** Unified patch. */
  patch: string;
  firstChangedLine?: number;
}
export interface BashToolDetails {
  truncation?: unknown;
  fullOutputPath?: string;
}

export function isEditToolInput(value: unknown): value is EditToolInput {
  if (!isObject(value) || typeof value.path !== "string" || !Array.isArray(value.edits)) return false;
  return value.edits.every((e) => isObject(e) && typeof e.oldText === "string" && typeof e.newText === "string");
}
export function isWriteToolInput(value: unknown): value is WriteToolInput {
  return isObject(value) && typeof value.path === "string" && typeof value.content === "string";
}
export function isBashToolInput(value: unknown): value is BashToolInput {
  return isObject(value) && typeof value.command === "string";
}
export function isEditToolDetails(value: unknown): value is EditToolDetails {
  return isObject(value) && typeof value.diff === "string";
}

/** What a tool's `execute()` returned: the `result` of `tool_execution_end` and `partialResult` of updates. */
export interface ToolExecutionResult {
  content?: UserContent[];
  details?: unknown;
  structuredContent?: JsonValue;
  usage?: Usage;
  isError?: boolean;
  terminate?: boolean;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------------

/** A configured model as returned by `get_state`, `set_model` and `get_available_models`. */
export interface PiModel {
  id: string;
  name: string;
  /** For example `openai-completions`, `anthropic-messages`. */
  api: string;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  /** `"text"`, `"image"`. */
  input: string[];
  contextWindow: number;
  maxTokens: number;
  /** US dollars per million tokens. */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; [key: string]: unknown };
  /** Per-level provider value; `null` means the level is unavailable for this model. */
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------------------------
// Session file (docs/session-format.md)
// ---------------------------------------------------------------------------------------------

/** First line of a session file. Not part of the entry tree. RPC mode never emits it. */
export interface SessionHeader {
  type: "session";
  /** 3 is current. Older files are migrated by Pi when it loads them. */
  version?: number;
  id: string;
  /** ISO 8601. */
  timestamp: string;
  cwd: string;
  /** Path of the session this one was forked or cloned from. */
  parentSession?: string;
}

export interface SessionEntryBase {
  /** Usually 8 hex characters; may be a full UUID. */
  id: EntryId;
  parentId: EntryId | null;
  /** ISO 8601. (Message timestamps inside are Unix milliseconds.) */
  timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessage;
}
export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}
export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}
/** Model usage that is not an assistant message (for example cache warming). Hidden from the conversation tree. */
export interface UsageEntry extends SessionEntryBase {
  type: "usage";
  kind: string;
  provider: string;
  model: string;
  usage: Usage;
  note?: string;
}
export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  /** First entry kept from before the compaction. Equals this entry's own id for a retain-none compaction. */
  firstKeptEntryId: EntryId;
  tokensBefore: number;
  details?: unknown;
  usage?: Usage;
  fromHook?: boolean;
  systemMessage?: SystemMessage;
}
export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  /** The previous leaf whose abandoned path was summarized. */
  fromId: EntryId;
  summary: string;
  details?: unknown;
  usage?: Usage;
  fromHook?: boolean;
}
/** Extension state. Never sent to the model. */
export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}
/** Extension-injected message that is sent to the model. */
export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | UserContent[];
  details?: unknown;
  display: boolean;
}
/** Append-only edit of one earlier entry's contribution to future model context. `null` omits the target. */
export interface ContextEditEntry extends SessionEntryBase {
  type: "context_edit";
  targetId: EntryId;
  replacement: { content: unknown } | null;
}
export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: EntryId;
  /** Absent clears the label. */
  label?: string;
}
export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

export type KnownSessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | UsageEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | ContextEditEntry
  | LabelEntry
  | SessionInfoEntry;

export interface UnknownSessionEntry extends SessionEntryBase {
  type: string;
  [key: string]: unknown;
}

export type SessionEntry = KnownSessionEntry | UnknownSessionEntry;

export const KNOWN_ENTRY_TYPES = [
  "message",
  "thinking_level_change",
  "model_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "context_edit",
  "label",
  "session_info",
] as const;
export type KnownEntryType = (typeof KNOWN_ENTRY_TYPES)[number];

const KNOWN_ENTRY_SET: ReadonlySet<string> = new Set(KNOWN_ENTRY_TYPES);

export function isKnownEntry(entry: SessionEntry): entry is KnownSessionEntry {
  return KNOWN_ENTRY_SET.has(entry.type);
}

export function isSessionHeader(value: unknown): value is SessionHeader {
  return isObject(value) && value.type === "session" && typeof value.id === "string" && typeof value.cwd === "string";
}

/** Structural check for one parsed line of a session file (anything except the header). */
export function isSessionEntryLike(value: unknown): value is SessionEntry {
  return (
    isObject(value) &&
    typeof value.type === "string" &&
    value.type !== "session" &&
    typeof value.id === "string" &&
    (value.parentId === null || typeof value.parentId === "string")
  );
}

/** A node of `get_tree`. The result is an array of roots: navigation can create several. */
export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  labelTimestamp?: string;
}

// ---------------------------------------------------------------------------------------------
// Commands (stdin)
// ---------------------------------------------------------------------------------------------

export type QueueMode = "all" | "one-at-a-time";
/** While the agent is streaming, a `prompt` must say how to queue: omitted → the command fails. */
export type StreamingBehavior = "steer" | "followUp";

interface CommandBase {
  /** Optional correlation id, echoed on the response. Always set one: responses are not ordered. */
  id?: string;
}

export type RpcCommand =
  | (CommandBase & { type: "prompt"; message: string; images?: ImageContent[]; streamingBehavior?: StreamingBehavior })
  | (CommandBase & { type: "steer"; message: string; images?: ImageContent[] })
  | (CommandBase & { type: "follow_up"; message: string; images?: ImageContent[] })
  | (CommandBase & { type: "abort" })
  | (CommandBase & { type: "clear_queue" })
  | (CommandBase & { type: "new_session"; parentSession?: string })
  | (CommandBase & { type: "get_state" })
  | (CommandBase & { type: "set_model"; provider: string; modelId: string })
  | (CommandBase & { type: "cycle_model" })
  | (CommandBase & { type: "get_available_models" })
  | (CommandBase & { type: "set_thinking_level"; level: ThinkingLevel })
  | (CommandBase & { type: "cycle_thinking_level" })
  | (CommandBase & { type: "get_available_thinking_levels" })
  | (CommandBase & { type: "set_steering_mode"; mode: QueueMode })
  | (CommandBase & { type: "set_follow_up_mode"; mode: QueueMode })
  | (CommandBase & { type: "compact"; customInstructions?: string })
  | (CommandBase & { type: "set_auto_compaction"; enabled: boolean })
  | (CommandBase & { type: "set_auto_retry"; enabled: boolean })
  | (CommandBase & { type: "abort_retry" })
  | (CommandBase & { type: "bash"; command: string; excludeFromContext?: boolean })
  | (CommandBase & { type: "abort_bash" })
  | (CommandBase & { type: "get_session_stats" })
  | (CommandBase & { type: "export_html"; outputPath?: string })
  | (CommandBase & { type: "switch_session"; sessionPath: string })
  | (CommandBase & { type: "fork"; entryId: EntryId })
  | (CommandBase & { type: "clone" })
  | (CommandBase & { type: "get_fork_messages" })
  | (CommandBase & { type: "get_entries"; since?: EntryId })
  | (CommandBase & { type: "get_tree" })
  | (CommandBase & { type: "get_last_assistant_text" })
  | (CommandBase & { type: "set_session_name"; name: string })
  | (CommandBase & { type: "get_messages" })
  | (CommandBase & { type: "get_commands" });

export type RpcCommandType = RpcCommand["type"];
export type RpcCommandOf<T extends RpcCommandType> = Extract<RpcCommand, { type: T }>;
/** The fields a caller supplies for command `T` (everything except `id` and `type`). */
export type RpcCommandParams<T extends RpcCommandType> = Omit<RpcCommandOf<T>, "id" | "type">;

/**
 * What happened to a submitted prompt.
 *   started — Pi accepted it and began a run; wait for `agent_settled`
 *   queued  — queued behind the running agent
 *   handled — an extension command or input handler consumed it; no run starts, do not wait for `agent_settled`
 */
export type PromptDisposition = "started" | "queued" | "handled";
export type QueuedInputDisposition = "queued" | "handled";

export interface RpcSessionState {
  model?: PiModel;
  thinkingLevel: ThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: QueueMode;
  followUpMode: QueueMode;
  /** Absent until the first conversation is persisted, and with `--no-session`. */
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
  pendingMessageCount: number;
}

export interface ContextUsage {
  /** `null` when unknown, for example right after compaction before the next response. */
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SessionStats {
  sessionFile?: string;
  sessionId: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: ContextUsage;
}

export interface CompactionResult {
  summary: string;
  firstKeptEntryId: EntryId;
  tokensBefore: number;
  estimatedTokensAfter?: number;
  usage?: Usage;
  details?: unknown;
}

export interface BashResult {
  /** Combined stdout and stderr, possibly truncated. */
  output: string;
  /** Absent when the command was killed or cancelled. */
  exitCode?: number;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
}

export interface SourceInfo {
  /** Absolute path, or a synthetic path such as `builtin:mcp`. */
  path: string;
  /** How Pi discovered the resource: `local`, `auto`, `cli`, `builtin`, … */
  source: string;
  scope: "user" | "project" | "temporary" | (string & {});
  origin: "package" | "top-level" | (string & {});
  baseDir?: string;
}

/** A command that can be run by sending `/name args` as a prompt. Built-in TUI commands are not listed. */
export interface RpcSlashCommand {
  /** Without the leading slash. Skills are prefixed `skill:`. */
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill" | (string & {});
  sourceInfo: SourceInfo;
}

/** `data` of a successful response, per command. `undefined` means the response has no `data`. */
export interface RpcResultMap {
  prompt: { disposition: PromptDisposition };
  steer: { disposition: QueuedInputDisposition };
  follow_up: { disposition: QueuedInputDisposition };
  /** Sent only after the session is idle. */
  abort: undefined;
  /** The removed queue items, to restore into the editor. Send before `abort` to implement Esc. */
  clear_queue: { steering: string[]; followUp: string[] };
  new_session: { cancelled: boolean };
  get_state: RpcSessionState;
  set_model: PiModel;
  cycle_model: { model: PiModel; thinkingLevel: ThinkingLevel; isScoped: boolean } | null;
  get_available_models: { models: PiModel[] };
  set_thinking_level: undefined;
  cycle_thinking_level: { level: ThinkingLevel } | null;
  get_available_thinking_levels: { levels: ThinkingLevel[] };
  set_steering_mode: undefined;
  set_follow_up_mode: undefined;
  compact: CompactionResult;
  set_auto_compaction: undefined;
  set_auto_retry: undefined;
  abort_retry: undefined;
  bash: BashResult;
  abort_bash: undefined;
  get_session_stats: SessionStats;
  export_html: { path: string };
  switch_session: { cancelled: boolean };
  /** `text` is the prompt being forked from; absent when an extension cancelled the fork. */
  fork: { text?: string; cancelled: boolean };
  clone: { cancelled: boolean };
  get_fork_messages: { messages: { entryId: EntryId; text: string }[] };
  /** All entries in append order (or those strictly after `since`). Fails if `since` matches no entry. */
  get_entries: { entries: SessionEntry[]; leafId: EntryId | null };
  get_tree: { tree: SessionTreeNode[]; leafId: EntryId | null };
  get_last_assistant_text: { text: string | null };
  set_session_name: undefined;
  get_messages: { messages: AgentMessage[] };
  get_commands: { commands: RpcSlashCommand[] };
}

export type RpcResult<T extends RpcCommandType> = RpcResultMap[T];

export const RPC_COMMAND_TYPES = [
  "prompt",
  "steer",
  "follow_up",
  "abort",
  "clear_queue",
  "new_session",
  "get_state",
  "set_model",
  "cycle_model",
  "get_available_models",
  "set_thinking_level",
  "cycle_thinking_level",
  "get_available_thinking_levels",
  "set_steering_mode",
  "set_follow_up_mode",
  "compact",
  "set_auto_compaction",
  "set_auto_retry",
  "abort_retry",
  "bash",
  "abort_bash",
  "get_session_stats",
  "export_html",
  "switch_session",
  "fork",
  "clone",
  "get_fork_messages",
  "get_entries",
  "get_tree",
  "get_last_assistant_text",
  "set_session_name",
  "get_messages",
  "get_commands",
] as const satisfies readonly RpcCommandType[];

// ---------------------------------------------------------------------------------------------
// Responses (stdout)
// ---------------------------------------------------------------------------------------------

export interface RpcSuccessResponse {
  /** Echo of the command id. */
  id?: string;
  type: "response";
  command: RpcCommandType | (string & {});
  success: true;
  /** See `RpcResultMap` for the shape per command. */
  data?: unknown;
}

export interface RpcErrorResponse {
  id?: string;
  type: "response";
  /** `"parse"` (with no id) when the input line was not valid JSON. */
  command: string;
  success: false;
  error: string;
}

export type RpcResponse = RpcSuccessResponse | RpcErrorResponse;

// ---------------------------------------------------------------------------------------------
// Session events (stdout, docs/json.md)
// ---------------------------------------------------------------------------------------------

/**
 * Streaming update for one assistant message. Deltas only: Pi strips cumulative snapshots on the wire.
 * Buffer `delta`s for display, then replace with the authoritative value from the matching `*_end`,
 * and replace the whole message when `message_end` arrives.
 */
export type KnownAssistantMessageEvent =
  | { type: "start" }
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id: ToolCallId; toolName: string }
  /** `delta` is a fragment of the JSON-serialized arguments. */
  | { type: "toolcall_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
  | { type: "done"; reason: "stop" | "length" | "toolUse" | "deferred"; message: AssistantMessage }
  | { type: "error"; reason: "aborted" | "error"; error: AssistantMessage };

export type AssistantMessageEvent = KnownAssistantMessageEvent | UnknownRecord;

export const KNOWN_ASSISTANT_MESSAGE_EVENT_TYPES = [
  "start",
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
  "done",
  "error",
] as const;

const KNOWN_AME_SET: ReadonlySet<string> = new Set(KNOWN_ASSISTANT_MESSAGE_EVENT_TYPES);

export function isKnownAssistantMessageEvent(event: AssistantMessageEvent): event is KnownAssistantMessageEvent {
  return KNOWN_AME_SET.has(event.type);
}

export type CompactionReason = "manual" | "threshold" | "overflow";

export type KnownPiEvent =
  /** A low-level agent run started. */
  | { type: "agent_start" }
  /** That run ended. Retries, compaction recovery or queued messages may still follow: wait for `agent_settled`. */
  | { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
  /** Pi will not continue on its own. `aborted` exists from Pi 1.1.0. */
  | { type: "agent_settled"; aborted?: boolean }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  /** `usage` is the latest cumulative provider-reported usage; it can stay zero until completion. */
  | { type: "message_update"; usage: Usage; assistantMessageEvent: AssistantMessageEvent }
  /** `message` is the authoritative final message. */
  | { type: "message_end"; message: AgentMessage }
  /** Emitted before extension `tool_call` hooks run, so it precedes any approval request for the call. */
  | {
      type: "tool_execution_start";
      toolCallId: ToolCallId;
      toolName: string;
      args: unknown;
      /** Set when another tool (for example a codemode script) made this call. */
      parentToolCallId?: ToolCallId;
    }
  | {
      type: "tool_execution_update";
      toolCallId: ToolCallId;
      toolName: string;
      args: unknown;
      partialResult: ToolExecutionResult;
      parentToolCallId?: ToolCallId;
    }
  | {
      type: "tool_execution_end";
      toolCallId: ToolCallId;
      toolName: string;
      result: ToolExecutionResult;
      isError: boolean;
      /** Absent when the tool did not run (blocked, invalid arguments, aborted). */
      durationMs?: number;
      parentToolCallId?: ToolCallId;
    }
  /** Both arrays are the complete current queues (text only). */
  | { type: "queue_update"; steering: string[]; followUp: string[] }
  /** An extension appended a custom entry with `pi.appendEntry()`. */
  | { type: "entry_appended"; entry: SessionEntry }
  /** Absent `name` means the name was cleared. */
  | { type: "session_info_changed"; name?: string }
  | { type: "thinking_level_changed"; level: ThinkingLevel }
  | { type: "compaction_start"; reason: CompactionReason }
  | {
      type: "compaction_end";
      reason: CompactionReason;
      /** Absent when aborted or failed. */
      result?: CompactionResult;
      aborted: boolean;
      /** True after successful overflow recovery, before Pi retries the prompt. */
      willRetry: boolean;
      errorMessage?: string;
    }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
  | {
      type: "summarization_retry_scheduled";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | { type: "summarization_retry_attempt_start"; source: "branchSummary" | "compaction"; reason?: CompactionReason }
  | { type: "summarization_retry_finished" }
  /** Output chunk of an RPC `bash` command. `id` matches the command id when one was given. */
  | { type: "bash_execution_update"; id?: string; delta: string }
  /** An extension handler threw. */
  | { type: "extension_error"; extensionPath: string; event: string; error: string };

export type PiEvent = KnownPiEvent | UnknownRecord;
export type PiEventType = KnownPiEvent["type"];
export type PiEventOf<T extends PiEventType> = Extract<KnownPiEvent, { type: T }>;

export const KNOWN_EVENT_TYPES = [
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "queue_update",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "compaction_start",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
  "extension_error",
] as const satisfies readonly PiEventType[];

const KNOWN_EVENT_SET: ReadonlySet<string> = new Set(KNOWN_EVENT_TYPES);

export function isKnownEvent(event: PiEvent): event is KnownPiEvent {
  return KNOWN_EVENT_SET.has(event.type);
}

// ---------------------------------------------------------------------------------------------
// Extension UI sub-protocol (docs/rpc-extension-ui.md)
// ---------------------------------------------------------------------------------------------

interface UiRequestBase {
  type: "extension_ui_request";
  /** Dialogs are answered with an `extension_ui_response` carrying this id. */
  id: string;
}

/**
 * Dialog requests block the calling extension until answered.
 * `timeout` (ms): Pi resolves the dialog itself when it expires and does NOT tell the client,
 * so the client must retire the dialog on its own clock. The same holds when the extension's
 * AbortSignal fires. A late or unknown response id is silently ignored by Pi.
 */
export type UiDialogRequest =
  | (UiRequestBase & { method: "select"; title: string; options: string[]; timeout?: number })
  | (UiRequestBase & { method: "confirm"; title: string; message: string; timeout?: number })
  | (UiRequestBase & { method: "input"; title: string; placeholder?: string; timeout?: number })
  | (UiRequestBase & { method: "editor"; title: string; prefill?: string });

/** Fire-and-forget requests: display or ignore, never answer. */
export type UiNotificationRequest =
  | (UiRequestBase & { method: "notify"; message: string; notifyType?: "info" | "warning" | "error" })
  /** Absent `statusText` clears the entry for `statusKey`. */
  | (UiRequestBase & { method: "setStatus"; statusKey: string; statusText?: string })
  /** Absent `widgetLines` clears the widget. */
  | (UiRequestBase & {
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    })
  | (UiRequestBase & { method: "setTitle"; title: string })
  | (UiRequestBase & { method: "set_editor_text"; text: string });

export type KnownUiRequest = UiDialogRequest | UiNotificationRequest;

export interface UnknownUiRequest extends UiRequestBase {
  method: string;
  [key: string]: unknown;
}

export type RpcExtensionUIRequest = KnownUiRequest | UnknownUiRequest;

export const UI_DIALOG_METHODS = ["select", "confirm", "input", "editor"] as const;
export const UI_NOTIFICATION_METHODS = ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"] as const;
export type UiDialogMethod = (typeof UI_DIALOG_METHODS)[number];

const UI_DIALOG_SET: ReadonlySet<string> = new Set(UI_DIALOG_METHODS);
const UI_NOTIFICATION_SET: ReadonlySet<string> = new Set(UI_NOTIFICATION_METHODS);

/** True for requests that must be answered (select / confirm / input / editor). */
export function isUiDialogRequest(request: RpcExtensionUIRequest): request is UiDialogRequest {
  return UI_DIALOG_SET.has(request.method);
}
export function isUiNotificationRequest(request: RpcExtensionUIRequest): request is UiNotificationRequest {
  return UI_NOTIFICATION_SET.has(request.method);
}

/**
 * Answer to a dialog. It produces no `response` record.
 *   value     — select (the chosen option string), input, editor
 *   confirmed — confirm
 *   cancelled — any dialog; the extension receives `undefined` (or `false` for confirm)
 */
export type RpcExtensionUIResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

// ---------------------------------------------------------------------------------------------
// Classifying a parsed stdout record
// ---------------------------------------------------------------------------------------------

export type PiStdoutRecord = RpcResponse | RpcExtensionUIRequest | PiEvent;

export type ClassifiedRecord =
  | { kind: "response"; response: RpcResponse }
  | { kind: "ui"; request: RpcExtensionUIRequest }
  | { kind: "event"; event: PiEvent }
  /** Not an object with a string `type`, or a malformed response / UI request. */
  | { kind: "invalid"; reason: string };

/** Sorts one parsed JSON value from Pi's stdout into response / UI request / session event. Never throws. */
export function classifyRecord(value: unknown): ClassifiedRecord {
  if (!isObject(value)) return { kind: "invalid", reason: "record is not an object" };
  const type = value.type;
  if (typeof type !== "string") return { kind: "invalid", reason: "record has no string type" };

  if (type === "response") {
    if (typeof value.success !== "boolean" || typeof value.command !== "string") {
      return { kind: "invalid", reason: "malformed response" };
    }
    if (value.id !== undefined && typeof value.id !== "string")
      return { kind: "invalid", reason: "malformed response id" };
    if (value.success === false && typeof value.error !== "string") {
      return { kind: "invalid", reason: "error response without error text" };
    }
    return { kind: "response", response: value as unknown as RpcResponse };
  }

  if (type === "extension_ui_request") {
    if (typeof value.id !== "string" || typeof value.method !== "string") {
      return { kind: "invalid", reason: "malformed extension_ui_request" };
    }
    return { kind: "ui", request: value as unknown as RpcExtensionUIRequest };
  }

  return { kind: "event", event: value as UnknownRecord };
}
