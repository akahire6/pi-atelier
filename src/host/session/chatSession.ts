// One chat: owns one Pi process, keeps the ChatSnapshot up to date, emits delta batches and executes intents.
//
// State machine (docs/design/core.md §11.1):
//   cold ──first need──▶ starting (locate + spawn) ──process up──▶ handshaking ──hello──▶ idle ⇄ running
//   idle returns only on `agent_settled`; any ──unexpected exit──▶ crashed; restart → starting.
// Launcher failures become onboarding states (Pi missing / too old / no model) rather than errors.

import fs from "node:fs/promises";
import path from "node:path";
import {
  BRIDGE_READ_ONLY_TOOLS,
  bridgeAutoAllows,
  extractUrlKeys,
  isPathInside,
  LIST_MCP_RESOURCES_TOOL,
  listedResourceKeys,
  mayTouchDisk,
  noDecisionReason,
  normalizePath,
  type PathInfo,
  pathStyleOf,
  READ_PATH_TOOLS,
  type ReadScope,
  readToolPath,
  resolvePathArgument,
  searchResultUrlKeys,
} from "@shared/approval";
import { PRODUCT_NAME } from "@shared/identity";
import {
  BRIDGE_COMMAND,
  BRIDGE_ENV,
  type BridgeAutoAllow,
  type BridgeEventBody,
  type BridgeHello,
  type BridgeOp,
  type BridgeOpName,
  type BridgeOpResultMap,
  type BridgeToolInfo,
} from "@shared/protocol/bridge";
import { PERMISSION_MODES, type PermissionMode, type ThinkingLevel } from "@shared/protocol/common";
import type { DeltaBatch, UiDelta } from "@shared/protocol/delta";
import type { Intent, IntentKind, SendDelivery } from "@shared/protocol/intents";
import type { UiAction } from "@shared/protocol/messages";
import {
  type AssistantMessage,
  type ContextUsage,
  contentText,
  isKnownEvent,
  type KnownPiEvent,
  type PiEvent,
  type PiEventOf,
  type PiModel,
  type RpcSessionState,
  type RpcSlashCommand,
  type SessionEntry,
} from "@shared/protocol/pi-rpc";
import {
  type ChatSnapshot,
  type ContextVM,
  emptySnapshot,
  type LinkVM,
  type ModelVM,
  type OnboardingKind,
  type OnboardingVM,
  type RowId,
  type SessionVM,
  type UserRowVM,
} from "@shared/protocol/viewmodel";
import type { MemoryCheckpointStore } from "../checkpoint/memoryStore";
import { createNodeIdeContext } from "../ide/nodeIde";
import type { IdeContext } from "../ide/types";
import {
  BridgeNotReadyError,
  type ChatSession,
  type ChatSessionOptions,
  type HostBridge,
  type HostNotice,
  type IncognitoFolder,
  type IntentResult,
  isNoModelMessage,
  type Logger,
  PiCommandError,
  type PiConnection,
  type PiExitInfo,
  PiLaunchError,
  type PiLocateFailure,
  type SessionDeps,
  type Unsubscribe,
} from "../ports";
import { Approvals, hostProtectedGlobs } from "./approvals";
import { BodyStore } from "./bodies";
import { type Clock, realClock } from "./clock";
import { buildTranscript } from "./entries";
import { ExtUi } from "./extui";
import { incognitoDeps } from "./incognito";
import { dispatchIntent } from "./intents";
import { done, errorReply, type Failure, fail, type SessionContext } from "./intents/context";
import { SessionHistory } from "./intents/history";
import { builtinCommands, isThinkingLevel, slashCommands, sortLevels, toModelVM } from "./models";
import { carryNotices } from "./notices";
import { type QueuedImage, QueueTracker, takeQueue } from "./queue";
import { guardFsView, nodeFsView, realPathOf } from "./realPath";
import { RuleStore } from "./rules";
import { RunTracker } from "./run";
import { SnapshotStore } from "./store";
import { type FileReader, Transcript } from "./transcript";
import { type OutgoingPrompt, Tray } from "./tray";

/** How long a prompt may take to be accepted (an extension command answers only when it has finished). */
const PROMPT_TIMEOUT_MS = 60 * 60 * 1000;
const LONG_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
/** Pi's `compact` error for a session shorter than `keepRecentTokens` (same text in Pi 1.0.2 … 1.7.0). */
const NOTHING_TO_COMPACT = /Nothing to compact/i;
/** More crashes than this within the window turn the footer notice into the blocking "crashed" panel. */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;
/** Largest file read for provisional edit / write previews. */
const PREVIEW_FILE_MAX_BYTES = 2 * 1024 * 1024;

type SessionState = "cold" | "starting" | "handshaking" | "idle" | "running" | "crashed" | "disposed";

/** Test seams. Production code uses the defaults. */
export interface SessionInternals {
  clock?: Clock;
  readFile?: FileReader;
}

const AUTO_ALLOW_ORDER: Record<BridgeAutoAllow, number> = { readOnly: 0, nonWrites: 1, all: 2 };

/**
 * Would the bridge, configured with `autoAllow`, have asked the host about this call (core.md §4.7, mitigation 3)?
 * The rule is the bridge's own (`bridgeAutoAllows`), applied leniently where the two sides may see things
 * differently: any tool with a name the bridge lets pass counts as Pi's own, and a read is flagged only when both
 * its written and its real path leave the workspace folders and the working directory (the bridge's default
 * before it is configured) or are secrets. Tools missing from the hello list count like any other.
 */
export function requiresGate(toolName: string, autoAllow: BridgeAutoAllow, input: unknown, scope: ReadScope): boolean {
  if (autoAllow === "all" || autoAllow === "nonWrites")
    return !bridgeAutoAllows(autoAllow, toolName, true, input, scope);
  if (!READ_PATH_TOOLS.has(toolName)) return !BRIDGE_READ_ONLY_TOOLS.has(toolName);
  const raw = readToolPath(toolName, input) ?? ".";
  const lenient = { ...scope, workspaceFolders: [...scope.workspaceFolders, scope.cwd] };
  const { path, textPath } = resolvePathArgument(raw, lenient, "read");
  const leaves = (p: PathInfo) => !p.insideWorkspace || p.isProtected;
  return leaves(path) && leaves(textPath ?? path);
}

export class ChatSessionImpl implements ChatSession, SessionContext {
  readonly key: string;
  readonly cwd: string;
  readonly incognito: boolean;
  /** The injected dependencies; for an incognito chat, with a silent logger and memory checkpoints (incognito.ts). */
  readonly deps: SessionDeps;
  readonly bodies = new BodyStore();
  readonly queue = new QueueTracker();
  readonly transcript: Transcript;
  readonly approvals: Approvals;
  readonly extui: ExtUi;
  readonly rules: RuleStore;
  /** Checkpoints, rewind, the session tree, plan completion and the native diff (intents/history.ts). */
  readonly history: SessionHistory;
  /** The editor context (selection, active file, problems, files) behind the tray and `@` search. */
  readonly ide: IdeContext;
  /** Attachment chips (`snapshot.tray`). */
  readonly tray: Tray;

  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly store: SnapshotStore;
  private readonly run: RunTracker;
  private readonly home: string;

  private state: SessionState = "cold";
  private conn: PiConnection | undefined;
  private bridge: HostBridge | undefined;
  /** Config follow-ups waiting for the agent to settle (see `applyConfigChange`). */
  private pendingConfigChanges = new Set<"refresh-models" | "reload-session" | "restart-session">();
  private subscriptions: Unsubscribe[] = [];
  private starting: Promise<boolean> | undefined;
  private startAttempted = false;
  private loadedSessionId: string | undefined;
  private sessionFile: string | undefined;
  private piVersion: string | undefined;
  private launchTrust: "approve" | "noApprove" | "ask" = "ask";
  private currentModel: PiModel | undefined;
  private autoCompact = true;

  private agentActive = false;
  private promptPending = false;
  /**
   * Stop was pressed while a prompt was being accepted (its preprocessing, a compaction before the run). Pi forgets
   * an abort that arrives before its run starts, so the abort is sent again when the run starts.
   */
  private stopBeforeRun = false;
  private compacting = false;
  /** Manual compactions sent and not answered yet (`compaction_start` comes a little later). */
  private compactRequests = 0;
  private bashRowId: RowId | undefined;

  private readonly tools = new Map<string, BridgeToolInfo>();
  /** What the host configured this process's bridge with (the bridge's defaults until then). */
  private configuredAutoAllow: BridgeAutoAllow = "readOnly";
  /** Workspace folders last sent to this process's bridge (JSON); undefined until sent. */
  private configuredRoots: string | undefined;
  /** What the latest hello reported. It only decides whether a `config` op must be sent again (S7). */
  private reportedAutoAllow: BridgeAutoAllow | undefined;
  private reportedRoots: string | undefined;
  /** The most permissive `autoAllow` the host set that may still apply. Missed-gate detection uses this only. */
  private permissiveAutoAllow: BridgeAutoAllow = "readOnly";
  /** Arguments of running read tools, for missed-gate detection at `tool_execution_end`. */
  private readonly readArgs = new Map<string, unknown>();
  private killReason: { error: string; detail?: string } | undefined;
  private crashTimes: number[] = [];
  private dismissed: OnboardingKind | undefined;
  private waitingApprovals = 0;
  private waitingDialogs = 0;
  private readonly seenUrls = new Set<string>();
  /** Resources `list_mcp_resources` returned: `read_mcp_resource` of one of them runs without asking (A-10). */
  private readonly listedResources = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  private currentTitle: string = PRODUCT_NAME;
  private readonly titleListeners = new Set<(title: string) => void>();
  private readonly uiListeners = new Set<(action: UiAction) => void>();

  /** Incognito: the chat's checkpoints, dropped on dispose. */
  private readonly memoryCheckpoints: MemoryCheckpointStore | undefined;
  /** Incognito: the private temporary folder Pi runs with (TMPDIR), made on the first start, deleted on dispose. */
  private incognitoFolder: IncognitoFolder | undefined;
  /** Incognito: a settings change that needs a new process was not applied (said once per process). */
  private restartSkipped = false;

