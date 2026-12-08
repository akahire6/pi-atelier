// Seams between the extension-host modules. Owned by the integrator.
//
// Each module implements the interface it owns and depends only on the interfaces of the others,
// so the modules can be built and unit-tested independently. Nothing here imports `vscode`.
//
//   src/host/pi        implements PiLauncher, PiConnection
//   src/host/bridge    implements HostBridge (createHostBridge)
//   src/host/session   implements ChatSession, ChatSessionFactory
//   src/host/webview   consumes ChatSession (one per chat view or tab)

import type { BlobHash, JournalRecord } from "@shared/checkpoint";
import type {
  Body,
  BridgeConfig,
  BridgeEventBody,
  BridgeHello,
  BridgeOp,
  BridgeOpName,
  BridgeOpResultMap,
  GateReply,
  GateRequest,
} from "@shared/protocol/bridge";
import type { PermissionMode } from "@shared/protocol/common";
import type { DeltaBatch } from "@shared/protocol/delta";
import type { Intent, IntentKind, IntentReply, ReplyError, SettingsTab } from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import type {
  PiEvent,
  RpcCommandParams,
  RpcCommandType,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResult,
} from "@shared/protocol/pi-rpc";
import type { ChatSnapshot } from "@shared/protocol/viewmodel";
import type { IdeContext } from "./ide/types";

export type Unsubscribe = () => void;

/** Minimal logger. The real one writes to the extension's output channel. */
export interface Logger {
  debug(message: string, ...data: unknown[]): void;
  info(message: string, ...data: unknown[]): void;
  warn(message: string, ...data: unknown[]): void;
  error(message: string, ...data: unknown[]): void;
}

// ---------------------------------------------------------------------------------------------
// Pi process (src/host/pi)
// ---------------------------------------------------------------------------------------------

export interface PiExitInfo {
  code: number | null;
  signal: string | null;
  /** True when we asked the process to stop. */
  expected: boolean;
  /** Last lines of stderr, for the crash notice. */
  stderrTail: string;
}

/** A command failed with `success: false`. */
export class PiCommandError extends Error {
  constructor(
    readonly command: string,
    message: string,
  ) {
    super(message);
    this.name = "PiCommandError";
  }
}

/** The process is gone, or went away before answering. */
export class PiConnectionClosedError extends Error {
  constructor(message = "The Pi process is not running") {
    super(message);
    this.name = "PiConnectionClosedError";
  }
}

/** A command got no response in time. The process may still be alive. */
export class PiTimeoutError extends Error {
  constructor(
    readonly command: string,
    readonly timeoutMs: number,
  ) {
    super(`Pi did not answer "${command}" within ${timeoutMs} ms`);
    this.name = "PiTimeoutError";
  }
}

/**
 * A live connection to one `pi --mode rpc` process.
 *
 * Ordering guarantee: `onEvent` and `onUiRequest` listeners are called synchronously, one record at a
 * time, in the order the records appeared on Pi's stdout. Consumers rely on this (for example a
 * `tool_execution_start` event always reaches listeners before the gate dialog for the same call).
 *
 * Early records: Pi writes extension traffic from `session_start` (including the bridge hello) before it
 * answers the first command, i.e. before `launch()` resolves. The connection holds those records and
 * delivers them, in order, on the macrotask after the first `onEvent` / `onUiRequest` subscription.
 * Subscribe every listener synchronously right after `launch()` resolves so none of them misses them.
 */
export interface PiConnection {
  readonly alive: boolean;
  /** Process id, when known (diagnostics only). */
  readonly pid: number | undefined;

  /**
   * Sends a command and resolves with its `data`.
   * Rejects with PiCommandError, PiTimeoutError or PiConnectionClosedError.
   * Note: a resolved `prompt` only means the prompt was accepted; completion is the `agent_settled` event.
   */
  request<T extends RpcCommandType>(
    type: T,
    params: RpcCommandParams<T>,
    options?: { timeoutMs?: number },
  ): Promise<RpcResult<T>>;

  /** Session events: everything that is neither a command response nor an extension UI request. */
  onEvent(listener: (event: PiEvent) => void): Unsubscribe;
  /** Extension UI requests, including the bridge's own traffic (HostBridge filters that out). */
  onUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe;
  /** Answers a dialog request. Unknown or expired ids are ignored by Pi. */
  respondUi(response: RpcExtensionUIResponse): void;

