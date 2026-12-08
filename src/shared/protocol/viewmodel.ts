// The chat view model: the plain-data vocabulary spoken between the extension host and the chat webview.
//
// The host turns Pi's raw RPC events into this model (it parses partial tool arguments, computes diffs,
// strips base64 images, estimates tokens) and owns the authoritative copy. The webview mirrors it:
// it receives one `ChatSnapshot`, then `UiDelta`s (see delta.ts) that both sides apply with the same
// pure `applyDelta`, so a snapshot and the stream that led to it can never disagree.
//
// Wire rules
//   - JSON only: no classes, Maps, Dates or functions. Timestamps are epoch milliseconds.
//   - An absent optional field and `undefined` mean the same thing. Never send `undefined` on the wire;
//     to remove a field use the `clear` list of a patch delta or the `unset` delta.
//   - No base64 in snapshots or deltas. Images travel as `ImageRef` and are fetched on demand.
//   - Text shown to the user that the host produces is either raw data (paths, commands, model output)
//     or a code plus parameters that the webview localizes. The host does not send localized sentences.

import type { EntryId, PermissionMode, ThinkingLevel, ToolCallId, ToolKind } from "@shared/protocol/common";

/** Version of the snapshot / delta wire format. Bump on any breaking change. */
export const UI_SCHEMA = 1 as const;
export type UiSchema = typeof UI_SCHEMA;

/**
 * Stable id of a transcript row, assigned by the host. It stays the same while a live row is streamed
 * and after the row is reconciled with Pi's persisted entry. Rows rebuilt from a session file use an id
 * derived from the entry id, so webview-local state (expansion, scroll anchor) survives a reload.
 */
export type RowId = string;
export type ApprovalId = string;
export type DialogId = string;
export type AttachmentId = string;
export type QueueItemId = string;
export type ImageId = string;
/** Opaque key for content the host keeps back and serves through the `body.get` intent. */
export type BodyKey = string;

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

/** Everything the chat webview needs to render. Sent whole on `ready` and whenever a resync is needed. */
export interface ChatSnapshot {
  schema: UiSchema;
  /** Identifies this chat binding. A snapshot with a different key replaces all webview state. */
  sessionKey: string;
  /** Revision of this snapshot. Delta batches carry the revision they start from and end at. */
  seq: number;
  /** State of the Pi process behind this chat. */
  link: LinkVM;
  /** The Pi session, or null before one exists (onboarding, process not started). */
  session: SessionVM | null;
  /** What the agent is doing right now. */
  run: RunVM;
  /** Current model, or null when none is configured. */
  model: ModelVM | null;
  /** Context window usage, or null when unknown (no model, or no session yet). */
  context: ContextVM | null;
  /** Current approval mode. */
  mode: PermissionMode;
  /** Modes the user may select right now (restricted in untrusted workspaces). */
  modes: PermissionMode[];
  /** Loaded transcript rows, oldest first. Earlier rows may exist: see `page`. */
  rows: RowVM[];
  page: PageVM;
  /** Messages waiting to be delivered while the agent is running. */
  queue: QueueVM;
  /** Tool calls waiting for the user's decision, oldest first. Rendered in the approval dock. */
  approvals: ApprovalVM[];
  /** Dialogs requested by Pi extensions that still need an answer, oldest first. */
  dialogs: ExtDialogVM[];
  /** Present when a plan-mode run has settled and its final answer is offered as a plan. */
  plan?: PlanVM;
  /** Attachment chips above the composer: what will be sent with the next message, and suggestions. */
  tray: AttachmentVM[];
  /** Fire-and-forget UI state set by Pi extensions (status entries, widgets, title). */
  ext: ExtUiVM;
  /** Present when setup is incomplete or something needs attention. See `OnboardingVM`. */
  onboarding?: OnboardingVM;
  /** Slash commands offered by the `/` popup. */
  commands: SlashCommandVM[];
  trust: TrustVM;
}