  constructor(options: ChatSessionOptions, injected: SessionDeps, internals: SessionInternals = {}) {
    if (options.incognito && options.sessionFile !== undefined) {
      throw new Error("an incognito chat cannot resume a session file");
    }
    this.incognito = options.incognito === true;
    if (this.incognito) {
      const wrapped = incognitoDeps(injected);
      this.deps = wrapped.deps;
      this.memoryCheckpoints = wrapped.checkpoints;
    } else {
      this.deps = injected;
      this.memoryCheckpoints = undefined;
    }
    const deps = this.deps;
    this.cwd = options.cwd;
    this.key = options.key ?? `chat-${deps.randomHex(8)}`;
    this.sessionFile = options.sessionFile;
    this.clock = internals.clock ?? realClock;
    this.logger = deps.logger;
    this.home = deps.homeDir;

    const trusted = this.chatTrusted();
    const modes = modesFor(trusted);
    const wanted = deps.getConfig().defaultMode;
    const initial: ChatSnapshot = {
      ...emptySnapshot(this.key, this.clock.now()),
      mode: modes.includes(wanted) ? wanted : "ask",
      modes,
      trust: { workspace: trusted, project: "none" },
      commands: builtinCommands(this.incognito),
    };
    if (!trusted) initial.onboarding = this.untrustedOnboarding();
    this.store = new SnapshotStore(initial, { clock: this.clock, logger: this.logger });
    this.run = new RunTracker(this.clock, (deltas) => this.store.apply(deltas));
    const paths = { cwd: this.cwd, home: this.home };
    this.transcript = new Transcript({
      clock: this.clock,
      logger: this.logger,
      bodies: this.bodies,
      paths,
      store: this.store,
      run: this.run,
      // Before approval: never open a network or device path outside the workspace (security audit B-1).
      readFile:
        internals.readFile ??
        ((abs) =>
          mayTouchDisk(abs, { workspaceFolders: this.workspaceFolders() })
            ? readPreviewFile(abs)
            : Promise.resolve(undefined)),
      onAssistantEnd: (message) => this.onAssistantEnd(message),
      onToolEnd: (event) => this.onToolEnd(event),
    });
    this.rules = new RuleStore({
      workspace: deps.workspaceStorage,
      user: deps.userStorage,
      workspaceTrusted: () => this.chatTrusted(),
      logger: this.logger,
      // Incognito: no rule's command or path is written to VS Code's state (core.md §9.6).
      sessionOnly: this.incognito,
    });
    this.approvals = new Approvals({
      clock: this.clock,
      logger: this.logger,
      transcript: this.transcript,
      paths,
      workspaceFolders: () => this.workspaceFolders(),
      readRoots: () => this.deps.piReadRoots?.() ?? [],
      protectedGlobs: hostProtectedGlobs(this.home),
      // The shared policy never touches a network path outside the workspace; these guards hold even if it did.
      realPath: (p) => (mayTouchDisk(p, { workspaceFolders: this.workspaceFolders() }) ? realPathOf(p) : undefined),
      fs: guardFsView(nodeFsView, (p) => mayTouchDisk(p, { workspaceFolders: this.workspaceFolders() })),
      apply: (deltas) => this.store.apply(deltas),
      mode: () => this.store.current.mode,
      workspaceTrusted: () => this.chatTrusted(),
      // Plan mode keeps its own read-only allow-list whatever this says (maintainer's decision, 2026-12-03).
      flags: () => ({
        readOnlyShell: this.deps.getConfig().autoAllowReadOnlyShell !== false,
        autoApproveWebSearch: this.deps.getConfig().autoApproveWebSearch === true,
        // The web setting decides local fetches for gated calls too (security audit C-3).
        localFetch: this.deps.getConfig().webLocalFetch ?? "never",
      }),
      // `piAtelier.web.allowedDomains` as user allow rules: what the setting has always promised (C-3).
      settingRules: () =>
        (this.deps.getConfig().webAllowedDomains ?? []).map((domain) => ({
          id: `setting:web.allowedDomains:${domain}`,
          scope: "user" as const,
          effect: "allow" as const,
          match: { kind: "webDomain" as const, domain },
        })),
      rules: this.rules,
      toolHints: (name) => this.tools.get(name)?.hints,
      mcpOf: (name) => mcpOf(this.tools.get(name)),
      seenUrlKeys: () => this.seenUrls,
      listedMcpResources: () => this.listedResources,
      onWaitingChanged: (count) => {
        this.waitingApprovals = count;
        this.run.setWaiting(this.waitingApprovals + this.waitingDialogs);
        this.history?.onApprovals();
      },
      beforeAllow: (gate) => this.history?.beforeAllow(gate),
      readOnlyShell: (toolCallId) => this.history?.noteReadOnlyShell(toolCallId),
      editableProposals: () => typeof this.deps.actions.closeDiff === "function",
      onAsk: (vm) => this.notifyIfHidden({ kind: "approvalWaiting", tool: vm.toolName }),
      stopRun: () => void this.stop(),
      newId: () => this.deps.randomHex(8),
    });
    this.extui = new ExtUi({
      clock: this.clock,
      logger: this.logger,
      apply: (deltas) => this.store.apply(deltas),
      current: () => this.store.current,
      respond: (response) => this.conn?.respondUi(response),
      uiAction: (action) => this.uiAction(action),
      onWaitingChanged: (count) => {
        this.waitingDialogs = count;
        this.run.setWaiting(this.waitingApprovals + this.waitingDialogs);
      },
      onDialog: (vm) => this.notifyIfHidden({ kind: "dialogWaiting", title: vm.title }),
    });
    this.ide = deps.ide ?? createNodeIdeContext({ roots: () => this.workspaceFolders() });
    this.tray = new Tray({
      cwd: this.cwd,
      ide: this.ide,
      apply: (deltas) => this.store.apply(deltas),
      current: () => this.store.current,
      newId: () => `att-${deps.randomHex(6)}`,
      logger: this.logger,
    });
    this.history = new SessionHistory(this, { clock: this.clock });
  }

  // ---------------------------------------------------------------------------------------------
  // ChatSession
  // ---------------------------------------------------------------------------------------------

  snapshot(): ChatSnapshot {
    return this.store.snapshot();
  }

  current(): ChatSnapshot {
    return this.store.current;
  }

  onBatch(listener: (batch: DeltaBatch) => void): Unsubscribe {
    return this.store.onBatch(listener);
  }

  onSnapshotInvalidated(listener: () => void): Unsubscribe {
    return this.store.onInvalidated(listener);
  }

  onUiAction(listener: (action: UiAction) => void): Unsubscribe {
    this.uiListeners.add(listener);
    return () => this.uiListeners.delete(listener);
  }

  onTitleChanged(listener: (title: string) => void): Unsubscribe {
    this.titleListeners.add(listener);
    return () => this.titleListeners.delete(listener);
  }

  get title(): string {
    return this.currentTitle;
  }

  get mode(): PermissionMode {
    return this.store.current.mode;
  }

  get busy(): boolean {
    return (
      this.agentActive ||
      this.promptPending ||
      this.compacting ||
      this.compactRequests > 0 ||
      this.bashRowId !== undefined
    );
  }

  handleIntent<K extends IntentKind>(intent: Extract<Intent, { kind: K }>): Promise<IntentResult<K>> {
    return dispatchIntent<K>(this, intent);
  }

  setVisible(visible: boolean): void {
    this.store.setVisible(visible);
    if (visible && !this.startAttempted && this.state === "cold") void this.ensureStarted();
  }

  onWorkspaceTrustChanged(windowTrusted: boolean): void {
    if (this.isDisposed()) return;
    // A chat outside the workspace stays untrusted whatever the window says (audit B-9).
    const trusted = windowTrusted && this.inWorkspace();
    const current = this.store.current;
    const modes = modesFor(trusted);
    const deltas: UiDelta[] = [];
    if (JSON.stringify(current.modes) !== JSON.stringify(modes)) deltas.push({ t: "set", key: "modes", value: modes });
    if (!modes.includes(current.mode)) deltas.push({ t: "set", key: "mode", value: "ask" });
    if (current.trust.workspace !== trusted) {
      deltas.push({ t: "set", key: "trust", value: { ...current.trust, workspace: trusted } });
    }
    if (trusted && current.onboarding?.kind === "untrusted") deltas.push({ t: "unset", key: "onboarding" });
    if (!trusted && !current.onboarding && this.dismissed !== "untrusted") {
      deltas.push({ t: "set", key: "onboarding", value: this.untrustedOnboarding() });
    }
    if (deltas.length === 0) return;
    this.store.apply(deltas);
    if (!modes.includes(current.mode)) this.transcript.addNotice("modeChanged", { mode: "ask" });
    // Rules and the mode ceiling depend on trust: answer what the policy now decides on its own.
    this.approvals.reevaluate();
    if (this.connection()) void this.configureBridge();
    // A running Pi keeps the project trust it was started with (`--no-approve`); tell the user once.
    if (trusted && this.connection() && this.launchTrust === "noApprove") {
      this.deps.actions.notifyNotice({ kind: "trustGranted" }, this.key);
    }
  }

  async dispose(): Promise<void> {
    if (this.state === "disposed") return;
    this.state = "disposed";
    const connection = this.conn;
    this.detach();
    this.run.dispose();
    this.extui.dispose();
    this.tray.dispose();
    this.history.dispose();
    this.store.dispose();
    this.bodies.clear();
    this.titleListeners.clear();
    this.uiListeners.clear();
    await connection?.dispose().catch((error: unknown) => this.logger.warn("dispose failed", error));
    // Incognito: Pi has exited, so nothing writes into its temporary folder any more.
    this.memoryCheckpoints?.clear();
    await this.incognitoFolder?.dispose();
    this.incognitoFolder = undefined;
  }

  // ---------------------------------------------------------------------------------------------
  // SessionContext
  // ---------------------------------------------------------------------------------------------