  /** Fires once, when the process has exited for any reason. */
  onExit(listener: (info: PiExitInfo) => void): Unsubscribe;
  /** Lines Pi wrote to stderr (diagnostics; never parsed as protocol). */
  onStderr(listener: (line: string) => void): Unsubscribe;

  /** Orderly shutdown: close stdin, wait, then terminate. Safe to call more than once. */
  dispose(): Promise<void>;
}

export type PiLaunchFailureReason =
  /** The options contradict each other (a caller bug). */
  | "invalidOptions"
  /** No usable Pi binary: see `locateFailure`. */
  | "locate"
  /** The OS could not start the process (ENOENT, EACCES…). */
  | "spawn"
  /** The process exited before it answered `get_state`. */
  | "exited"
  /** It did not answer `get_state` in time; it has been stopped. */
  | "timeout"
  /** It answered `get_state` with an error. */
  | "protocol";

/** Why `launch()` failed. The message always includes the stderr tail when there is one. */
export class PiLaunchError extends Error {
  readonly reason: PiLaunchFailureReason;
  readonly locateFailure: PiLocateFailure | undefined;
  readonly exitCode: number | null | undefined;
  readonly signal: string | null | undefined;
  readonly stderrTail: string;
  /** Pi said no model is configured (it exits with code 1 in RPC mode). Show the model setup, not a crash. */
  readonly noModel: boolean;

  constructor(
    reason: PiLaunchFailureReason,
    message: string,
    details: {
      locateFailure?: PiLocateFailure;
      exitCode?: number | null;
      signal?: string | null;
      stderrTail?: string;
      cause?: unknown;
    } = {},
  ) {
    const tail = details.stderrTail?.trim() ?? "";
    super(tail ? `${message}\n${tail}` : message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "PiLaunchError";
    this.reason = reason;
    this.locateFailure = details.locateFailure;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.stderrTail = tail;
    this.noModel = reason === "exited" && isNoModelMessage(tail);
  }
}

/** Pi 1.0.2 prints "No models available. …" (or "No model selected.") when it has no usable model. */
export function isNoModelMessage(stderr: string): boolean {
  return /\bNo models available\b|\bNo model selected\b/.test(stderr);
}

export interface PiLaunchOptions {
  /** Working directory of the session (a workspace folder). */
  cwd: string;
  /** Resume this session file. Omit for a new session. */
  sessionFile?: string;
  /** Ephemeral session that is never written to disk. */
  noSession?: boolean;
  /**
   * Logger for this launch and its connection (an incognito chat passes one that writes nothing). Default: the
   * launcher's own.
   */
  logger?: Logger;
  /** Absolute paths of the bundled Pi extensions to inject with `-e`, in load order. */
  extensions: string[];
  /**
   * Project trust for this run. `approve` / `noApprove` map to Pi's flags; `ask` passes neither and lets
   * the bridge's `project_trust` handler decide.
   */
  trust: "approve" | "noApprove" | "ask";
  /** Extra environment for the child (bridge token, web tool keys). Merged over the login-shell environment. */
  env?: Record<string, string>;
  /**
   * Extra CLI arguments for this launch only. The user's `piAtelier.pi.extraArgs` setting is added by the
   * launcher itself (settings first, then these); do not copy the setting here.
   */
  extraArgs?: string[];
}

export interface PiBinaryInfo {
  /** Resolved executable (or script) path. */
  path: string;
  /** `pi --version` output, for example `1.0.2`. */
  version: string;
  /** How it was found. */
  source: "setting" | "path" | "knownLocation" | "loginShell";
}

export type PiLocateFailure =
  | { reason: "notFound"; searched: string[] }
  | { reason: "tooOld"; found: PiBinaryInfo; minimum: string }
  | { reason: "notExecutable"; path: string; detail: string };

export interface PiLauncher {
  /** Finds the Pi binary and checks its version. The result is cached until `invalidate()`. */
  locate(): Promise<{ ok: true; binary: PiBinaryInfo } | { ok: false; failure: PiLocateFailure }>;
  /** Forget the cached binary and login-shell environment (after a settings change). */
  invalidate(): void;
  /**
   * How to run a one-off `pi` subcommand (`pi mcp list --json`, `pi --list-models`) the way sessions run Pi:
   * the resolved executable (plus prefix arguments when Pi is started through Node), and the same environment
   * a session gets (process ← login shell ← `piAtelier.pi.env`), without the per-launch session variables.
   * Undefined while Pi cannot be located.
   */
  cliEnvironment(): Promise<{ command: string; prefixArgs: string[]; env: Record<string, string> } | undefined>;
  /**
   * Starts Pi in RPC mode and resolves once the process is up and answering.
   * Rejects when the binary cannot be located or the process exits during startup
   * (the error message carries the stderr tail).
   */
  launch(options: PiLaunchOptions): Promise<PiConnection>;
}

// ---------------------------------------------------------------------------------------------
// Bridge (src/host/bridge)
// ---------------------------------------------------------------------------------------------

/** The bridge cannot be used any more (missing, unloaded, or not answering). Stop the Pi process. */
export class BridgeGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeGoneError";
  }
}