/** Lifecycle of the Pi child process. */
export interface LinkVM {
  /**
   * cold      — no process; the transcript was read from the session file (or there is nothing yet)
   * starting  — process spawned, waiting for the bridge handshake
   * ready     — connected
   * switching — changing session (new / switch / fork); input is briefly disabled
   * crashed   — the process exited unexpectedly; `error` and `stderrTail` describe it
   */
  state: "cold" | "starting" | "ready" | "switching" | "crashed";
  /** Version reported by `pi --version`, once known. */
  piVersion?: string;
  /** Short machine-readable reason when `crashed` (for example `exit:1`, `spawn:ENOENT`, `bridge-missing`). */
  error?: string;
  /** Last lines of stderr when `crashed`. Raw text, not localized. */
  stderrTail?: string;
}

export interface SessionVM {
  id: string;
  /** Absolute path of the session JSONL file. Absent until Pi creates it (on the first message). */
  file?: string;
  name?: string;
  cwd: string;
  /** Entry id of the current leaf in the session tree, or null for an empty session. */
  leafId: EntryId | null;
  /** True when another process appended to the session file while this chat had it open. */
  externallyModified?: boolean;
}

/**
 * Phases of a run, in the order a local model usually goes through them.
 *   idle             — nothing is running
 *   connecting       — request sent, no response bytes yet
 *   promptEval       — the server acknowledged but has produced no tokens (prompt evaluation on local models)
 *   thinking         — reasoning tokens are streaming
 *   generating       — answer or tool-argument tokens are streaming
 *   tool             — a tool is executing
 *   awaitingApproval — blocked on the user (approval dock or extension dialog)
 *   compacting       — context compaction in progress
 *   retryWait        — waiting before an automatic retry; see `RunVM.retry`
 */
export type RunPhase =
  | "idle"
  | "connecting"
  | "promptEval"
  | "thinking"
  | "generating"
  | "tool"
  | "awaitingApproval"
  | "compacting"
  | "retryWait";

export interface RunVM {
  phase: RunPhase;
  /** When the current phase began. */
  since: number;
  /** When the current run began (first phase after idle). Absent while idle. */
  startedAt?: number;
  /** Time to first token of the current or last model response. */
  ttftMs?: number;
  /** Generation speed of the current or last model response. */
  tokPerSec?: number;
  /** True when `tokPerSec` was estimated from characters because the server sent no usage. */
  perfEstimated?: boolean;
  /** The assistant row currently being produced, if any. */
  activeRowId?: RowId;
  /** Set during `retryWait`. */
  retry?: RetryVM;
  /** Set when no bytes have arrived for a while (hint: the local server may be busy or down). */
  stalledSince?: number;
}

export interface RetryVM {
  /** Which mechanism is retrying. */
  kind: "request" | "summarization";
  attempt: number;
  maxAttempts: number;
  /** When the next attempt starts. */
  until: number;
  /** Raw provider error that caused the retry. */
  error: string;
}

export interface ModelRefVM {
  provider: string;
  id: string;
  /** Display name; falls back to `id`. */
  name?: string;
}

export interface ModelVM extends ModelRefVM {
  contextWindow?: number;
  maxTokens?: number;
  /** Accepts image input. */
  vision: boolean;
  /** Supports thinking levels other than `off`. */
  reasoning: boolean;
  /** Served from this machine or a tunnel to it (loopback base URL). Drives the local-LLM indicators. */
  local: boolean;
  /** Result of the last lightweight health check of the model's endpoint. */
  health: "ok" | "down" | "loading" | "authFailed" | "unknown";
  thinking: ThinkingLevel;
  /** Levels this model accepts, weakest first. */
  thinkingLevels: ThinkingLevel[];
}

export interface ContextVM {
  /** Tokens currently in context. Null right after a compaction, until the next response reports usage. */
  tokens: number | null;
  window: number;
  /** 0–100. Null when `tokens` is null. */
  percent: number | null;
  autoCompact: boolean;
}

export interface PageVM {
  /** Older rows exist and can be requested with the `rows.loadBefore` intent. */
  hasMoreBefore: boolean;
  /** How many older rows are not loaded. */
  hiddenBefore: number;
}