  connection(): PiConnection | undefined {
    return this.state === "idle" || this.state === "running" ? this.conn : undefined;
  }

  isStreaming(): boolean {
    return this.agentActive || this.promptPending || this.compacting;
  }

  async ready(): Promise<
    { ok: true; connection: PiConnection } | { ok: false; error: { code: "notReady"; message: string } }
  > {
    const started = await this.ensureStarted();
    const connection = this.connection();
    if (started && connection?.alive) return { ok: true, connection };
    const onboarding = this.store.current.onboarding?.kind;
    return {
      ok: false,
      error: {
        code: "notReady",
        message: `Pi is not running (${onboarding ?? this.store.current.link.error ?? this.state})`,
      },
    };
  }

  uiAction(action: UiAction): void {
    for (const listener of [...this.uiListeners]) {
      try {
        listener(action);
      } catch (error) {
        this.logger.error("ui action listener failed", error);
      }
    }
  }

  /** Applies view-model deltas (used by `history`). */
  applyDeltas(deltas: UiDelta[]): void {
    this.store.apply(deltas);
  }

  /** Runs a bridge op on the live process (used by `history`). */
  bridgeOp<N extends BridgeOpName>(op: Extract<BridgeOp, { name: N }>): Promise<BridgeOpResultMap[N]> {
    const bridge = this.connection() ? this.bridge : undefined;
    if (!bridge) return Promise.reject(new BridgeNotReadyError("Pi is not running"));
    return bridge.op(op);
  }

  // ---------------------------------------------------------------------------------------------
  // Process lifecycle
  // ---------------------------------------------------------------------------------------------

  /** Starts Pi when it is not running. Resolves true once the session is ready. */
  ensureStarted(): Promise<boolean> {
    if (this.state === "idle" || this.state === "running") return Promise.resolve(true);
    if (this.state === "disposed") return Promise.resolve(false);
    const onboarding = this.store.current.onboarding?.kind;
    if (onboarding === "crashed" || onboarding === "bridgeConflict") return Promise.resolve(false);
    if (!this.starting) {
      this.starting = this.start()
        .catch((error: unknown) => {
          this.logger.error("starting Pi failed", error);
          return false;
        })
        .finally(() => {
          this.starting = undefined;
          // Config changes that arrived during the handshake (correctness review F18).
          this.flushConfigWhenIdle();
        });
    }
    return this.starting;
  }

  private async start(): Promise<boolean> {
    this.startAttempted = true;
    this.state = "starting";
    this.setLink({ state: "starting" });

    const located = await this.deps.launcher.locate().catch((error: unknown) => {
      this.logger.error("locating Pi failed", error);
      return { ok: false as const, failure: { reason: "notFound" as const, searched: [] } };
    });
    if (this.isDisposed()) return false;
    if (!located.ok) {
      this.state = "cold";
      this.setLink({ state: "cold" });
      this.setOnboarding(locateOnboarding(located.failure));
      return false;
    }
    this.piVersion = located.binary.version;
    this.clearOnboarding(["piMissing", "piTooOld"]);
    this.setLink({ state: "starting" });

    const token = this.deps.randomHex(24);
    const trusted = this.chatTrusted();
    this.launchTrust = trusted ? "ask" : "noApprove";
    // Incognito: a conversation on screen is lost when a new process starts (it lived in the old one's memory).
    const lostConversation = this.incognito && this.hasConversation();
    this.restartSkipped = false;
    let connection: PiConnection;
    try {
      const tempDir = await this.incognitoTempDir();
      if (this.isDisposed()) return false;
      // Extra environment from the services (web tool keys and settings). The bridge token always wins.
      const extraEnv = (await this.deps.getLaunchEnv?.(tempDir ? { tempDir } : undefined)) ?? {};
      if (this.isDisposed()) return false;
      // The bridge token always wins. PIA_PROJECT_TRUST is always set (empty: ask about a project's own resources),
      // so no other layer — the process, a login shell, a setting, a stored variable — can decide it (audit B-5).
      // Incognito: Pi's saved shell output, MCP files and its commands' temporary files go to the private folder.
      const launchEnv = {
        ...extraEnv,
        ...(tempDir ? { TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir } : {}),
        [BRIDGE_ENV.token]: token,
        [BRIDGE_ENV.projectTrust]: "",
      };
      // The token and the web keys reach Pi in a one-time file, not in its environment, which its children could
      // read (`ps eww $PPID`). The file is deleted once Pi answered `get_state` (`launch` resolved) or failed.
      const handoff = this.deps.handOffSecrets ? await this.deps.handOffSecrets(launchEnv) : undefined;
      try {
        connection = await this.deps.launcher.launch({
          cwd: this.cwd,
          ...(this.incognito
            ? { noSession: true, logger: this.logger }
            : this.sessionFile !== undefined
              ? { sessionFile: this.sessionFile }
              : {}),
          extensions: this.deps.getExtensionPaths(),
          trust: this.launchTrust,
          env: handoff?.env ?? launchEnv,
        });
      } finally {
        handoff?.dispose();
      }
    } catch (error) {
      if (this.isDisposed()) return false;
      this.launchFailed(error);
      return false;
    }
    if (this.isDisposed()) {
      void connection.dispose();
      return false;
    }
    // No `await` between launch() and attach(): the connection delivers the records Pi wrote during startup
    // (the bridge hello among them) right after the first subscription, and every listener must see them.
    const exited = this.attach(connection, token);
    this.state = "handshaking";
    const bridge = this.bridge;
    if (!bridge) return false;
    let hello: BridgeHello;
    try {
      const first = await Promise.race([bridge.ready.then((h) => ({ hello: h })), exited.then(() => null)]);
      if (first === null) return false;
      hello = first.hello;
    } catch (error) {
      this.logger.error("the approval bridge did not say hello", error);
      await this.kill("bridge-missing", error instanceof Error ? error.message : String(error));
      return false;
    }
    if (this.conn !== connection) return false;
    await this.loadSession(connection, hello);
    if (this.conn !== connection || !connection.alive) return false;
    if (lostConversation) this.transcript.addNotice("incognitoRestarted", undefined, "warning");
    this.state = this.agentActive ? "running" : "idle";
    this.setLink({ state: "ready" });
    return true;
  }

  /** Incognito: the chat's private temporary folder (made once). Undefined for other chats or without the service. */
  private async incognitoTempDir(): Promise<string | undefined> {
    if (!this.incognito || !this.deps.incognitoFolders) return undefined;
    if (!this.incognitoFolder) {
      const folder = await this.deps.incognitoFolders.create();
      if (this.isDisposed()) {
        await folder.dispose();
        return undefined;
      }
      this.incognitoFolder = folder;
    }
    return this.incognitoFolder.path;
  }

  /** The chat shows messages of Pi's session (not only host notices). */
  private hasConversation(): boolean {
    return this.store.current.rows.some((row) => row.entryId !== undefined);
  }

  private launchFailed(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error("Pi failed to start", message);
    if (error instanceof PiLaunchError && error.reason === "locate" && error.locateFailure) {
      this.state = "cold";
      this.setLink({ state: "cold" });
      this.setOnboarding(locateOnboarding(error.locateFailure));
      return;
    }
    const noModel =
      error instanceof PiLaunchError ? error.noModel || isNoModelMessage(error.stderrTail) : isNoModelMessage(message);
    if (noModel) {
      this.state = "cold";
      this.setLink({ state: "cold" });
      this.setOnboarding({ kind: "noModel" });
      return;
    }
    if (error instanceof PiLaunchError) {
      const code =
        error.reason === "exited"
          ? error.signal
            ? `signal:${error.signal}`
            : `exit:${String(error.exitCode ?? "?")}`
          : error.reason;
      this.recordCrash({ error: code, stderrTail: error.stderrTail || message });
      return;
    }
    this.recordCrash({ error: "spawn", stderrTail: message });
  }

  /** Subscribes to a new connection. Resolves when the process exits. */
  private attach(connection: PiConnection, token: string): Promise<void> {
    this.conn = connection;
    const bridge = this.deps.createBridge(connection, { token, logger: this.logger });
    this.bridge = bridge;
    this.tools.clear();
    // A new process: its bridge starts from the defaults, whatever an earlier one was configured with.
    this.configuredAutoAllow = "readOnly";
    this.configuredRoots = undefined;
    this.reportedAutoAllow = undefined;
    this.reportedRoots = undefined;
    this.readArgs.clear();
    let exited: () => void = () => {};
    const exit = new Promise<void>((resolve) => {
      exited = resolve;
    });
    this.subscriptions = [
      connection.onEvent((event) => this.onPiEvent(connection, event)),
      connection.onExit((info) => {
        exited();
        this.onExit(connection, info);
      }),
      connection.onStderr((line) => this.logger.debug(`pi: ${line}`)),
      bridge.onHello((hello) => this.onHello(connection, hello)),
      bridge.onGate((gate) => {
        if (this.conn !== connection) return;
        // A re-issued gate makes the checkpoint taken for its earlier revision stale.
        this.history.onGate(gate);
        this.approvals.onGate(gate);
        this.history.afterGate(gate);
      }),
      bridge.onEvent((event) => this.onBridgeEvent(connection, event)),
      bridge.onForeignUiRequest((request) => {
        if (this.conn === connection) this.extui.handle(request);
      }),
    ];
    return exit;
  }

  private detach(): void {
    for (const unsubscribe of this.subscriptions) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
    this.subscriptions = [];
    this.bridge?.dispose();
    this.bridge = undefined;
    this.conn = undefined;
  }

  /** Stops the process on purpose; `error` makes the stop count as a crash (for example a missing bridge). */
  private async kill(error: string, detail?: string): Promise<void> {
    const connection = this.conn;
    if (!connection) return;
    this.killReason = detail === undefined ? { error } : { error, detail };
    await connection.dispose().catch((e: unknown) => this.logger.warn("stopping Pi failed", e));
    // Make sure the exit is handled even if the connection did not report it.
    this.onExit(connection, { code: null, signal: null, expected: true, stderrTail: "" });
  }