/** The bridge answered the op with `ok: false`. The bridge itself is fine. */
export class BridgeOpError extends Error {
  constructor(
    readonly op: BridgeOpName,
    message: string,
  ) {
    super(message);
    this.name = "BridgeOpError";
  }
}

/** An op was requested before the first hello. */
export class BridgeNotReadyError extends Error {
  constructor(message = "The bridge has not said hello yet") {
    super(message);
    this.name = "BridgeNotReadyError";
  }
}

/** A tool call that is waiting for the host's decision. */
export interface PendingGate {
  readonly request: GateRequest;
  /** False once it has been answered, cancelled, or the run ended. */
  readonly pending: boolean;
  /** Answers the gate. Calling it again, or after the gate ended, does nothing. */
  reply(reply: Body<GateReply>): void;
  /** Called when the gate goes away without our answer (abort, timeout, process exit). */
  onGone(listener: () => void): Unsubscribe;
}

/**
 * Host side of the bridge protocol for one PiConnection.
 * It recognizes bridge traffic on the connection's extension-UI channel and exposes it as typed calls;
 * everything else on that channel (dialogs and notifications from other Pi extensions) is passed through
 * `onForeignUiRequest`.
 */
export interface HostBridge {
  /** Resolves with the first hello. Rejects if the bridge did not say hello in time (treat as fatal: stop the process). */
  readonly ready: Promise<BridgeHello>;
  /** Most recent hello (one arrives on every session start: startup, reload, new, resume, fork). */
  readonly hello: BridgeHello | undefined;
  onHello(listener: (hello: BridgeHello) => void): Unsubscribe;

  /** Tool calls that need a decision. Gates arrive one at a time per batch, but nested calls can overlap. */
  onGate(listener: (gate: PendingGate) => void): Unsubscribe;
  /** Unsolicited bridge events (tree moved, input changed, log…). */
  onEvent(listener: (event: BridgeEventBody) => void): Unsubscribe;
  /** Extension UI requests that are not bridge traffic. Dialogs among them must be answered via the connection. */
  onForeignUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe;

  /**
   * Runs a bridge operation (`/pia <json>` sent as a prompt) and resolves with its result.
   * Rejects if the bridge is not ready, the op fails, or Pi does not treat the prompt as handled
   * (which means the bridge is gone: the caller must stop the process).
   */
  op<N extends BridgeOpName>(op: Extract<BridgeOp, { name: N }>): Promise<BridgeOpResultMap[N]>;
  /** Convenience for the `config` op. */
  configure(patch: Partial<BridgeConfig>): Promise<void>;

  /** Denies every pending gate. Call this before sending `abort`, which otherwise waits on open dialogs. */
  denyAllPending(reason: string): void;
  /** True while at least one gate is waiting. */
  readonly hasPendingGates: boolean;

  dispose(): void;
}

// ---------------------------------------------------------------------------------------------
// Chat session (src/host/session)
// ---------------------------------------------------------------------------------------------

export type IntentResult<K extends IntentKind = IntentKind> =
  | { ok: true; data: IntentReply<K> }
  | { ok: false; error: ReplyError };

/**
 * One chat as the UI sees it: owns a Pi process (when warm), keeps the view model, and executes intents.
 * A ChatSession outlives webview reloads; a webview attaches, gets a snapshot, then follows the batches.
 */
export interface ChatSession {
  /** Stable key for this chat (also `ChatSnapshot.sessionKey`). */
  readonly key: string;
  /** Working directory of the chat. */
  readonly cwd: string;
  /**
   * An incognito chat (core.md §9.6): Pi runs with `--no-session`, checkpoints stay in memory, temporary files go
   * to a private folder that is deleted with the chat, and nothing is logged. Fixed for the life of the chat.
   */
  readonly incognito: boolean;