export interface QueueVM {
  /** Delivered to the agent at the next opportunity during the current run. */
  steering: QueuedVM[];
  /** Delivered after the current run finishes. */
  followUp: QueuedVM[];
}

export interface QueuedVM {
  id: QueueItemId;
  text: string;
  images: ImageRef[];
}

export interface TrustVM {
  /** VS Code Workspace Trust. When false the chat is limited to `ask` and `plan`. */
  workspace: boolean;
  /**
   * Pi's project trust for this folder (controls whether `.pi/` resources load).
   *   none      — the folder has no protected `.pi` resources
   *   undecided — resources exist and are being ignored until the user decides
   */
  project: "trusted" | "untrusted" | "undecided" | "none";
}

// ---------------------------------------------------------------------------------------------
// Transcript rows
// ---------------------------------------------------------------------------------------------

interface RowBase {
  id: RowId;
  /** Pi session entry behind this row, once known. */
  entryId?: EntryId;
  /** When the row was created. */
  ts?: number;
  /** False when the row precedes the last compaction and is no longer sent to the model. Default true. */
  inContext?: boolean;
  /** User-assigned label of the entry (Pi `/tree` labels). */
  label?: string;
}

export interface UserRowVM extends RowBase {
  kind: "user";
  /** What the user typed. */
  text: string;
  /**
   * Exactly what was sent to the model, after attachments were expanded into the message.
   * Shown by the "raw" toggle so nothing reaches the model unseen.
   */
  sentText: string;
  attachments: AttachmentVM[];
  /** How the message was delivered. */
  via: "prompt" | "steer" | "followUp";
  /** Set when this message has sibling branches. `index` is 1-based. */
  branch?: { index: number; count: number };
  /** Set when file changes made after this message can be rewound. */
  checkpoint?: CheckpointVM;
}

export interface CheckpointVM {
  id: string;
  /** Number of files changed after this message that the checkpoint can restore. */
  files: number;
  /** True when shell commands also ran after this message: their changes cannot be rewound. */
  incomplete?: boolean;
}

export interface AssistantRowVM extends RowBase {
  kind: "assistant";
  blocks: BlockVM[];
  /**
   * streaming — still being produced
   * stop      — finished normally
   * toolUse   — finished by calling tools (another assistant row usually follows)
   * length    — cut off by the output token limit
   * error     — the provider failed; see `error`
   * aborted   — stopped by the user, or interrupted by a window reload
   */
  status: "streaming" | "stop" | "toolUse" | "length" | "error" | "aborted";
  model?: ModelRefVM;
  usage?: UsageVM;
  perf?: PerfVM;
  /** Raw provider error text when `status` is `error`. */
  error?: string;
}

export interface UserBashRowVM extends RowBase {
  kind: "userBash";
  command: string;
  /** Final output. While `running`, `tail` holds the live output instead. */
  body: BodyRef;
  /** Live output while the command runs (the end of it; bounded). */
  tail?: string;
  exitCode?: number;
  /** True for `!!` commands: the output is not added to the model's context. */
  excluded: boolean;
  running: boolean;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
}

export interface CompactionRowVM extends RowBase {
  kind: "compaction";
  reason: "manual" | "threshold" | "overflow";
  /** The summary that replaced earlier context. Empty while `running`. */
  summary: string;
  tokensBefore?: number;
  tokensAfter?: number;
  running: boolean;
  /** Raw error text when the compaction failed. */
  error?: string;
}

export interface BranchSummaryRowVM extends RowBase {
  kind: "branchSummary";
  /** Summary of the branch that was left when navigating the session tree. */
  summary: string;
}

/** A message stored by a Pi extension. Shown as-is; hidden ones appear only in the verbose density. */
export interface CustomRowVM extends RowBase {
  kind: "custom";
  customType: string;
  text: string;
  /** False when the extension asked for the message not to be displayed. It is still sent to the model. */
  display: boolean;
  /** Small structured payload from the extension, if any. */
  details?: unknown;
}

/** The system prompt and tool declarations recorded in the session: what the model was told. */
export interface SystemRowVM extends RowBase {
  kind: "system";
  sections: { name: string; chars: number }[];
  toolsAdded: string[];
  toolsRemoved: string[];
  estTokens?: number;
  /** Full text, fetched on demand. */
  body?: BodyRef;
}