  private onExit(connection: PiConnection, info: PiExitInfo): void {
    if (connection !== this.conn) return;
    const wasBusy = this.busy || this.state === "running";
    this.detach();
    this.history.onProcessExit();
    this.endRun(wasBusy);
    // The next process reads the configuration as it is now.
    this.pendingConfigChanges.clear();
    const reason = this.killReason;
    this.killReason = undefined;
    if (this.isDisposed()) return;
    if (info.expected && !reason) {
      this.state = "cold";
      this.setLink({ state: "cold" });
      return;
    }
    if (reason?.error === "bridge-missing")
      this.transcript.addNotice("bridgeMissing", undefined, "error", reason.detail);
    const error = reason?.error ?? (info.signal ? `signal:${info.signal}` : `exit:${String(info.code)}`);
    const stderrTail = info.stderrTail || reason?.detail || "";
    this.recordCrash({ error, stderrTail });
    // Someone may be waiting for the run in another editor: say that it ended.
    if (wasBusy && !this.store.isVisible) {
      // The exit code or signal only: stderr is the process's own text (audit B-2); the chat shows it.
      this.deps.actions.notifyNotice({ kind: "processCrashed", detail: error }, this.key);
    }
  }

  private recordCrash(crash: { error: string; stderrTail: string }): void {
    this.state = "crashed";
    const now = this.clock.now();
    this.crashTimes = [...this.crashTimes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    const link: LinkVM = { state: "crashed", error: crash.error };
    if (crash.stderrTail) link.stderrTail = crash.stderrTail;
    this.setLink(link);
    if (this.crashTimes.length >= CRASH_LIMIT) {
      this.setOnboarding(crash.stderrTail ? { kind: "crashed", detail: crash.stderrTail } : { kind: "crashed" });
    }
  }

  /** Everything tied to a running process ends: streaming rows, approvals, dialogs, queue, run phase. */
  private endRun(interrupted: boolean): void {
    if (interrupted) {
      this.transcript.finishRun(true);
      this.transcript.addNotice("interrupted", undefined, "warning");
    }
    this.approvals.clear();
    this.extui.reset();
    if (!this.queue.isEmpty) {
      this.queue.clear();
      this.store.apply([{ t: "set", key: "queue", value: this.queue.vm }]);
    }
    this.agentActive = false;
    this.promptPending = false;
    this.stopBeforeRun = false;
    this.compacting = false;
    this.bashRowId = undefined;
    this.run.settle();
  }

  applyConfigChange(change: "refresh-models" | "reload-session" | "restart-session"): void {
    if (this.isDisposed()) return;
    // Without a process, the next start reads the new configuration. While Pi starts, the change waits for the
    // handshake to finish (correctness review F18).
    const starting = this.state === "starting" || this.state === "handshaking";
    if (!starting && !this.connection()) return;
    this.pendingConfigChanges.add(change);
    this.flushConfigWhenIdle();
  }

  /**
   * Config follow-ups wait until nothing is in progress: a run, a prompt being accepted, a `!command` or a manual
   * compaction. Pi stays idle during the last two, but a reload or a restart would cut them off (correctness review
   * F8). Whatever ends last flushes them.
   */
  private canApplyConfig(): boolean {
    return this.state === "idle" && !this.busy;
  }

  private flushConfigWhenIdle(): void {
    if (this.pendingConfigChanges.size > 0 && this.canApplyConfig()) this.enqueue(() => this.flushConfigChanges());
  }

  /** Runs the queued config follow-ups, strongest first (a restart covers a reload, a reload covers models). */
  private async flushConfigChanges(): Promise<void> {
    const pending = this.pendingConfigChanges;
    if (pending.size === 0 || !this.canApplyConfig()) return;
    this.pendingConfigChanges = new Set();
    try {
      if (pending.has("restart-session")) {
        if (this.keepIncognitoConversation()) return;
        await this.restartProcess();
      } else if (pending.has("reload-session")) {
        await this.bridge?.op({ name: "reload" });
      } else if (pending.has("refresh-models")) {
        await this.bridge?.op({ name: "refreshModels" });
        await this.refreshCurrentModel();
      }
    } catch (error) {
      this.logger.warn("applying a configuration change failed; restarting Pi", error);
      if (this.keepIncognitoConversation()) return;
      await this.restartProcess();
    }
  }

  /**
   * Incognito: a new process would start with an empty conversation, so a settings change does not restart Pi on its
   * own. The chat says so once; the new settings apply to new chats, or here after Restart Pi (which asks first).
   */
  private keepIncognitoConversation(): boolean {
    if (!this.incognito || !this.hasConversation()) return false;
    if (!this.restartSkipped) {
      this.restartSkipped = true;
      this.transcript.addNotice("incognitoRestartSkipped");
    }
    return true;
  }

  /** Restart Pi (the user asked). An incognito chat asks first when the restart would lose its conversation. */
  async restart(): Promise<IntentResult<"process.restart">> {
    const confirm = this.deps.actions.confirmIncognitoRestart;
    if (this.incognito && this.hasConversation() && confirm && !(await confirm.call(this.deps.actions))) {
      return done();
    }
    return this.restartProcess();
  }

  private async restartProcess(): Promise<IntentResult<"process.restart">> {
    const connection = this.conn;
    const starting = this.starting;
    if (connection) {
      await connection.dispose().catch((error: unknown) => this.logger.warn("stopping Pi failed", error));
      this.onExit(connection, { code: 0, signal: null, expected: true, stderrTail: "" });
    }
    // A start still under way (Restart pressed during the handshake) ends with the process stopped above: wait for
    // it, or `ensureStarted` below would hand back its failure instead of starting again.
    if (starting) await starting;
    this.crashTimes = [];
    this.clearOnboarding(["crashed", "bridgeConflict"]);
    this.startAttempted = false;
    const ok = await this.ensureStarted();
    return ok ? done() : fail("notReady", `Pi did not start (${this.store.current.link.error ?? "see onboarding"})`);
  }

  async retryDetect(): Promise<IntentResult<"onboarding.action">> {
    this.deps.launcher.invalidate();
    this.clearOnboarding(["piMissing", "piTooOld", "noModel", "crashed", "bridgeConflict"]);
    this.crashTimes = [];
    await this.ensureStarted();
    return done();
  }

  dismissOnboarding(): IntentResult<"onboarding.action"> {
    const current = this.store.current.onboarding;
    if (!current) return done();
    if (current.kind !== "serverDown" && current.kind !== "untrusted") {
      return fail("refused", `${current.kind} cannot be dismissed`);
    }
    this.dismissed = current.kind;
    if (current.kind === "serverDown" && this.store.current.model) {
      this.store.apply([{ t: "set", key: "model", value: { ...this.store.current.model, health: "unknown" } }]);
    }
    this.store.apply([{ t: "unset", key: "onboarding" }]);
    return done();
  }

  /** A scan for local model servers finished: the model setup says how many were found. */
  noteDetectedServers(count: number): void {
    if (this.store.current.onboarding?.kind === "noModel")
      this.setOnboarding({ kind: "noModel", detectedServers: count });
  }

  private isDisposed(): boolean {
    return this.state === "disposed";
  }

  // ---------------------------------------------------------------------------------------------
  // Hello, loading the session
  // ---------------------------------------------------------------------------------------------

  private applyHello(hello: BridgeHello): void {
    this.tools.clear();
    for (const tool of hello.tools) this.tools.set(tool.name, tool);
    // Only a reason to configure again (`configureBridge`). Missed-gate detection never takes the bridge's word for
    // what it lets through: a tampered bridge could report `all` (S7).
    this.reportedAutoAllow = hello.config.autoAllow;
    this.reportedRoots = hello.config.roots === undefined ? undefined : JSON.stringify(hello.config.roots);
    if (hello.sessionFile) this.sessionFile = hello.sessionFile;
    const project: ChatSnapshot["trust"]["project"] = hello.trusted
      ? "trusted"
      : this.launchTrust === "noApprove"
        ? "untrusted"
        : "undecided";
    const trust = { workspace: this.chatTrusted(), project };
    const current = this.store.current;
    const deltas: UiDelta[] = [];
    if (current.trust.workspace !== trust.workspace || current.trust.project !== trust.project) {
      deltas.push({ t: "set", key: "trust", value: trust });
    }
    if (current.session && current.session.id === hello.sessionId) {
      const session: SessionVM = { ...current.session, cwd: hello.cwd };
      if (hello.sessionFile) session.file = hello.sessionFile;
      deltas.push({ t: "set", key: "session", value: session });
    }
    if (hello.piVersion && hello.piVersion !== this.piVersion) this.piVersion = hello.piVersion;
    this.store.apply(deltas);
  }

  private onHello(connection: PiConnection, hello: BridgeHello): void {
    if (connection !== this.conn || this.loadedSessionId === undefined) return;
    this.applyHello(hello);
    void this.configureBridge();
    if (hello.sessionId !== this.loadedSessionId) {
      // Another session is now loaded in this process (new / resume / fork): rebuild everything.
      this.enqueue(async () => {
        if (this.conn === connection) await this.loadSession(connection, hello);
      });
    }
  }

  private onBridgeEvent(connection: PiConnection, event: BridgeEventBody): void {
    if (connection !== this.conn) return;
    switch (event.name) {
      case "tools":
        this.tools.clear();
        for (const tool of event.tools) this.tools.set(tool.name, tool);
        return;
      case "tree":
        if (event.leafId !== this.transcript.leafId) {
          this.enqueue(async () => {
            if (this.conn === connection) await this.loadSession(connection, undefined);
          });
        }
        this.history.noteTreeMoved();
        // A rewind started here puts the typed prompt back itself.
        if (event.editorText && !this.history.ownsNavigation) this.uiAction({ t: "setDraft", text: event.editorText });
        return;
      case "inputChanged":
        this.logger.warn(
          `tool ${event.tool} (${event.toolCallId}) ran with arguments that differ from the approved ones`,
        );
        return;
      case "log":
        if (event.level === "error") this.logger.error(`bridge: ${event.message}`);
        else if (event.level === "warning") this.logger.warn(`bridge: ${event.message}`);
        else this.logger.info(`bridge: ${event.message}`);
        return;
    }
  }

  /**
   * Reads everything from Pi and replaces the snapshot (start, restart, session switch, navigation). A failure is
   * said in the chat (`loadFailed`, with the error), not only logged: the transcript may be incomplete or stale.
   * Resolves false then.
   */
  private async loadSession(connection: PiConnection, hello: BridgeHello | undefined): Promise<boolean> {
    try {
      await this.buildSession(connection, hello);
      return true;
    } catch (error) {
      // The process went away meanwhile: its exit has a notice of its own.
      if (this.conn !== connection || this.isDisposed()) return false;
      this.logger.error("loading the session failed", error);
      const last = this.store.current.rows.at(-1);
      if (last?.kind !== "notice" || last.code !== "loadFailed") {
        const detail = error instanceof Error ? error.message : String(error);
        const command = error instanceof PiCommandError ? `${error.command}: ` : "";
        this.transcript.addNotice("loadFailed", undefined, "error", `${command}${detail}`);
      }
      return false;
    }
  }

  private async buildSession(connection: PiConnection, hello: BridgeHello | undefined): Promise<void> {
    if (hello) {
      this.applyHello(hello);
      await this.configureBridge();
      if (this.store.current.mode === "plan") await this.planOp(true);
    }
    const [state, levels, entries, commands, stats] = await Promise.all([
      this.optional(connection.request("get_state", {})),
      this.optional(connection.request("get_available_thinking_levels", {})),
      connection.request("get_entries", {}),
      this.optional(connection.request("get_commands", {})),
      this.optional(connection.request("get_session_stats", {})),
    ]);
    if (this.conn !== connection) return;

    this.currentModel = state?.model;
    if (state) this.autoCompact = state.autoCompactionEnabled;
    const model = this.modelVM(state, levels?.levels);
    // A new generation of bodies: what this build does not keep again is dropped below (no `await` in between).
    this.bodies.beginRebuild();
    const built = buildTranscript(entries.entries, entries.leafId, {
      cwd: this.cwd,
      home: this.home,
      bodies: this.bodies,
    });
    this.collectSeenUrls(entries.entries);
    this.history.decorate(built.rows);
    const page = this.transcript.load(built);
    const sessionId = state?.sessionId ?? hello?.sessionId ?? this.loadedSessionId ?? "";
    const session: SessionVM = { id: sessionId, cwd: hello?.cwd ?? this.cwd, leafId: entries.leafId };
    const file = state?.sessionFile ?? hello?.sessionFile ?? this.sessionFile;
    if (file) {
      session.file = file;
      this.sessionFile = file;
    }
    const name = state?.sessionName ?? built.sessionName;
    if (name) session.name = name;
    const current = this.store.current;
    // A chat without entries has no session file, and Pi gives it a new id on each start: still the same chat.
    const sameSession =
      this.loadedSessionId === undefined ||
      this.loadedSessionId === sessionId ||
      !current.rows.some((row) => row.entryId !== undefined);
    this.loadedSessionId = sessionId;

    // Notices the host added (interrupted, bridge missing, mode changes…) have no entry to come back from: they keep
    // their place after the entry they followed, and belong to their session only (fork / new / switch drop them).
    const rows = sameSession
      ? carryNotices(current.rows, page.rows, entries.entries, !page.page.hasMoreBefore)
      : page.rows;
    const next: Omit<ChatSnapshot, "seq"> = {
      ...current,
      link: { state: "ready", ...(this.piVersion ? { piVersion: this.piVersion } : {}) },
      session,
      run: this.run.vm(),
      model,
      context: this.contextVM(stats?.contextUsage, model),
      rows,
      page: page.page,
      queue: this.queue.vm,
      commands: commands ? slashCommands(commands.commands, this.incognito) : current.commands,
    };
    delete next.plan;
    if (!model) next.onboarding = { kind: "noModel" };
    else if (current.onboarding?.kind === "noModel") delete next.onboarding;
    this.store.reset(next);
    this.bodies.endRebuild([...this.tray.imageIds(), ...this.queue.imageIds()]);
    this.updateTitle();
    this.history.afterLoad();
  }

  private optional<T>(promise: Promise<T>): Promise<T | undefined> {
    return promise.catch((error: unknown) => {
      this.logger.warn("Pi request failed", error);
      return undefined;
    });
  }

  private modelVM(state: RpcSessionState | undefined, levels: ThinkingLevel[] | undefined): ModelVM | null {
    const model = state?.model;
    if (!model) return null;
    const thinking = isThinkingLevel(state.thinkingLevel) ? state.thinkingLevel : "off";
    return toModelVM(model, thinking, levels ?? [thinking]);
  }

  private contextVM(usage: ContextUsage | undefined, model: ModelVM | null): ContextVM | null {
    const window = usage?.contextWindow ?? model?.contextWindow;
    if (!window) return null;
    const tokens = usage ? usage.tokens : null;
    const percent = usage?.percent ?? (tokens === null ? null : (tokens / window) * 100);
    return {
      tokens,
      window,
      percent: percent === null ? null : Math.round(percent),
      autoCompact: this.autoCompact,
    };
  }

  /**
   * URLs a `web_fetch` may open without asking: those the user typed and the structured results of `web_search`
   * (`details.results[].url`). Never URLs from tool result text: it repeats what the model wrote (S1).
   */
  private collectSeenUrls(entries: readonly SessionEntry[]): void {
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = (
        entry as {
          message?: { role?: string; content?: unknown; toolName?: string; details?: unknown; isError?: boolean };
        }
      ).message;
      if (message?.role === "user") {
        for (const key of extractUrlKeys(contentText(message.content as string | unknown[]))) this.seenUrls.add(key);
      } else if (message?.role === "toolResult" && message.toolName === "web_search" && message.isError !== true) {
        for (const key of searchResultUrlKeys(message.details)) this.seenUrls.add(key);
      } else if (
        message?.role === "toolResult" &&
        message.toolName === LIST_MCP_RESOURCES_TOOL &&
        message.isError !== true
      ) {
        for (const key of listedResourceKeys(message.content)) this.listedResources.add(key);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Pi events
  // ---------------------------------------------------------------------------------------------

  private onPiEvent(connection: PiConnection, event: PiEvent): void {
    if (connection !== this.conn) return;
    this.run.activity();
    if (isKnownEvent(event)) this.beforeTranscript(connection, event);
    this.transcript.onEvent(event);
    this.history.onPiEvent(event);
    if (isKnownEvent(event)) this.afterTranscript(connection, event);
  }

  private beforeTranscript(connection: PiConnection, event: KnownPiEvent): void {
    switch (event.type) {
      case "agent_start":
        this.agentActive = true;
        this.approvals.beginRun();
        this.extui.runStarted();
        this.promptPending = false;
        if (this.stopBeforeRun) {
          this.stopBeforeRun = false;
          this.logger.info("stopping the run that started after Stop was pressed");
          void connection
            .request("abort", {}, { timeoutMs: LONG_COMMAND_TIMEOUT_MS })
            .catch((error: unknown) => this.logger.warn("abort failed", error));
        }
        this.permissiveAutoAllow = this.configuredAutoAllow;
        if (this.state === "idle") this.state = "running";
        this.run.begin("connecting");
        return;
      case "turn_start":
        this.run.turnStart();
        return;
      case "compaction_start":
        this.compacting = true;
        return;
      case "queue_update": {
        const change = this.queue.update(event.steering, event.followUp);
        if (change.removed.length > 0) this.transcript.noteDequeued(change.removed);
        this.store.apply([{ t: "set", key: "queue", value: change.vm }]);
        return;
      }
      case "message_end": {
        const message = event.message as { role?: string; content?: unknown };
        if (message.role === "user") {
          for (const key of extractUrlKeys(contentText(message.content as string | unknown[]))) this.seenUrls.add(key);
        }
        return;
      }
      case "tool_execution_start":
        if (READ_PATH_TOOLS.has(event.toolName)) this.readArgs.set(event.toolCallId, event.args);
        this.logAutoModeCall(event);
        return;
      default:
        return;
    }
  }

  private afterTranscript(connection: PiConnection, event: KnownPiEvent): void {
    switch (event.type) {
      case "message_start":
        if ((event.message as { role?: string }).role === "user") this.recordSentAttachments();
        return;
      case "turn_end":
        this.enqueue(() => this.reconcile(connection, true));
        return;
      case "agent_settled":
        this.agentActive = false;
        this.promptPending = false;
        this.stopBeforeRun = false;
        this.readArgs.clear();
        this.transcript.finishRun(event.aborted === true);
        this.approvals.clear();
        this.extui.runEnded(event.aborted === true);
        this.run.settle();
        if (this.state === "running") this.state = "idle";
        this.enqueue(() => this.reconcile(connection, true));
        // After the reconciliation: the plan card, checkpoints and branch pagers of the new rows.
        this.enqueue(() => this.history.afterRun());
        this.updateTitle();
        this.flushConfigWhenIdle();
        return;
      case "compaction_end":
        this.compacting = false;
        this.run.compactionEnd(this.agentActive);
        if (event.result) {
          const context = this.store.current.context;
          if (context)
            this.store.apply([{ t: "set", key: "context", value: { ...context, tokens: null, percent: null } }]);
        }
        if (!this.agentActive) this.enqueue(() => this.reconcile(connection, false));
        this.flushConfigWhenIdle();
        return;
      case "auto_retry_start":
        this.run.retryWait({
          kind: "request",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          until: this.clock.now() + event.delayMs,
          error: event.errorMessage,
        });
        return;
      case "auto_retry_end":
        this.run.retryDone();
        return;
      case "summarization_retry_scheduled":
        this.run.retryWait({
          kind: "summarization",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          until: this.clock.now() + event.delayMs,
          error: event.errorMessage,
        });
        return;
      case "summarization_retry_attempt_start":
        this.run.retryDone();
        this.run.compactionStart();
        return;
      case "summarization_retry_finished":
        this.run.retryDone();
        return;
      case "session_info_changed": {
        const session = this.store.current.session;
        if (session) {
          const next: SessionVM = { ...session };
          if (event.name) next.name = event.name;
          else delete next.name;
          this.store.apply([{ t: "set", key: "session", value: next }]);
          this.updateTitle();
        }
        return;
      }
      case "thinking_level_changed": {
        const model = this.store.current.model;
        if (model && model.thinking !== event.level) {
          this.store.apply([{ t: "set", key: "model", value: { ...model, thinking: event.level } }]);
        }
        return;
      }
      case "bash_execution_update":
        if (this.bashRowId !== undefined) this.transcript.userBashOutput(this.bashRowId, event.delta);
        return;
      default:
        return;
    }
  }

  private onAssistantEnd(message: AssistantMessage): void {
    const model = this.store.current.model;
    const onboarding = this.store.current.onboarding;
    if (message.stopReason === "error") {
      const detail = message.errorMessage ?? "";
      if (model && looksUnreachable(detail)) {
        const deltas: UiDelta[] = [{ t: "set", key: "model", value: { ...model, health: "down" } }];
        if (
          this.dismissed !== "serverDown" &&
          (!onboarding || onboarding.kind === "serverDown" || onboarding.kind === "untrusted")
        ) {
          const down: OnboardingVM = { kind: "serverDown", provider: model.provider, model: model.id, detail };
          if (this.currentModel?.baseUrl) down.baseUrl = this.currentModel.baseUrl;
          deltas.push({ t: "set", key: "onboarding", value: down });
        }
        this.store.apply(deltas);
      }
      return;
    }
    const deltas: UiDelta[] = [];
    if (model && model.health !== "ok") deltas.push({ t: "set", key: "model", value: { ...model, health: "ok" } });
    if (onboarding?.kind === "serverDown") deltas.push({ t: "unset", key: "onboarding" });
    this.dismissed = this.dismissed === "serverDown" ? undefined : this.dismissed;
    this.store.apply(deltas);
  }

  /**
   * In Auto mode the bridge runs commands (and, without checkpoints, writes) without asking the host (core.md §5.6),
   * so `Approvals` never sees them: log those here, by the bridge's own rule, before they run. Plain reads that pass
   * in every mode are not logged. Judged from the text only (no real paths), since it decides nothing.
   */
  private logAutoModeCall(event: PiEventOf<"tool_execution_start">): void {
    const autoAllow = this.configuredAutoAllow;
    if (autoAllow === "readOnly") return;
    const scope: ReadScope = { cwd: this.cwd, home: this.home, workspaceFolders: this.workspaceFolders() };
    if (requiresGate(event.toolName, autoAllow, event.args, scope)) return;
    if (!requiresGate(event.toolName, "readOnly", event.args, scope)) return;
    this.approvals.logBridgeAllowed(event.toolCallId, event.toolName, event.args, autoAllow);
  }

  private onToolEnd(event: PiEventOf<"tool_execution_end">): void {
    this.approvals.dropChildrenOf(event.toolCallId);
    if (event.toolName === "web_search" && !event.isError) {
      for (const key of searchResultUrlKeys(event.result?.details)) this.seenUrls.add(key);
    }
    if (event.toolName === LIST_MCP_RESOURCES_TOOL && !event.isError) {
      for (const key of listedResourceKeys(event.result)) this.listedResources.add(key);
    }
    const input = this.readArgs.get(event.toolCallId);
    this.readArgs.delete(event.toolCallId);
    // A call the bridge should have sent to us ran without a gate: the bridge is gone (core.md §4.7). That includes
    // calls that ran and failed (Pi sets `durationMs` only for a tool that executed; a call the bridge blocked has
    // none) and tools missing from the hello's list. The host's own `autoAllow` decides, never the hello's (S7).
    const ran = !event.isError || event.durationMs !== undefined;
    if (!ran || !this.conn || this.approvals.wasGated(event.toolCallId)) return;
    const scope: ReadScope = {
      cwd: this.cwd,
      home: this.home,
      workspaceFolders: this.workspaceFolders(),
      realPath: realPathOf,
    };
    if (!requiresGate(event.toolName, this.permissiveAutoAllow, input, scope)) return;
    this.logger.error(`tool ${event.toolName} (${event.toolCallId}) ran without passing the approval bridge`);
    void this.kill("bridge-missing", `${event.toolName} ran without approval`);
  }

  // ---------------------------------------------------------------------------------------------
  // Reconciliation and context usage
  // ---------------------------------------------------------------------------------------------

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => this.logger.error("session update failed", error));
  }

  /** Lets tests wait for queued reconciliation. */
  settled(): Promise<void> {
    return this.chain;
  }

  private async reconcile(connection: PiConnection, refreshContext: boolean): Promise<void> {
    if (this.conn !== connection || !connection.alive) return;
    const since = this.transcript.lastEntryId;
    let result: { entries: SessionEntry[]; leafId: string | null };
    try {
      result = await connection.request("get_entries", since === undefined ? {} : { since });
    } catch (error) {
      if (this.conn !== connection) return;
      this.logger.warn("get_entries failed; reloading the transcript", error);
      await this.loadSession(connection, undefined);
      return;
    }
    if (this.conn !== connection) return;
    if (this.transcript.reconcile(result.entries, result.leafId) === "reload") {
      await this.loadSession(connection, undefined);
      return;
    }
    this.collectSeenUrls(result.entries);
    const session = this.store.current.session;
    if (session && session.leafId !== result.leafId) {
      this.store.apply([{ t: "set", key: "session", value: { ...session, leafId: result.leafId } }]);
    }
    if (refreshContext) {
      const stats = await this.optional(connection.request("get_session_stats", {}));
      if (stats && this.conn === connection) {
        const context = this.contextVM(stats.contextUsage, this.store.current.model);
        if (JSON.stringify(context) !== JSON.stringify(this.store.current.context) && context) {
          this.store.apply([{ t: "set", key: "context", value: context }]);
        }
        if (!session?.file && stats.sessionFile) {
          const now = this.store.current.session;
          if (now) this.store.apply([{ t: "set", key: "session", value: { ...now, file: stats.sessionFile } }]);
          this.sessionFile = stats.sessionFile;
        }
      }
    }
    this.updateTitle();
  }

  // ---------------------------------------------------------------------------------------------
  // Conversation
  // ---------------------------------------------------------------------------------------------

  /**
   * Sends a prompt. `text` is what the user typed; `outgoing` (from the tray) carries the expanded message and its
   * images, which is what Pi receives and what the user row shows as `sentText`.
   */
  async send(text: string, delivery: SendDelivery, outgoing?: OutgoingPrompt): Promise<IntentResult<"send">> {
    const verified = await this.verifiedConnection();
    if (!verified.ok) return verified;
    const connection = verified.connection;
    // Checkpoints may have been switched on or off since the last run (auto mode only).
    await this.configureBridge();
    const streaming = this.isStreaming();
    const behavior = streaming
      ? delivery === "auto"
        ? this.deps.getConfig().enterWhileStreaming
        : delivery
      : undefined;
    if (!streaming) {
      this.transcript.expectPrompt(text);
      this.promptPending = true;
      if (this.state === "idle") this.state = "running";
      this.run.begin("connecting");
    }
    const message = outgoing?.message ?? text;
    const images = outgoing && outgoing.images.length > 0 ? { images: outgoing.images } : {};
    if (outgoing) this.tray.expectRow(outgoing);
    // Pi's queue reports text only: the host keeps the images of a queued message (correctness review F10).
    if (behavior && outgoing) this.queue.hold(message, behavior, queuedImages(outgoing, this.bodies));
    try {
      const result = await connection.request(
        "prompt",
        behavior ? { message, ...images, streamingBehavior: behavior } : { message, ...images },
        { timeoutMs: PROMPT_TIMEOUT_MS },
      );
      if (behavior && result.disposition !== "queued") this.queue.release(message, behavior);
      if (result.disposition !== "started" && !streaming) this.promptDone();
      if (outgoing && result.disposition === "handled") this.tray.forgetRow(outgoing);
      return { ok: true, data: { disposition: result.disposition } };
    } catch (error) {
      if (behavior) this.queue.release(message, behavior);
      if (outgoing) this.tray.forgetRow(outgoing);
      if (!streaming) this.promptDone();
      return errorReply(error);
    }
  }

  /**
   * A ready connection whose `/pia` is our bridge (core.md §4.7). At most one restart per message: when the check
   * still fails after it, another extension has taken the name (Pi then renames both to `pia:1` / `pia:2`), which no
   * restart can fix (correctness review F5).
   */
  private async verifiedConnection(): Promise<{ ok: true; connection: PiConnection } | Failure> {
    for (let attempt = 0; ; attempt++) {
      const ready = await this.ready();
      if (!ready.ok) return { ok: false, error: ready.error };
      const check = await this.verifyBridge(ready.connection);
      if (check.ok) return { ok: true, connection: ready.connection };
      if (attempt > 0) return this.blockForBridge(check.others);
      // Never without our bridge: an incognito chat restarts too (it says that its conversation was lost).
      const restarted = await this.restartProcess();
      if (!restarted.ok) return { ok: false, error: restarted.error };
    }
  }

  /**
   * Stops Pi and shows the blocking `bridgeConflict` state. Without our `/pia` nothing may be sent: approvals would
   * not be asked, and an op would reach the model as an ordinary prompt.
   */
  private async blockForBridge(others: string[]): Promise<Failure> {
    this.setOnboarding({ kind: "bridgeConflict", others });
    const connection = this.conn;
    if (connection) {
      await connection.dispose().catch((error: unknown) => this.logger.warn("stopping Pi failed", error));
      this.onExit(connection, { code: 0, signal: null, expected: true, stderrTail: "" });
    }
    const by = others.length > 0 ? ` (also registered by ${others.join(", ")})` : "";
    return fail("notReady", `the approval bridge's /${BRIDGE_COMMAND} command is not available${by}`);
  }

  /** A user row just appeared: if it is a message sent with attachments, record the chips and the typed text. */
  private recordSentAttachments(): void {
    const rows = this.store.current.rows;
    let row: UserRowVM | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const candidate = rows[i];
      if (candidate?.kind === "user") {
        row = candidate;
        break;
      }
    }
    if (!row) return;
    const patch = this.tray.userRowPatch(row);
    if (patch) this.store.apply([{ t: "row.patch", id: row.id, patch }]);
  }