  /** Current full view model. Cheap: the session keeps it up to date. */
  snapshot(): ChatSnapshot;
  /** Coalesced delta batches with consecutive `seq` ranges. Not emitted while `setVisible(false)`. */
  onBatch(listener: (batch: DeltaBatch) => void): Unsubscribe;
  /** A fresh snapshot must be sent (after becoming visible again, or after a session switch). */
  onSnapshotInvalidated(listener: () => void): Unsubscribe;
  /** One-off UI instructions (toasts, focus, draft replacement). */
  onUiAction(listener: (action: UiAction) => void): Unsubscribe;
  /** Title for the tab or view (session name, or a default). */
  onTitleChanged(listener: (title: string) => void): Unsubscribe;
  readonly title: string;

  /** Executes a validated intent from the webview. Never throws: failures are `{ ok: false }`. */
  handleIntent<K extends IntentKind>(intent: Extract<Intent, { kind: K }>): Promise<IntentResult<K>>;

  /** The webview is hidden or shown. While hidden, batches are withheld and a snapshot is sent on return. */
  setVisible(visible: boolean): void;

  /**
   * VS Code Workspace Trust changed while the chat is open (`onDidGrantWorkspaceTrust`). The modes and the
   * approval policy follow at once; a running Pi keeps the project trust it was started with, so the user is
   * told that project resources load from the next start.
   */
  onWorkspaceTrustChanged(trusted: boolean): void;

  /**
   * A file Pi reads changed (models.json, settings.json, mcp.json). `refresh-models` re-reads models,
   * `reload-session` reloads extensions / settings / MCP servers, `restart-session` starts a new process on the
   * same session file. Applied at once when idle, otherwise after the current run settles. No-op while cold.
   */
  applyConfigChange(change: "refresh-models" | "reload-session" | "restart-session"): void;

  readonly mode: PermissionMode;
  /** True while the agent is working (not idle). */
  readonly busy: boolean;

  /** Stops the Pi process and releases everything. */
  dispose(): Promise<void>;
}

export interface ChatSessionOptions {
  cwd: string;
  /** Resume this session file; omit to start a new session. */
  sessionFile?: string;
  /** Key to reuse when a webview tab is being restored. */
  key?: string;
  /** An incognito chat (`ChatSession.incognito`). Never combined with `sessionFile`. */
  incognito?: boolean;
}

export interface ChatSessionFactory {
  create(options: ChatSessionOptions): ChatSession;
}

// ---------------------------------------------------------------------------------------------
// Things only the VS Code layer can do (implemented in src/host/webview, used by src/host/session)
// ---------------------------------------------------------------------------------------------

/** A proposed or finished file change to show in VS Code's native diff editor. */
export interface DiffRequest {
  /** Absolute path of the file the change applies to. */
  path: string;
  /** Content before the change; null when the file does not exist yet. */
  before: string | null;
  /** Content after the change. */
  after: string;
  /** Tab title. */
  title: string;
  /** Set while the change is still waiting for approval, so the editor can offer accept / reject. */
  approvalId?: string;
  /** Identifies the editor: opening the same key again reveals it, and `HostActions.closeDiff(key)` closes it. */
  key?: string;
  /**
   * Set for a proposal waiting for approval: the right side is editable and the editor offers Accept / Reject,
   * which call this once (`content` is the right side's text when the user changed it).
   */
  onDecision?(decision: DiffDecision): void;
  /**
   * A proposal only: the user's own version to show on the right side instead of `after` (the agent's proposal,
   * still what counts as unchanged). Used when a proposal is shown again after its allow could not be applied.
   */
  edited?: string;
}

/** The user's decision on a proposal shown in the native diff editor. */
export type DiffDecision = { accept: true; content?: string } | { accept: false };

/** What to do with files that changed outside the agent before a rewind overwrites them. */
export type RewindConflictChoice = "overwrite" | "skip" | "cancel";

/** Changes other chats made to the folder after a rewind point, which rewinding the code would undo too. */
export interface RewindOtherChats {
  /** Working directory of the chat that rewinds. */
  cwd: string;
  /** Display paths of the files those changes touched. */
  files: string[];
  /** Pi session ids of the other chats (the VS Code layer shows their names). */
  sessionIds: string[];
}

