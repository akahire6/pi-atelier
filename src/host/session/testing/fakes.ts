// In-memory fakes of the ports a chat session depends on, for unit tests. Not used by production code.
//
//   FakeConnection  scripted command answers, synchronous event / UI delivery, a session-entry store
//   FakeBridge      hello on demand, gates as FakeGate objects, records configure / op / denyAllPending
//   FakeLauncher    locate result and launch outcome per call
//
// Every interaction is appended to a shared `log` so tests can assert ordering (for example stop: deny gates
// → cancel dialogs → clear_queue → abort).

import {
  type Body,
  type BridgeConfig,
  type BridgeEventBody,
  type BridgeHello,
  type BridgeOp,
  type BridgeOpName,
  type BridgeOpResultMap,
  DEFAULT_BRIDGE_CONFIG,
  type GateReply,
  type GateRequest,
} from "@shared/protocol/bridge";
import type {
  PiEvent,
  PiModel,
  RpcCommandParams,
  RpcCommandType,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResult,
  SessionEntry,
} from "@shared/protocol/pi-rpc";
import {
  type CreateHostBridge,
  type HostActions,
  type HostBridge,
  type HostNotice,
  type KeyValueStore,
  type Logger,
  type PendingGate,
  PiCommandError,
  type PiConnection,
  PiConnectionClosedError,
  type PiExitInfo,
  type PiLauncher,
  type PiLaunchOptions,
  type PiLocateFailure,
  type SessionConfig,
  type SessionDeps,
  type Unsubscribe,
} from "../../ports";

export const BRIDGE_PATH = "/ext/pi-ext/abc123/bridge.mjs";
export const TOKEN_HEX = "a".repeat(48);

export const LOCAL_PI_MODEL: PiModel = {
  id: "qwen3-coder-30b",
  name: "Qwen3 Coder 30B",
  api: "openai-completions",
  provider: "local",
  baseUrl: "http://127.0.0.1:8080/v1",
  reasoning: true,
  input: ["text"],
  contextWindow: 32_768,
  maxTokens: 8_192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

type Listener<T> = (value: T) => void;

class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();
  on(listener: Listener<T>): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }
  get size(): number {
    return this.listeners.size;
  }
}

type CommandHandler = (params: Record<string, unknown>) => unknown;

export class FakeConnection implements PiConnection {
  alive = true;
  readonly pid = 4242;
  readonly requests: { type: RpcCommandType; params: Record<string, unknown> }[] = [];
  readonly uiResponses: RpcExtensionUIResponse[] = [];
  /** The session file as Pi would return it from `get_entries`. Tests append to it as Pi persists. */
  readonly entries: SessionEntry[] = [];
  leafId: string | null = null;
  disposed = false;
  private readonly handlers = new Map<string, CommandHandler>();
  private readonly events = new Emitter<PiEvent>();
  private readonly uiRequests = new Emitter<RpcExtensionUIRequest>();
  private readonly exits = new Emitter<PiExitInfo>();
  private readonly stderr = new Emitter<string>();

  constructor(
    readonly log: string[],
    readonly state: { model?: PiModel; sessionId: string; sessionFile?: string; thinkingLevel?: string } = {
      model: LOCAL_PI_MODEL,
      sessionId: "s1",
    },
  ) {}

  /** Scripts the answer to a command. Throwing makes the command fail. */
  on<T extends RpcCommandType>(
    type: T,
    handler: (params: RpcCommandParams<T>) => RpcResult<T> | Promise<RpcResult<T>>,
  ): void {
    this.handlers.set(type, handler as CommandHandler);
  }

  request<T extends RpcCommandType>(type: T, params: RpcCommandParams<T>): Promise<RpcResult<T>> {
    const record = params as unknown as Record<string, unknown>;
    this.requests.push({ type, params: record });
    this.log.push(`rpc:${type}`);
    if (!this.alive) return Promise.reject(new PiConnectionClosedError());
    const handler = this.handlers.get(type) ?? ((p: Record<string, unknown>) => this.defaultAnswer(type, p));
    return (async () => {
      try {
        return (await handler(record)) as RpcResult<T>;
      } catch (error) {
        if (error instanceof PiCommandError || error instanceof PiConnectionClosedError) throw error;
        throw new PiCommandError(type, error instanceof Error ? error.message : String(error));
      }
    })();
  }