  /** A prompt that did not start a run (handled by an extension command, or rejected). */
  private promptDone(): void {
    this.transcript.expectPrompt(undefined);
    this.promptPending = false;
    this.stopBeforeRun = false;
    if (!this.agentActive && !this.compacting) {
      this.run.settle();
      if (this.state === "running") this.state = "idle";
    }
    this.flushConfigWhenIdle();
  }

  /**
   * core.md §4.7 mitigation 2: the bridge command must still be loaded from the path we passed. On failure, `others`
   * lists where other `/pia` commands come from (Pi renames clashing commands to `pia:1`, `pia:2`…).
   */
  private async verifyBridge(connection: PiConnection): Promise<{ ok: true } | { ok: false; others: string[] }> {
    let list: RpcSlashCommand[];
    try {
      list = (await connection.request("get_commands", {})).commands;
    } catch (error) {
      this.logger.warn("get_commands failed", error);
      return { ok: true };
    }
    const fresh = slashCommands(list, this.incognito);
    if (JSON.stringify(fresh) !== JSON.stringify(this.store.current.commands)) {
      this.store.apply([{ t: "set", key: "commands", value: fresh }]);
    }
    const bridgeCommand = list.find((command) => command.name === BRIDGE_COMMAND);
    const expected = this.deps.getExtensionPaths()[0];
    const actual = bridgeCommand?.sourceInfo?.path;
    if (bridgeCommand && (!expected || !actual || samePath(actual, expected))) return { ok: true };
    this.logger.error(`the approval bridge is not loaded (found ${actual ?? "nothing"}, expected ${expected ?? "?"})`);
    this.transcript.addNotice("bridgeMissing", undefined, "error");
    const others = new Set<string>();
    for (const command of list) {
      if (command.name !== BRIDGE_COMMAND && !command.name.startsWith(`${BRIDGE_COMMAND}:`)) continue;
      const source = command.sourceInfo?.path;
      if (source && expected && samePath(source, expected)) continue;
      others.add(source ?? `/${command.name}`);
    }
    return { ok: false, others: [...others] };
  }