/** `all`: undo every chat's changes since the rewind point; `thisChat`: only the asking chat's; `cancel`: nothing. */
export type RewindScopeChoice = "all" | "thisChat" | "cancel";

/**
 * Something about a chat that deserves a native notification. The session sends data only; the VS Code layer
 * turns each kind into localized text and offers a button that reveals the chat. Notifications never quote what the
 * model, a tool or another process wrote beyond a name (security audit 2026-12-03, B-2): the chat shows the rest.
 */
export type HostNotice =
  /** A tool call waits for approval. Only the tool's name: the command, path or URL is in the approval dock. */
  | { kind: "approvalWaiting"; tool: string }
  /** A dialog from a Pi extension waits for an answer. `title` is the extension's own text. */
  | { kind: "dialogWaiting"; title: string }
  /** The Pi process stopped unexpectedly during a run. `detail` is the exit code or signal, never stderr. */
  | { kind: "processCrashed"; detail: string }
  /** Workspace trust was granted while Pi was running: project resources load when Pi starts again. */
  | { kind: "trustGranted" };

export type HostNoticeKind = HostNotice["kind"];

export interface HostActions {
  /** Opens a file in the editor. Lines are 1-based. Relative paths are resolved by the caller beforehand. */
  openFile(path: string, range?: { line?: number; endLine?: number }): Promise<void>;
  /**
   * Opens an external link if its scheme is allowed. Resolves false when refused. `quiet`: a refusal is not logged
   * (an incognito chat).
   */
  openLink(url: string, options?: { quiet?: boolean }): Promise<boolean>;
  copyToClipboard(text: string): Promise<void>;
  openDiff(request: DiffRequest): Promise<void>;
  openSettings(tab?: SettingsTab): Promise<void>;
  showLogs(): void;
  /** Continues a session in Pi's own terminal UI. */
  openInTerminal(cwd: string, sessionFile: string | undefined): Promise<void>;
  /**
   * A native notification, used when something needs attention while the chat is not visible. Localized by
   * the VS Code layer; its "Show" button reveals the chat `chatKey`. Identical notices are shown once.
   */
  notifyNotice(notice: HostNotice, chatKey: string): void;
  /**
   * Lets the user pick the `pi` executable, writes it to `piAtelier.pi.path` and invalidates the launcher's
   * cached binary. Resolves true when a file was chosen and saved.
   */
  pickPiPath(): Promise<boolean>;
  /** Opens Pi's installation instructions in the browser. */
  openInstallGuide(): Promise<void>;
  /** Opens VS Code's Workspace Trust editor (`workbench.trust.manage`). */
  manageTrust(): Promise<void>;
  /** Closes the diff editor opened with `DiffRequest.key` (for example: its approval was decided in the chat). */
  closeDiff?(key: string): void;
  /**
   * The right side of the open, undecided proposal `key`, unsaved changes included, when the user changed it from
   * the agent's proposal (core.md §6.4). Undefined when there is no such editor, or nothing was changed.
   */
  editedProposal?(key: string): string | undefined;
  /**
   * Asks before a rewind overwrites files that changed outside the agent (`files` are display paths). Without
   * this method such files are left alone.
   */
  confirmRewindConflicts?(files: string[]): Promise<RewindConflictChoice>;
  /**
   * Asks before a code rewind also undoes what other chats changed in the folder after the rewind point. Without
   * this method only the asking chat's changes are rewound.
   */
  confirmRewindOtherChats?(request: RewindOtherChats): Promise<RewindScopeChoice>;
  /**
   * Says that a code rewind left files alone because their current content could not be saved before restoring
   * them (binary, or over the checkpoint size limit), so the restore could not have been undone. `files` are
   * display paths.
   */
  reportRewindUnsafe?(files: string[]): void;
  /**
   * Opens the text of a Pi extension's `editor` dialog in an editor tab. Resolves with the final text when the
   * user is done (the Done action, or closing the tab); undefined when no editor could be opened.
   */
  editDialogText?(request: { title: string; text: string }): Promise<string | undefined>;
  /**
   * Puts new content into the open diff editor of `request.key` without revealing it (its proposal was recomputed
   * while the editor was open); unsaved edits of the proposed side are replaced. False when no undecided proposal
   * with that key is open.
   */
  refreshDiff?(request: DiffRequest): boolean;
  /** Reveals and focuses the Session tree view (the `/tree` command). */
  focusSessionTree?(): Promise<void>;
  /**
   * Asks before Pi restarts in an incognito chat: the new process starts with an empty conversation. Resolves true
   * when the user agreed. Without this method the restart goes ahead.
   */
  confirmIncognitoRestart?(): Promise<boolean>;
  /**
   * Looks for local model servers and shows the results in the Models tab of the settings view. Resolves with the
   * number of servers that answered with models.
   */
  detectModelServers?(): Promise<number>;
}