  private defaultAnswer(type: RpcCommandType, params: Record<string, unknown>): unknown {
    switch (type) {
      case "get_state":
        return {
          ...(this.state.model ? { model: this.state.model } : {}),
          thinkingLevel: this.state.thinkingLevel ?? "medium",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          sessionId: this.state.sessionId,
          ...(this.state.sessionFile ? { sessionFile: this.state.sessionFile } : {}),
          autoCompactionEnabled: true,
          messageCount: 0,
          pendingMessageCount: 0,
        };
      case "get_available_thinking_levels":
        return { levels: ["off", "low", "medium", "high"] };
      case "set_thinking_level": {
        // Like Pi: clamp to the available levels (here: anything above high becomes high).
        const level = String(params.level);
        this.state.thinkingLevel = ["off", "low", "medium", "high"].includes(level) ? level : "high";
        return undefined;
      }
      case "get_entries": {
        const since = params.since;
        if (typeof since === "string") {
          const at = this.entries.findIndex((e) => e.id === since);
          if (at === -1) throw new PiCommandError("get_entries", `Entry ${since} not found`);
          return { entries: this.entries.slice(at + 1), leafId: this.leafId };
        }
        return { entries: [...this.entries], leafId: this.leafId };
      }
      case "get_commands":
        return {
          commands: [
            {
              name: "pia",
              source: "extension",
              sourceInfo: { path: BRIDGE_PATH, source: "cli", scope: "temporary", origin: "top-level" },
            },
            {
              name: "review",
              description: "Review the working tree",
              source: "prompt",
              sourceInfo: {
                path: "/home/dev/.pi/agent/prompts/review.md",
                source: "local",
                scope: "user",
                origin: "top-level",
              },
            },
          ],
        };
      case "get_session_stats":
        return {
          sessionId: this.state.sessionId,
          userMessages: 0,
          assistantMessages: 0,
          toolCalls: 0,
          toolResults: 0,
          totalMessages: 0,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: 0,
          contextUsage: { tokens: 1_250, contextWindow: 32_768, percent: 3.8 },
        };
      case "prompt":
        return { disposition: "started" };
      case "steer":
      case "follow_up":
        return { disposition: "queued" };
      case "clear_queue":
        return { steering: [], followUp: [] };
      case "get_available_models":
        return { models: this.state.model ? [this.state.model] : [] };
      case "set_model":
        return this.state.model;
      case "compact":
        return { summary: "", firstKeptEntryId: "", tokensBefore: 0 };
      case "bash":
        return { output: "", exitCode: 0, cancelled: false, truncated: false };
      case "get_last_assistant_text":
        return { text: null };
      case "export_html":
        return { path: "pi-session-abc.html" };
      default:
        return undefined;
    }
  }

  onEvent(listener: (event: PiEvent) => void): Unsubscribe {
    return this.events.on(listener);
  }
  onUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe {
    return this.uiRequests.on(listener);
  }
  respondUi(response: RpcExtensionUIResponse): void {
    this.uiResponses.push(response);
    this.log.push(
      `respondUi:${"cancelled" in response ? "cancelled" : "value" in response ? "value" : "confirmed"}:${response.id}`,
    );
  }
  onExit(listener: (info: PiExitInfo) => void): Unsubscribe {
    return this.exits.on(listener);
  }
  onStderr(listener: (line: string) => void): Unsubscribe {
    return this.stderr.on(listener);
  }

  /** Delivers session events, synchronously and in order, like the real connection. */
  emit(...events: PiEvent[]): void {
    for (const event of events) this.events.emit(event);
  }

  ui(request: RpcExtensionUIRequest): void {
    this.uiRequests.emit(request);
  }

  /** The process dies on its own. */
  crash(info: Partial<PiExitInfo> = {}): void {
    if (!this.alive) return;
    this.alive = false;
    this.exits.emit({ code: 1, signal: null, expected: false, stderrTail: "boom", ...info });
  }