  /** Stop: deny pending gates, cancel open dialogs, take the queue back, then abort (core.md §4.9). */
  async stop(): Promise<void> {
    const connection = this.conn;
    if (!connection || !(this.state === "idle" || this.state === "running")) return;
    if (this.promptPending && !this.agentActive) this.stopBeforeRun = true;
    this.bridge?.denyAllPending(noDecisionReason("cancelled"));
    this.approvals.clear();
    this.extui.cancelAll();
    if (!this.queue.isEmpty) {
      try {
        const taken = await takeQueue(connection, this.queue, (items) => this.transcript.noteDequeued(items));
        const messages = [...taken.steering, ...taken.followUp];
        const text = messages.map((message) => message.text).join("\n\n");
        if (text !== "") this.uiAction({ t: "setDraft", text });
        // Their images go back to the tray as chips (correctness review F10).
        for (const image of messages.flatMap((message) => message.images)) {
          const ref = this.bodies.image(image.data, image.mime, image.name);
          this.tray.add({
            kind: "image",
            mime: image.mime,
            data: image.data,
            ref,
            ...(image.name ? { name: image.name } : {}),
          });
        }
      } catch (error) {
        this.logger.warn("clear_queue failed", error);
      }
    }
    if (!this.isStreaming()) return;
    try {
      await connection.request("abort", {}, { timeoutMs: LONG_COMMAND_TIMEOUT_MS });
    } catch (error) {
      this.logger.warn("abort failed", error);
    }
  }