/**
 * A notice inserted by the host. The webview localizes `code` with `params`;
 * `text` carries raw detail that is shown verbatim (an error message, a path).
 */
export interface NoticeRowVM extends RowBase {
  kind: "notice";
  level: "info" | "warning" | "error";
  code: NoticeCode;
  params?: Record<string, string | number>;
  text?: string;
}

export type NoticeCode =
  /** The model was changed. params: provider, model */
  | "modelChanged"
  /** The thinking level was changed. params: level */
  | "thinkingChanged"
  /** The approval mode was changed. params: mode */
  | "modeChanged"
  /** A run was interrupted by a window reload or a crash. */
  | "interrupted"
  /** A Pi extension threw. params: extension, event; text: the error */
  | "extensionError"
  /** The session was forked from another. params: parent */
  | "forked"
  /** The session tree position changed. */
  | "navigated"
  /** Files were restored from a checkpoint. params: files */
  | "rewound"
  /** The approval bridge is not loaded, so tool calls cannot be gated. */
  | "bridgeMissing"
  /**
   * The conversation could not be read from Pi (`get_entries` failed: too large, or another error), so the
   * transcript may be incomplete or out of date. `text`: the error.
   */
  | "loadFailed"
  /**
   * Incognito: Pi started again (a crash, or a restart the user confirmed) and the conversation it kept in memory is
   * gone: the model starts over.
   */
  | "incognitoRestarted"
  /** Incognito: a settings change needs a new Pi process, which would lose the conversation, so Pi was not restarted. */
  | "incognitoRestartSkipped"
  /** Free-form notice from a Pi extension (`notify`). `text` holds the message. */
  | "notify";

export type RowVM =
  | UserRowVM
  | AssistantRowVM
  | UserBashRowVM
  | CompactionRowVM
  | BranchSummaryRowVM
  | CustomRowVM
  | SystemRowVM
  | NoticeRowVM;

export type RowKind = RowVM["kind"];

// ---------------------------------------------------------------------------------------------
// Assistant content
// ---------------------------------------------------------------------------------------------

export interface TextBlockVM {
  kind: "text";
  /** Markdown source. Grows while streaming. */
  text: string;
  done: boolean;
}

export interface ThinkingBlockVM {
  kind: "thinking";
  text: string;
  done: boolean;
  /** The provider withheld the reasoning text. */
  redacted?: boolean;
  /** How long the model spent thinking. */
  ms?: number;
  estTokens?: number;
}

export interface ToolBlockVM {
  kind: "tool";
  call: ToolCallVM;
}

export interface ImageBlockVM {
  kind: "image";
  image: ImageRef;
}

export type BlockVM = TextBlockVM | ThinkingBlockVM | ToolBlockVM | ImageBlockVM;

/**
 * args     — the model is still streaming the arguments
 * pending  — arguments complete; not started yet
 * approval — waiting for the user (see `approvalId`)
 * running  — executing
 * done     — finished successfully
 * error    — finished with an error result
 * denied   — the user or the policy refused it (see `denied`)
 * aborted  — the run was stopped before it finished
 */
export type ToolPhase = "args" | "pending" | "approval" | "running" | "done" | "error" | "denied" | "aborted";