  async dispose(): Promise<void> {
    this.log.push("connection.dispose");
    this.disposed = true;
    if (!this.alive) return;
    this.alive = false;
    this.exits.emit({ code: 0, signal: null, expected: true, stderrTail: "" });
  }

  get listenerCount(): number {
    return this.events.size;
  }
}

export class FakeGate implements PendingGate {
  pending = true;
  readonly replies: Body<GateReply>[] = [];
  private readonly gone = new Emitter<void>();

  constructor(
    readonly request: GateRequest,
    private readonly log: string[],
  ) {}

  reply(reply: Body<GateReply>): void {
    if (!this.pending) return;
    this.pending = false;
    this.replies.push(reply);
    this.log.push(`gate.reply:${this.request.toolCallId}:${reply.d}`);
  }

  onGone(listener: () => void): Unsubscribe {
    return this.gone.on(listener);
  }

  /** The gate ended without our answer (abort, process exit). */
  goAway(): void {
    if (!this.pending) return;
    this.pending = false;
    this.gone.emit();
  }

  get reply0(): Body<GateReply> | undefined {
    return this.replies[0];
  }
}

export function makeHello(overrides: Partial<BridgeHello> = {}): BridgeHello {
  return {
    v: 1,
    k: "token",
    t: "hello",
    bridgeVersion: "0.1.0",
    piVersion: "1.0.2",
    reason: "startup",
    sessionId: "s1",
    cwd: "/work/app",
    trusted: false,
    caps: ["dryRunEdit"],
    tools: [
      { name: "read", active: true, source: "builtin" },
      { name: "bash", active: true, source: "builtin" },
      { name: "edit", active: true, source: "builtin" },
      { name: "write", active: true, source: "builtin" },
      { name: "grep", active: true, source: "builtin" },
      { name: "codemode", active: true, source: "builtin" },
      { name: "mcp__github__create_issue", active: true, source: "mcp:github", hints: { destructive: true } },
    ],
    config: { ...DEFAULT_BRIDGE_CONFIG },
    ...overrides,
  };
}

export class FakeBridge implements HostBridge {
  readonly ready: Promise<BridgeHello>;
  hello: BridgeHello | undefined;
  readonly gates: FakeGate[] = [];
  readonly configured: Partial<BridgeConfig>[] = [];
  readonly ops: BridgeOp[] = [];
  disposed = false;
  private resolveReady!: (hello: BridgeHello) => void;
  private rejectReady!: (error: Error) => void;
  private readonly hellos = new Emitter<BridgeHello>();
  private readonly gateEvents = new Emitter<PendingGate>();
  private readonly bridgeEvents = new Emitter<BridgeEventBody>();
  private readonly foreign = new Emitter<RpcExtensionUIRequest>();

  constructor(
    readonly connection: FakeConnection,
    readonly log: string[],
  ) {
    this.ready = new Promise<BridgeHello>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Foreign UI requests pass straight through, as in the real bridge.
    connection.onUiRequest((request) => this.foreign.emit(request));
  }

  sayHello(hello: BridgeHello = makeHello()): void {
    this.hello = hello;
    this.resolveReady(hello);
    this.hellos.emit(hello);
  }

  failHello(message = "no hello"): void {
    this.rejectReady(new Error(message));
  }

  onHello(listener: (hello: BridgeHello) => void): Unsubscribe {
    return this.hellos.on(listener);
  }
  onGate(listener: (gate: PendingGate) => void): Unsubscribe {
    return this.gateEvents.on(listener);
  }
  onEvent(listener: (event: BridgeEventBody) => void): Unsubscribe {
    return this.bridgeEvents.on(listener);
  }
  onForeignUiRequest(listener: (request: RpcExtensionUIRequest) => void): Unsubscribe {
    return this.foreign.on(listener);
  }

  /** A gate dialog arrives for a tool call. */
  gate(request: Omit<GateRequest, "v" | "k" | "t" | "rev"> & { rev?: number }): FakeGate {
    const gate = new FakeGate({ v: 1, k: "token", t: "gate", rev: 0, ...request }, this.log);
    this.gates.push(gate);
    this.gateEvents.emit(gate);
    return gate;
  }