// ---------------------------------------------------------------------------------------------
// Checkpoints (src/host/checkpoint)
// ---------------------------------------------------------------------------------------------

/** The checkpoint journal and blobs of one working directory, shared by every chat in it (core.md §7). */
export interface CheckpointStore {
  /** Journal records in physical order, including what other chats and windows appended since the last read. */
  records(): Promise<readonly JournalRecord[]>;
  /** The records as of the last read, without touching the disk. */
  cachedRecords(): readonly JournalRecord[];
  /** Stores file content and resolves with its hash. */
  saveBlob(data: Uint8Array): Promise<BlobHash>;
  /** Stored content, or undefined when the blob is missing or damaged. */
  readBlob(hash: BlobHash): Promise<Uint8Array | undefined>;
  /**
   * Appends the records `build` makes for the next free `seq`, serialized with every other append. Resolves with
   * the records written.
   */
  append(build: (startSeq: number) => JournalRecord[]): Promise<JournalRecord[]>;
  /** The records changed (an append here, or new records found on disk). */
  onDidChange(listener: () => void): Unsubscribe;
}

export interface CheckpointService {
  /** The store of a working directory. */
  forCwd(cwd: string): CheckpointStore;
}

// ---------------------------------------------------------------------------------------------
// Composition: the factory each module exports from its index.ts
// ---------------------------------------------------------------------------------------------

/** User settings that affect how Pi is started (`piAtelier.pi.*`). */
export interface PiSettings {
  /** Explicit path to the pi executable; empty to search for it. */
  path: string;
  extraArgs: string[];
  env: Record<string, string>;
}

/** `src/host/pi/index.ts` exports `createPiLauncher: CreatePiLauncher`. */
export type CreatePiLauncher = (deps: {
  getSettings(): PiSettings;
  logger: Logger;
  /** Lowest supported Pi version, for example "1.0.0". */
  minimumVersion: string;
}) => PiLauncher;

/** `src/host/bridge/index.ts` exports `createHostBridge: CreateHostBridge`. */
export type CreateHostBridge = (
  connection: PiConnection,
  options: {
    /** The random token also passed to the Pi process in its environment. */
    token: string;
    logger: Logger;
    /** How long to wait for the first hello. */
    helloTimeoutMs?: number;
  },
) => HostBridge;

/** Settings read by a chat session each time they are needed. */
export interface SessionConfig {
  defaultMode: PermissionMode;
  /** True when `piAtelier.approval.notifyWhenHidden` is on. */
  notifyWhenHidden: boolean;
  /** `piAtelier.chat.enterWhileStreaming`: how a `send` with delivery `auto` is queued while the agent runs. */
  enterWhileStreaming: "steer" | "followUp";
  /**
   * `piAtelier.checkpoints.enabled`. While on, `edit` / `write` round-trip through the approval gate even in
   * `auto` mode so the previous content can be saved first (core.md §5.6).
   */
  checkpointsEnabled: boolean;
  /**
   * `piAtelier.approval.autoAllowReadOnlyShell` (user settings only). In Ask and Accept-edits, shell lines whose every
   * command is on the read-only allow-list and that read only inside the workspace run without asking. Plan mode is
   * not affected (maintainer's decision, 2026-12-03).
   */
  autoAllowReadOnlyShell: boolean;
  /**
   * `piAtelier.approval.autoApproveWebSearch` (user settings only, off by default): `web_search` runs without asking.
   * Off: each search asks, since its query leaves the machine (security audit 2026-12-03, A-14; default off since the
   * maintainer's decision of 2026-12-08).
   */
  autoApproveWebSearch: boolean;
  /**
   * `piAtelier.web.allowLocalFetch`: `web_fetch` to local and private addresses (the policy's `localFetch`). While it
   * is "ask", Auto mode sends every call to the host so that such a fetch can ask (security audit C-3).
   */
  webLocalFetch: "never" | "ask" | "always";
  /** `piAtelier.web.allowedDomains`: hosts (and their subdomains) `web_fetch` opens without asking. */
  webAllowedDomains: string[];
}