export interface ToolCallVM {
  id: ToolCallId;
  /** Tool name as the model called it, for example `edit` or `mcp__github__search_code`. */
  name: string;
  kind: ToolKind;
  /** MCP server name when `kind` is `mcp`. */
  server?: string;
  /** MCP tool name without the `mcp__<server>__` prefix. */
  serverTool?: string;
  phase: ToolPhase;
  /**
   * The raw argument JSON exactly as the model produced it. While streaming it is appended to
   * and always complete so far. In a snapshot it may be cut to the inline limit: then `argsRef`
   * is set and the full text is fetched with `body.get`.
   */
  argsText: string;
  argsRef?: DeferredRef;
  /** Best-effort parse of `argsText` (partial JSON is completed leniently). Absent until parseable. */
  args?: unknown;
  /** One-line summary for the card header: a path, a command, a query. Raw data, not localized. */
  title: string;
  /**
   * Secondary header detail: a path, a line range, `+12 −3`. Raw data, not localized. Counts ("3 matches", "exit 1",
   * a script's lines) are not sent as text: the webview writes them from `result.meta` in the user's language.
   */
  meta?: string;
  /** The file this call is about, for click-to-open. */
  file?: FileRefVM;
  /** Rich preview derived by the host. */
  preview?: ToolPreviewVM;
  result?: ToolResultVM;
  /** Calls made by this tool (codemode scripts). Not part of the transcript proper. */
  children?: ToolCallVM[];
  /** False when child results were not persisted and are gone after a reload. */
  childrenResultsPersisted?: boolean;
  /** The pending approval for this call while `phase` is `approval`. */
  approvalId?: ApprovalId;
  /** Why the call did not run, when `phase` is `denied`. */
  denied?: DeniedVM;
  /** True when the user changed the proposed edit before approving it. */
  userEdited?: boolean;
  /** Execution start and end. */
  t0?: number;
  t1?: number;
}

export interface FileRefVM {
  /** Path to display, relative to the workspace when inside it. */
  path: string;
  /** Absolute path, for opening. */
  abs?: string;
  /** 1-based inclusive line range. */
  range?: { start: number; end: number };
}

export interface DeniedVM {
  /** user — the user refused; policy — the mode or a rule refused; plan — plan mode is read-only */
  by: "user" | "policy" | "plan";
  /** Feedback the user typed. It was sent to the model as part of the refusal. */
  feedback?: string;
  /** The exact refusal text the model received. */
  reason?: string;
}

export type ToolPreviewVM =
  /** A proposed or applied file change. `final` is false while it is still an estimate from partial arguments. */
  | { t: "diff"; diff: DiffVM; final: boolean }
  /** The end of live terminal output. */
  | { t: "terminal"; tail: string }
  /** File content being written or read. */
  | { t: "code"; text: string; lang?: string; startLine?: number };

export interface ToolResultVM {
  body: BodyRef;
  isError: boolean;
  /** Estimated tokens this result added to the context. */
  estTokens: number;
  /** The tool itself truncated its output. */
  truncated?: boolean;
  /** Where the complete output was saved, when truncated. */
  fullOutputPath?: string;
  /** Session entry of the tool result. */
  entryId?: EntryId;
  meta?: ToolResultMeta;
}

/** Small, typed facts about a result, used for card headers. All optional. */
export interface ToolResultMeta {
  exitCode?: number;
  /** Lines read or produced. */
  lines?: number;
  /** grep matches. */
  matches?: number;
  /** Files found or matched. */
  files?: number;
  /** The tool stopped at its result limit. */
  limitReached?: boolean;
  bytes?: number;
  /** Search results returned. */
  results?: number;
  /** Requested and final URL of a fetch. */
  url?: string;
  finalUrl?: string;
  /** Page of a paginated fetch. */
  page?: number;
  pages?: number;
  /** The content came from the web or another untrusted source. */
  untrusted?: boolean;
  /** Set when the guard extension shortened the result for a small context window. */
  trimmed?: { shownTokens: number; totalTokens: number };
}

// ---------------------------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------------------------

export interface DiffVM {
  /** Path to display, relative to the workspace when inside it. */
  path: string;
  abs?: string;
  /** The file does not exist yet. */
  isNew: boolean;
  /** Content is binary or too large to diff; `hunks` is empty. */
  opaque?: "binary" | "tooLarge";
  added: number;
  removed: number;
  hunks: DiffHunkVM[];
  /** Hunks left out of this view model to stay within the size budget. The native diff shows everything. */
  omittedHunks?: number;
  /** 1-based line of the first change in the new file. */
  firstChangedLine?: number;
}

export interface DiffHunkVM {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLineVM[];
}