  event(event: BridgeEventBody): void {
    this.bridgeEvents.emit(event);
  }

  async op<N extends BridgeOpName>(op: Extract<BridgeOp, { name: N }>): Promise<BridgeOpResultMap[N]> {
    this.ops.push(op);
    this.log.push(`bridge.op:${op.name}`);
    if (op.name === "plan") return { active: (op as { active: boolean }).active } as BridgeOpResultMap[N];
    return {} as BridgeOpResultMap[N];
  }

  async configure(patch: Partial<BridgeConfig>): Promise<void> {
    this.configured.push(patch);
    this.log.push(`bridge.configure:${patch.autoAllow ?? ""}`);
  }

  denyAllPending(reason: string): void {
    this.log.push("bridge.denyAllPending");
    for (const gate of this.gates) if (gate.pending) gate.reply({ t: "gateReply", d: "deny", reason });
  }

  get hasPendingGates(): boolean {
    return this.gates.some((g) => g.pending);
  }

  dispose(): void {
    this.disposed = true;
  }
}

export interface FakeLauncherOptions {
  locate?: { ok: true; version?: string } | { ok: false; failure: PiLocateFailure };
  /** Thrown by `launch` instead of starting. */
  launchError?: Error;
  /** Say hello as soon as the bridge exists (default true). */
  autoHello?: boolean | (() => BridgeHello);
  /** Prepares each new connection (scripting, entries) before it is returned. */
  setup?: (connection: FakeConnection, index: number) => void;
}

export class FakeLauncher implements PiLauncher {
  readonly launches: PiLaunchOptions[] = [];
  readonly connections: FakeConnection[] = [];
  readonly bridges: FakeBridge[] = [];
  invalidated = 0;

  constructor(
    readonly log: string[],
    public options: FakeLauncherOptions = {},
  ) {}

  async locate() {
    const locate = this.options.locate ?? { ok: true };
    if (!locate.ok) return { ok: false as const, failure: locate.failure };
    return {
      ok: true as const,
      binary: { path: "/usr/local/bin/pi", version: locate.version ?? "1.0.2", source: "path" as const },
    };
  }

  invalidate(): void {
    this.invalidated += 1;
  }

  async cliEnvironment(): ReturnType<PiLauncher["cliEnvironment"]> {
    return { command: "pi", prefixArgs: [], env: {} };
  }

  async launch(options: PiLaunchOptions): Promise<PiConnection> {
    this.launches.push(options);
    this.log.push("launcher.launch");
    if (this.options.launchError) throw this.options.launchError;
    const connection = new FakeConnection(this.log);
    this.options.setup?.(connection, this.connections.length);
    this.connections.push(connection);
    return connection;
  }

  /** The HostBridge factory to pass in SessionDeps. */
  readonly createBridge: CreateHostBridge = (connection) => {
    const bridge = new FakeBridge(connection as FakeConnection, this.log);
    this.bridges.push(bridge);
    const auto = this.options.autoHello ?? true;
    if (auto) {
      // Like the real connection: early records arrive on the macrotask after subscription.
      setTimeout(() => bridge.sayHello(typeof auto === "function" ? auto() : makeHello()), 0);
    }
    return bridge;
  };

  get connection(): FakeConnection {
    const last = this.connections[this.connections.length - 1];
    if (!last) throw new Error("no connection yet");
    return last;
  }

  get bridge(): FakeBridge {
    const last = this.bridges[this.bridges.length - 1];
    if (!last) throw new Error("no bridge yet");
    return last;
  }
}