/**
 * Storage key of persisted approval rules, in both `SessionDeps.workspaceStorage` (scope `workspace`) and
 * `SessionDeps.userStorage` (scope `user`). The value is an `ApprovalRule[]` (src/shared/approval.ts); entries
 * whose scope does not match the store are ignored.
 */
export const APPROVAL_RULES_KEY = "approval.rules.v1";

export interface SessionDeps {
  launcher: PiLauncher;
  createBridge: CreateHostBridge;
  actions: HostActions;
  logger: Logger;
  /** Absolute paths of the bundled Pi extension files to inject, in load order (bridge first). */
  getExtensionPaths(): string[];
  /**
   * Extra environment for each Pi launch (for example web tool API keys from SecretStorage and the web tool
   * settings). Read on every launch so changed keys apply to the next process. Values the bundled Pi extensions
   * read must be removed from `process.env` by those extensions (see docs/design/services.md).
   */
  getLaunchEnv?(options?: LaunchEnvOptions): Promise<Record<string, string>>;
  /**
   * Moves the secret variables of a launch environment (bridge token, web keys) into a one-time file and returns
   * the environment to launch with (`createSecretsHandoff` in src/host/pi/secretsFile.ts). `dispose()` deletes
   * the file; the session calls it once Pi answered `get_state` or failed to start. Without it the secrets are
   * passed in the environment (tests).
   */
  handOffSecrets?(env: Record<string, string>): Promise<{ env: Record<string, string>; dispose(): void }>;
  getConfig(): SessionConfig;
  /**
   * Folders Pi itself reads during normal work (its skills, prompt templates, themes and bundled docs). Reads there
   * do not ask; writes and secret files still do. Undefined or empty: only the workspace folders.
   */
  piReadRoots?(): readonly string[];
  /** VS Code Workspace Trust. Untrusted workspaces never auto-approve and never load project `.pi` resources. */
  isWorkspaceTrusted(): boolean;
  /** Absolute paths of the open workspace folders (edits inside them count as "inside the workspace"). */
  workspaceFolders(): string[];
  /** The user's home directory (`~` expansion and the protected paths below it). */
  homeDir: string;
  /**
   * Per-workspace persistent storage (`workspaceState`). Workspace-scope approval rules live here under
   * `APPROVAL_RULES_KEY`; they are read and written only while the workspace is trusted. JSON values only.
   */
  workspaceStorage: KeyValueStore;
  /** Per-user persistent storage (`globalState`). User-scope approval rules live here under `APPROVAL_RULES_KEY`. */
  userStorage: KeyValueStore;
  /** Cryptographically random hex string of the given byte length (bridge token, ids). */
  randomHex(bytes: number): string;
  /**
   * Persistent checkpoints (`createCheckpointService` in src/host/checkpoint). Without it nothing is recorded and
   * code rewinds are unavailable; conversation rewinds still work.
   */
  checkpoints?: CheckpointService;
  /**
   * The editor context (`createVscodeIdeContext` in src/host/ide): selection, active file, problems, terminal
   * selection, workspace files and symbols, for the attachment tray and `@` search. Without it the tray has no
   * editor chips and `@` search lists the workspace folders from the disk.
   */
  ide?: IdeContext;
  /**
   * Private temporary folders of incognito chats (`createIncognitoFolders` in src/host/session/incognitoDir.ts).
   * Without it an incognito chat's Pi uses the normal temporary folder (tests).
   */
  incognitoFolders?: IncognitoFolders;
}

/** What a launch environment is for. */
export interface LaunchEnvOptions {
  /**
   * The private temporary folder of an incognito chat: the output guard saves full outputs below it instead of the
   * extension's storage.
   */
  tempDir?: string;
}

/** One private temporary folder: deleted with `dispose()`. */
export interface IncognitoFolder {
  readonly path: string;
  /** Deletes the folder and everything in it (not to the trash). Idempotent; never throws. */
  dispose(): Promise<void>;
}

export interface IncognitoFolders {
  /** A new private folder (0700) for one incognito chat. */
  create(): Promise<IncognitoFolder>;
}

export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): Promise<void>;
}

/** `src/host/session/index.ts` exports `createChatSessionFactory: CreateChatSessionFactory`. */
export type CreateChatSessionFactory = (deps: SessionDeps) => ChatSessionFactory;