export interface DiffLineVM {
  /** ctx — unchanged context, add — added, del — removed */
  t: "ctx" | "add" | "del";
  text: string;
  /** 1-based line number in the old file (absent for added lines). */
  old?: number;
  /** 1-based line number in the new file (absent for removed lines). */
  new?: number;
}

// ---------------------------------------------------------------------------------------------
// Bodies, images
// ---------------------------------------------------------------------------------------------

export interface DeferredRef {
  key: BodyKey;
  /** Size of the full content in bytes. */
  bytes: number;
}

/**
 * Content of a tool result or command output. Small bodies are inline; large ones are kept by the host
 * and fetched with the `body.get` intent when the user expands the card. Deferral is never truncation:
 * the full content is always available.
 */
export type BodyRef = { inline: ResultBlock[] } | { deferred: DeferredRef };

export type ResultBlock =
  | { t: "text"; text: string }
  | { t: "image"; image: ImageRef }
  /** Structured content (MCP `structuredContent`, tool details). */
  | { t: "json"; value: unknown }
  /** A link to a resource the tool returned. */
  | { t: "resource"; uri: string; mime?: string; title?: string };

/** A handle to image bytes held by the host. Fetch with the `image.get` intent when visible. */
export interface ImageRef {
  id: ImageId;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  /** File name or alt text. */
  name?: string;
}

// ---------------------------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------------------------

/** What kind of decision is being asked, which decides how the dock renders it. */
export type ApprovalKind = "edit" | "write" | "bash" | "webFetch" | "mcp" | "tool";

/** Why the policy is asking instead of allowing. The webview localizes these. */
export type ApprovalReason =
  | "mode"
  | "outsideWorkspace"
  | "protectedPath"
  | "shellSyntax"
  | "destructiveHint"
  | "unknownTool"
  | "modelBuiltUrl"
  | "privateAddress"
  | "untrustedWorkspace"
  /** The path leads through a symbolic link somewhere the written path does not show (`realPath`). */
  | "linkedPath"
  /**
   * The shell command holds invisible characters (bidirectional controls, zero-width characters, `\r`, unusual
   * spaces): what bash runs can differ from how the command looks. The card shows them as visible labels.
   */
  | "hiddenCharacters"
  /**
   * A recursive search (`grep -r`, `rg`, `git grep`, the `grep` tool) reaches files that hold secrets, or covers more
   * files than can be checked for them.
   */
  | "searchReach"
  /** This run already opened many pages without asking (security audit A-14). */
  | "fetchLimit"
  /**
   * An earlier call of the same assistant message that may change files has not run yet, so this call is not allowed
   * on what the disk shows now (security review 2026-12-08).
   */
  | "batchChange";

export interface ApprovalVM {
  id: ApprovalId;
  toolCallId: ToolCallId;
  /** Transcript row holding the tool card, when the call is part of the transcript. */
  rowId?: RowId;
  kind: ApprovalKind;
  toolName: string;
  /** Header line: the path, command or tool target. Raw data. */
  title: string;
  /** Short secondary line, for example `+12 −3`. Raw data: the webview adds the localized hunk count from `diff`. */
  summary?: string;
  /** For `edit` and `write`: the exact change that will be applied. */
  diff?: DiffVM;
  /** For `bash`: the full command. */
  command?: string;
  cwd?: string;
  /** For `webFetch`: the URL. */
  url?: string;
  /** For `mcp`: the server name. */
  server?: string;
  /** For `mcp` and `tool`: pretty-printed arguments (may be cut; the tool card has the full text). */
  argsText?: string;
  /** For file tools: where the path really leads, when a symbolic link makes it differ from `title`. Raw data. */
  realPath?: string;
  reasons: ApprovalReason[];
  /** Rules offered by "allow for this session". The first is the default for the `2` key. */
  suggestedRules: SuggestedRuleVM[];
  /** The call that issued this one (a codemode script), for context. */
  parent?: { toolCallId: ToolCallId; toolName: string; title: string };
  /** Position among the tool calls of the same assistant message, 1-based. */
  batch?: { index: number; count: number };
  /** The user may edit the proposal in the native diff editor before approving. */
  canEdit: boolean;
  /** Incremented each time the proposal is recomputed because the file changed underneath it. */
  rev: number;
  /** The file changed and a recomputed proposal is on its way. Approving is disabled meanwhile. */
  stale?: boolean;
  /** When the request arrived. */
  ts: number;
}