export class RecordingActions implements HostActions {
  readonly calls: { name: string; args: unknown[] }[] = [];
  linkAllowed = true;
  /** What `pickPiPath` resolves with (the user picked and saved a file). */
  pickResult = false;
  private record(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }
  async openFile(path: string, range?: { line?: number; endLine?: number }) {
    this.record("openFile", path, range);
  }
  async openLink(url: string) {
    this.record("openLink", url);
    return this.linkAllowed;
  }
  async copyToClipboard(text: string) {
    this.record("copyToClipboard", text);
  }
  async openDiff(request: unknown) {
    this.record("openDiff", request);
  }
  async openSettings(tab?: string) {
    this.record("openSettings", tab);
  }
  showLogs() {
    this.record("showLogs");
  }
  async openInTerminal(cwd: string, sessionFile: string | undefined) {
    this.record("openInTerminal", cwd, sessionFile);
  }
  notifyNotice(notice: HostNotice, chatKey: string) {
    this.record("notifyNotice", notice, chatKey);
  }
  async pickPiPath() {
    this.record("pickPiPath");
    return this.pickResult;
  }
  async openInstallGuide() {
    this.record("openInstallGuide");
  }
  async manageTrust() {
    this.record("manageTrust");
  }
  async focusSessionTree() {
    this.record("focusSessionTree");
  }
  /** What `detectModelServers` resolves with (servers found). */
  detectedServers = 0;
  async detectModelServers() {
    this.record("detectModelServers");
    return this.detectedServers;
  }
  /** What `confirmIncognitoRestart` resolves with (the user agreed to lose the conversation). */
  incognitoRestartAnswer = true;
  async confirmIncognitoRestart() {
    this.record("confirmIncognitoRestart");
    return this.incognitoRestartAnswer;
  }
  notices(): HostNotice[] {
    return this.calls.filter((c) => c.name === "notifyNotice").map((c) => c.args[0] as HostNotice);
  }
}

export class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

export const quietLogger: Logger & { errors: unknown[][] } = Object.assign(
  {
    debug() {},
    info() {},
    warn() {},
    error(...args: unknown[]) {
      quietLogger.errors.push(args);
    },
  },
  { errors: [] as unknown[][] },
);

export interface DepsOptions {
  /** Workspace Trust; a function lets a test change it later. */
  trusted?: boolean | (() => boolean);
  config?: Partial<SessionConfig>;
  launcher?: FakeLauncherOptions;
  workspaceFolders?: string[];
}

export function fakeDeps(options: DepsOptions = {}) {
  const log: string[] = [];
  const launcher = new FakeLauncher(log, options.launcher);
  const actions = new RecordingActions();
  const workspaceStorage = new MemoryStore();
  const userStorage = new MemoryStore();
  const config: SessionConfig = {
    defaultMode: "ask",
    notifyWhenHidden: true,
    enterWhileStreaming: "steer",
    checkpointsEnabled: true,
    autoAllowReadOnlyShell: true,
    autoApproveWebSearch: false,
    webLocalFetch: "never",
    webAllowedDomains: [],
    ...options.config,
  };
  const trusted = options.trusted;
  let counter = 0;
  const errors: unknown[][] = [];
  /** Every `info` line, as text. */
  const infos: string[] = [];
  /** Every call at every level (an incognito chat must make none). */
  const logged: { level: keyof Logger; args: unknown[] }[] = [];
  const logger: Logger = {
    debug(...args: unknown[]) {
      logged.push({ level: "debug", args });
    },
    info(message: string, ...rest: unknown[]) {
      infos.push(message);
      logged.push({ level: "info", args: [message, ...rest] });
    },
    warn(...args: unknown[]) {
      logged.push({ level: "warn", args });
    },
    error(...args: unknown[]) {
      errors.push(args);
      logged.push({ level: "error", args });
    },
  };
  const deps: SessionDeps = {
    launcher,
    createBridge: launcher.createBridge,
    actions,
    logger,
    getExtensionPaths: () => [BRIDGE_PATH, "/ext/pi-ext/abc123/web.mjs", "/ext/pi-ext/abc123/guard.mjs"],
    getConfig: () => ({ ...config }),
    isWorkspaceTrusted: () => (typeof trusted === "function" ? trusted() : (trusted ?? true)),
    workspaceFolders: () => options.workspaceFolders ?? ["/work/app"],
    homeDir: "/home/dev",
    workspaceStorage,
    userStorage,
    randomHex: (bytes) => {
      counter += 1;
      return counter.toString(16).padStart(bytes * 2, "0");
    },
  };
  return { deps, log, launcher, actions, workspaceStorage, userStorage, config, errors, infos, logged };
}