  async runUserBash(command: string, excludeFromContext: boolean): Promise<IntentResult<"bash">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    if (this.bashRowId !== undefined) return fail("busy", "a shell command is already running");
    const rowId = this.transcript.addUserBash(command, excludeFromContext);
    this.bashRowId = rowId;
    this.history.noteUserShell();
    try {
      const result = await ready.connection.request(
        "bash",
        { command, excludeFromContext },
        { timeoutMs: LONG_COMMAND_TIMEOUT_MS },
      );
      this.transcript.finishUserBash(rowId, result);
      return done();
    } catch (error) {
      this.transcript.finishUserBash(rowId, { error: error instanceof Error ? error.message : String(error) });
      return errorReply(error);
    } finally {
      if (this.bashRowId === rowId) this.bashRowId = undefined;
      const connection = this.conn;
      if (connection && !this.agentActive) this.enqueue(() => this.reconcile(connection, true));
      this.flushConfigWhenIdle();
    }
  }

  async compact(instructions: string | undefined): Promise<IntentResult<"compact">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    this.compactRequests += 1;
    try {
      const result = await ready.connection.request(
        "compact",
        instructions === undefined ? {} : { customInstructions: instructions },
        { timeoutMs: LONG_COMMAND_TIMEOUT_MS },
      );
      // The divider lands before the first kept message, often far above the bottom: without a word here a manual
      // compaction looks like nothing happened (live test, 2026-12-03). The toast offers to scroll to it.
      const params: Record<string, number> = {};
      if (typeof result?.tokensBefore === "number") params.before = result.tokensBefore;
      if (typeof result?.estimatedTokensAfter === "number") params.after = result.estimatedTokensAfter;
      this.uiAction({ t: "toast", toast: { level: "info", code: "compacted", params } });
      return done();
    } catch (error) {
      // Not a failure: Pi keeps the last `keepRecentTokens` (20k by default) as they are, so a short conversation
      // has nothing to summarize yet. Say so instead of "Something went wrong".
      if (error instanceof Error && NOTHING_TO_COMPACT.test(error.message)) {
        this.uiAction({ t: "toast", toast: { level: "info", code: "nothingToCompact" } });
        return done();
      }
      return errorReply(error);
    } finally {
      this.compactRequests -= 1;
      this.flushConfigWhenIdle();
    }
  }

  async setAutoCompact(enabled: boolean): Promise<IntentResult<"autoCompact.set">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    try {
      await ready.connection.request("set_auto_compaction", { enabled });
    } catch (error) {
      return errorReply(error);
    }
    this.autoCompact = enabled;
    const context = this.store.current.context;
    if (context) this.store.apply([{ t: "set", key: "context", value: { ...context, autoCompact: enabled } }]);
    return done();
  }

  // ---------------------------------------------------------------------------------------------
  // Mode, model, thinking, name
  // ---------------------------------------------------------------------------------------------

  async setMode(mode: PermissionMode): Promise<IntentResult<"mode.set">> {
    const snap = this.store.current;
    if (!snap.modes.includes(mode)) return fail("refused", `mode ${mode} is not available here`);
    if (snap.mode === mode) return done();
    const previous = snap.mode;
    this.store.apply([{ t: "set", key: "mode", value: mode }]);
    this.transcript.addNotice("modeChanged", { mode });
    this.history.onModeChanged(mode);
    this.approvals.reevaluate();
    if (this.connection()) {
      await this.configureBridge();
      if ((previous === "plan") !== (mode === "plan")) await this.planOp(mode === "plan");
    }
    return done();
  }

  /**
   * The folders the bridge may read in on its own. None while a deny rule could apply to a read tool: the bridge
   * does not know the rules, so every read must reach the host to be refused (security audit 2026-12-03, A-8).
   */
  private bridgeRoots(): string[] {
    const readDeny = this.approvals.rules().some((rule) => {
      if (rule.effect !== "deny") return false;
      const m = rule.match;
      if (m.kind === "tool") return READ_PATH_TOOLS.has(m.toolName);
      return m.kind === "path" && (m.tools ?? []).some((tool) => READ_PATH_TOOLS.has(tool));
    });
    return readDeny ? [] : this.workspaceFolders();
  }

  /** core.md §5.6: while checkpoints are on, edits round-trip through the gate even in auto mode. */
  private desiredAutoAllow(): BridgeAutoAllow {
    if (this.store.current.mode !== "auto") return "readOnly";
    // A local fetch must be able to ask: every call reaches the host while the setting says "ask" (audit C-3).
    if (this.deps.getConfig().webLocalFetch === "ask") return "readOnly";
    // Deny rules are enforced by the host, so while any exists every non-read call must reach the gate.
    if (this.approvals.rules().some((rule) => rule.effect === "deny")) return "readOnly";
    return this.deps.getConfig().checkpointsEnabled ? "nonWrites" : "all";
  }

  /**
   * core.md §5.6: keeps the bridge's local allow-list in line with the mode, and gives it the workspace folders:
   * reads outside them come to the host (S1).
   */
  private async configureBridge(): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) return;
    const desired = this.desiredAutoAllow();
    const roots = this.bridgeRoots();
    const rootsKey = JSON.stringify(roots);
    const inLine =
      desired === this.configuredAutoAllow &&
      (this.reportedAutoAllow === undefined || this.reportedAutoAllow === desired) &&
      rootsKey === this.configuredRoots &&
      (this.reportedRoots === undefined || this.reportedRoots === rootsKey);
    if (inLine) return;
    try {
      // Until the bridge confirms, either setting may apply.
      this.permissiveAutoAllow = maxAutoAllow(this.permissiveAutoAllow, desired);
      await bridge.configure({ autoAllow: desired, roots });
      if (this.bridge === bridge) {
        this.configuredAutoAllow = desired;
        this.configuredRoots = rootsKey;
        this.reportedAutoAllow = undefined;
        this.reportedRoots = undefined;
      }
    } catch (error) {
      this.logger.error("configuring the approval bridge failed", error);
    }
  }

  private async planOp(active: boolean): Promise<void> {
    try {
      await this.bridge?.op({ name: "plan", active });
    } catch (error) {
      this.logger.warn("plan mode change failed in the bridge", error);
    }
  }

  async setModel(provider: string, id: string): Promise<IntentResult<"model.set">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    const connection = ready.connection;
    try {
      const model = await connection.request("set_model", { provider, modelId: id });
      await this.adoptModel(connection, model);
      this.transcript.addNotice("modelChanged", { provider: model.provider, model: model.id });
      return done();
    } catch (error) {
      return errorReply(error);
    }
  }

  /** Shows the model Pi now uses, with the thinking level and levels it applies (and its context window). */
  private async adoptModel(connection: PiConnection, model: PiModel): Promise<void> {
    const [levels, state] = await Promise.all([
      this.optional(connection.request("get_available_thinking_levels", {})),
      this.optional(connection.request("get_state", {})),
    ]);
    this.currentModel = model;
    const thinking =
      state && isThinkingLevel(state.thinkingLevel)
        ? state.thinkingLevel
        : (this.store.current.model?.thinking ?? "off");
    const vm = toModelVM(model, thinking, levels?.levels ?? [thinking]);
    const deltas: UiDelta[] = [{ t: "set", key: "model", value: vm }];
    const context = this.store.current.context;
    if (context && vm.contextWindow && vm.contextWindow !== context.window) {
      const percent = context.tokens === null ? null : Math.round((context.tokens / vm.contextWindow) * 100);
      deltas.push({ t: "set", key: "context", value: { ...context, window: vm.contextWindow, percent } });
    }
    if (this.store.current.onboarding?.kind === "noModel") deltas.push({ t: "unset", key: "onboarding" });
    this.store.apply(deltas);
  }

  /**
   * After `refreshModels`, Pi's registry has the new definitions but the session keeps the model object it selected,
   * so a changed context window or input type would not apply. When the current model's definition changed, select
   * it again (the same provider and id) and read it back (correctness review F4).
   */
  private async refreshCurrentModel(): Promise<void> {
    const connection = this.connection();
    const current = this.currentModel;
    if (!connection || !current) return;
    const { models } = await connection.request("get_available_models", {});
    const fresh = models.find((model) => model.provider === current.provider && model.id === current.id);
    if (!fresh || stableJson(fresh) === stableJson(current)) return;
    const thinking = this.store.current.model?.thinking;
    const model = await connection.request("set_model", { provider: current.provider, modelId: current.id });
    // Selecting a model applies its default thinking level: keep the chat's level while the model offers it.
    if (thinking !== undefined) {
      const [state, levels] = await Promise.all([
        this.optional(connection.request("get_state", {})),
        this.optional(connection.request("get_available_thinking_levels", {})),
      ]);
      if (state && state.thinkingLevel !== thinking && levels?.levels.includes(thinking)) {
        await connection.request("set_thinking_level", { level: thinking });
      }
    }
    await this.adoptModel(connection, model);
  }

  /**
   * Pi clamps the level to what the model supports, and only a real change is persisted (a
   * `thinking_level_change` entry) and announced (`thinking_level_changed`, before the response). So the effective
   * level is read back, and the notice row is added only when it changed.
   */
  async setThinking(level: ThinkingLevel): Promise<IntentResult<"thinking.set">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    const before = this.store.current.model?.thinking;
    try {
      await ready.connection.request("set_thinking_level", { level });
    } catch (error) {
      return errorReply(error);
    }
    const state = await this.optional(ready.connection.request("get_state", {}));
    const effective = state && isThinkingLevel(state.thinkingLevel) ? state.thinkingLevel : level;
    const model = this.store.current.model;
    if (model && (model.thinking !== effective || !model.thinkingLevels.includes(effective))) {
      const thinkingLevels = model.thinkingLevels.includes(effective)
        ? model.thinkingLevels
        : sortLevels([...model.thinkingLevels, effective]);
      this.store.apply([{ t: "set", key: "model", value: { ...model, thinking: effective, thinkingLevels } }]);
    }
    if (before !== effective) this.transcript.addNotice("thinkingChanged", { level: effective });
    return done();
  }

  async setSessionName(name: string): Promise<IntentResult<"slash.run">> {
    const ready = await this.ready();
    if (!ready.ok) return { ok: false, error: ready.error };
    try {
      await ready.connection.request("set_session_name", { name });
    } catch (error) {
      return errorReply(error);
    }
    const session = this.store.current.session;
    if (session) this.store.apply([{ t: "set", key: "session", value: { ...session, name } }]);
    this.updateTitle();
    return done();
  }

  // ---------------------------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------------------------

  private setLink(link: LinkVM): void {
    const value: LinkVM = { ...link };
    if (this.piVersion && value.piVersion === undefined) value.piVersion = this.piVersion;
    if (JSON.stringify(value) === JSON.stringify(this.store.current.link)) return;
    this.store.apply([{ t: "set", key: "link", value }]);
  }

  private setOnboarding(onboarding: OnboardingVM): void {
    this.store.apply([{ t: "set", key: "onboarding", value: onboarding }]);
  }

  private clearOnboarding(kinds: OnboardingKind[]): void {
    const current = this.store.current.onboarding;
    if (current && kinds.includes(current.kind)) {
      this.store.apply([{ t: "unset", key: "onboarding" }]);
      if (!this.chatTrusted() && this.dismissed !== "untrusted") this.setOnboarding(this.untrustedOnboarding());
    }
  }

  /**
   * Whether this chat may use what a trusted workspace allows (Auto mode, rules, Pi's project trust): the window is
   * trusted and the chat works inside it. A session of another project, resumed here, was never trusted by anyone
   * (security audit B-9).
   */
  private chatTrusted(): boolean {
    return this.deps.isWorkspaceTrusted() && this.inWorkspace();
  }

  /** The chat's folder is one of the workspace folders or below one; in a window without folders, the home folder. */
  private inWorkspace(): boolean {
    const folders = this.workspaceFolders();
    const style = pathStyleOf(this.cwd);
    const cwd = normalizePath(this.cwd, style);
    if (folders.length === 0) return cwd === normalizePath(this.home, style);
    return folders.some((folder) => isPathInside(normalizePath(folder, style), cwd, style));
  }

  private untrustedOnboarding(): Extract<OnboardingVM, { kind: "untrusted" }> {
    return this.deps.isWorkspaceTrusted() ? { kind: "untrusted", outsideWorkspace: true } : { kind: "untrusted" };
  }

  /** Workspace folders for "inside the workspace"; failures count as none (edits then ask). */
  private workspaceFolders(): string[] {
    try {
      return this.deps.workspaceFolders();
    } catch (error) {
      this.logger.warn("reading the workspace folders failed", error);
      return [];
    }
  }

  /** Something waits for the user while the chat is not visible (`approval.notifyWhenHidden`). */
  private notifyIfHidden(notice: HostNotice): void {
    if (this.store.isVisible || !this.deps.getConfig().notifyWhenHidden) return;
    this.deps.actions.notifyNotice(notice, this.key);
  }

  private updateTitle(): void {
    const snap = this.store.current;
    let title = snap.session?.name;
    if (!title) {
      const first = snap.rows.find((row) => row.kind === "user");
      if (first?.kind === "user" && first.text.trim() !== "") {
        const flat = first.text.replace(/\s+/g, " ").trim();
        title = Array.from(flat).length > 48 ? `${Array.from(flat).slice(0, 47).join("")}…` : flat;
      }
    }
    title ??= PRODUCT_NAME;
    if (title === this.currentTitle) return;
    this.currentTitle = title;
    for (const listener of [...this.titleListeners]) {
      try {
        listener(title);
      } catch (error) {
        this.logger.error("title listener failed", error);
      }
    }
  }
}