/** A rule the user can add with one key press. The webview renders it as `<tool>: <pattern>`. */
export interface SuggestedRuleVM {
  id: string;
  scope: "session" | "workspace";
  tool: string;
  /** What the rule matches: a glob for paths, a command for bash, a host for fetches. Absent means any call of the tool. */
  pattern?: string;
  match: "any" | "exact" | "prefix" | "glob" | "host";
}

// ---------------------------------------------------------------------------------------------
// Extension UI
// ---------------------------------------------------------------------------------------------

interface ExtDialogBase {
  id: DialogId;
  title: string;
  /** When Pi will resolve the dialog by itself with its default. Absent when there is no timeout. */
  deadline?: number;
  /** The deadline passed: Pi already applied its default, and the dialog can only be dismissed. */
  expired?: boolean;
  ts: number;
}

export type ExtDialogVM =
  | (ExtDialogBase & { method: "select"; options: string[] })
  | (ExtDialogBase & { method: "confirm"; message: string })
  | (ExtDialogBase & { method: "input"; placeholder?: string })
  | (ExtDialogBase & { method: "editor"; prefill?: string });

export interface WidgetVM {
  key: string;
  /** Lines of monospace text. May contain ANSI color codes. */
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface ExtUiVM {
  /** Status entries by key (`setStatus`). */
  statuses: Record<string, string>;
  widgets: WidgetVM[];
  /** Subtitle set with `setTitle`. */
  title?: string;
}

// ---------------------------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------------------------

export type AttachmentKind = "file" | "folder" | "selection" | "diagnostics" | "image" | "terminal";

/**
 * A chip. In `ChatSnapshot.tray` it is something that will be (or could be) sent with the next message;
 * in `UserRowVM.attachments` it records what was sent.
 */
export interface AttachmentVM {
  id: AttachmentId;
  kind: AttachmentKind;
  /** Short chip text: a file name, `L10-24`, `3 problems`. Raw data. */
  label: string;
  /** Longer description for the tooltip: the workspace-relative path. */
  detail?: string;
  path?: string;
  /** 1-based inclusive line range, for selections. */
  range?: { start: number; end: number };
  image?: ImageRef;
  /** Estimated tokens the attachment adds to the message. */
  estTokens?: number;
  /**
   * on        — will be sent
   * suggested — offered; sent only if the user turns it on
   * Sent attachments are always `on`.
   */
  state: "on" | "suggested";
  /** auto — added by the editor context; user — added explicitly */
  origin: "auto" | "user";
  /** True when the content is expanded into the message; false when only a path reference is sent. */
  inline: boolean;
}

export interface SlashCommandVM {
  /** Without the leading slash. */
  name: string;
  description?: string;
  /** builtin — implemented by Pi Atelier; the others come from Pi (`get_commands`). */
  source: "builtin" | "extension" | "prompt" | "skill";
  /** Where the resource was loaded from. */
  scope?: "user" | "project" | "temporary";
  /** False for Pi terminal-only commands that cannot run here; shown dimmed with a hint. */
  supported: boolean;
  /** Placeholder for the argument, for example `<name>`. */
  argHint?: string;
}

/** A candidate offered by the `@` popup. */
export interface MentionItemVM {
  /**
   * `symbol`: a workspace symbol (`label` is `Container.name`); its `path` is a file reference with the symbol's
   * line range (`src/auth.ts#L10-L24`), inserted and attached like a file.
   */
  kind: "file" | "folder" | "selection" | "diagnostics" | "terminal" | "symbol";
  /** A file or symbol name. Empty for `selection`, `diagnostics` and `terminal`: the webview names them by kind. */
  label: string;
  /** Workspace-relative path or other detail. */
  detail?: string;
  path?: string;
}

/** A model offered by the model picker. */
export interface ModelOptionVM extends ModelRefVM {
  contextWindow?: number;
  vision: boolean;
  reasoning: boolean;
  local: boolean;
  /** The current model. */
  current: boolean;
}

// ---------------------------------------------------------------------------------------------
// Usage and performance
// ---------------------------------------------------------------------------------------------

export interface UsageVM {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Cost in USD when the model has prices. */
  cost?: number;
}

export interface PerfVM {
  ttftMs?: number;
  tokPerSec?: number;
  /** `tokPerSec` was estimated from characters. */
  estimated?: boolean;
  durationMs?: number;
}

// ---------------------------------------------------------------------------------------------
// Plan, onboarding
// ---------------------------------------------------------------------------------------------

export interface PlanVM {
  /** The assistant row whose final answer is the plan. */
  rowId: RowId;
  /** The plan as Markdown. */
  markdown: string;
}

/**
 * Setup or health states. `piMissing`, `piTooOld`, `noModel` and `crashed` replace the transcript with
 * a full-panel empty state; `serverDown` and `untrusted` are non-blocking banners and input stays enabled.
 */
export type OnboardingVM =
  /** The `pi` executable was not found. */
  | { kind: "piMissing"; searched: string[]; configuredPath?: string }
  | { kind: "piTooOld"; version: string; minVersion: string }
  /** Pi has no usable model. `detectedServers` counts local servers found by the last scan. */
  | { kind: "noModel"; detectedServers?: number }
  /** The current model's endpoint does not answer. */
  | { kind: "serverDown"; provider: string; model: string; baseUrl?: string; detail?: string }
  /**
   * The workspace is not trusted: limited modes, project resources ignored. `outsideWorkspace`: the window is trusted
   * but the chat works in a folder outside it (a session of another project), which nobody trusted (audit B-9).
   */
  | { kind: "untrusted"; outsideWorkspace?: boolean }
  /** Pi keeps crashing. */
  | { kind: "crashed"; detail?: string }
  /**
   * The approval bridge's `/pia` command is not ours even after a restart, so Pi was stopped. Usually another
   * extension registers `/pia` too (Pi then renames both to `pia:1` / `pia:2`). `others`: where the other `/pia`
   * commands come from (paths, raw data).
   */
  | { kind: "bridgeConflict"; others: string[] };

export type OnboardingKind = OnboardingVM["kind"];

/** Onboarding kinds that take over the whole panel. The rest are banners. */
export const BLOCKING_ONBOARDING: readonly OnboardingKind[] = [
  "piMissing",
  "piTooOld",
  "noModel",
  "crashed",
  "bridgeConflict",
];

// ---------------------------------------------------------------------------------------------
// Limits shared by host and webview
// ---------------------------------------------------------------------------------------------

export const UI_LIMITS = {
  /** Bodies larger than this are deferred instead of inlined. */
  inlineBodyBytes: 8 * 1024,
  /** `argsText` larger than this is cut in snapshots (never in live deltas). */
  inlineArgsBytes: 16 * 1024,
  /** Maximum characters kept in a live terminal tail. */
  terminalTailChars: 32 * 1024,
  /** Target size of one delta batch. */
  deltaBatchBytes: 64 * 1024,
  /** Target size of a snapshot. */
  snapshotBytes: 512 * 1024,
  /** Turns loaded initially and per page. */
  pageTurns: 30,
  /** Byte budget of the initial page. */
  pageBytes: 256 * 1024,
} as const;

/** An empty snapshot for a chat that has nothing to show yet. */
export function emptySnapshot(sessionKey: string, now = 0): ChatSnapshot {
  return {
    schema: UI_SCHEMA,
    sessionKey,
    seq: 0,
    link: { state: "cold" },
    session: null,
    run: { phase: "idle", since: now },
    model: null,
    context: null,
    mode: "ask",
    modes: ["ask", "acceptEdits", "auto", "plan"],
    rows: [],
    page: { hasMoreBefore: false, hiddenBefore: 0 },
    queue: { steering: [], followUp: [] },
    approvals: [],
    dialogs: [],
    tray: [],
    ext: { statuses: {}, widgets: [] },
    commands: [],
    trust: { workspace: true, project: "none" },
  };
}