/** Modes the user may pick: all of them in a trusted workspace, only `ask` and `plan` otherwise (core.md §10.4). */
function modesFor(trusted: boolean): PermissionMode[] {
  return trusted ? [...PERMISSION_MODES] : ["ask", "plan"];
}

function maxAutoAllow(a: BridgeAutoAllow, b: BridgeAutoAllow): BridgeAutoAllow {
  return AUTO_ALLOW_ORDER[a] >= AUTO_ALLOW_ORDER[b] ? a : b;
}

function mcpOf(tool: BridgeToolInfo | undefined): { server: string; tool: string } | undefined {
  if (!tool?.source?.startsWith("mcp:")) return undefined;
  const server = tool.source.slice(4);
  const prefix = `mcp__${server}__`;
  return { server, tool: tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name };
}

function locateOnboarding(failure: PiLocateFailure): OnboardingVM {
  switch (failure.reason) {
    case "notFound":
      return { kind: "piMissing", searched: failure.searched };
    case "tooOld":
      return { kind: "piTooOld", version: failure.found.version, minVersion: failure.minimum };
    case "notExecutable":
      return { kind: "piMissing", searched: [failure.path], configuredPath: failure.path };
  }
}

const UNREACHABLE =
  /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|socket hang up|connect(ion)? (refused|error|timed out)|network error/i;

/** Provider errors that mean the model endpoint did not answer at all. */
export function looksUnreachable(errorMessage: string): boolean {
  return UNREACHABLE.test(errorMessage);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p).replace(/\\/g, "/");
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/** JSON with object keys sorted, to compare two model definitions whatever order their keys come in. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}

/** The images of a message being queued, with the chips they came from (images and image chips share one order). */
function queuedImages(outgoing: OutgoingPrompt, bodies: BodyStore): QueuedImage[] {
  const chips = outgoing.attachments.filter((chip) => chip.kind === "image");
  return outgoing.images.map((image, index) => {
    const chip = chips[index];
    const queued: QueuedImage = {
      mime: image.mimeType,
      data: image.data,
      ref: chip?.image ?? bodies.image(image.data, image.mimeType),
    };
    if (chip) queued.name = chip.label;
    return queued;
  });
}

/** Reads a file for a provisional preview: text, `null` when missing, `undefined` when not previewable. */
async function readPreviewFile(abs: string): Promise<string | null | undefined> {
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile() || stat.size > PREVIEW_FILE_MAX_BYTES) return undefined;
    const data = await fs.readFile(abs);
    if (data.subarray(0, 8192).includes(0)) return undefined;
    return data.toString("utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}
