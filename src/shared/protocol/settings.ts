// Contract between the settings webview (models / MCP / web search / permissions / advanced) and
// the extension host. The host owns all state and all I/O; the webview renders a snapshot and
// sends intents. Secrets never travel host → webview: the webview only learns whether a key is set.
// See docs/design/services.md and docs/design/webview.md.

import type {
  ImportedMcpServer,
  McpConnectionState,
  McpExposure,
  McpImportSource,
  McpScope,
  McpServerCommon,
  McpValidationError,
  McpValueInfo,
} from "../mcp";
import type {
  CompactionTuning,
  ConfiguredModel,
  DetectedModel,
  ModelDeepCheck,
  ModelHealth,
  ModelKey,
  ModelWarning,
  ServerKind,
  TuningScope,
} from "../models";
import type { ApplyResult, ConfigFileKind, ConfigProposal } from "../proposals";
import type { BraveMode, LocalFetchPolicy, WebProviderId } from "../web";
import type { PermissionMode } from "./common";

export const SETTINGS_SCHEMA = 1;

export type SettingsTab = "models" | "mcp" | "web" | "permissions" | "advanced";

// ---------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------

/** State of one configuration file on disk. */
export interface ConfigFileInfo {
  kind: ConfigFileKind;
  path: string;
  exists: boolean;
  /** Set when the file does not parse. Editing is disabled until the user fixes it. */
  parseError?: string;
  /** The file changed on disk since the snapshot's proposals were computed. */
  changedOnDisk?: boolean;
}

export interface PiInfo {
  found: boolean;
  path?: string;
  version?: string;
  /** False when the installed Pi is older than the minimum supported version. */
  supported: boolean;
  /** Pi's agent directory (`~/.pi/agent` unless overridden). */
  agentDir: string;
}

export interface WorkspaceInfo {
  folder?: string;
  /** VS Code Workspace Trust. Untrusted workspaces cannot edit project files or use auto-approval. */
  trusted: boolean;
  /** Pi's own project trust decision from `trust.json`; null when undecided. */
  projectTrusted: boolean | null;
}

// ---------------------------------------------------------------------------------------------
// Models tab
// ---------------------------------------------------------------------------------------------

export type EndpointStatus = "probing" | "absent" | "needs-key" | "not-model-server" | "ok";

/** One server endpoint that was probed (automatically on loopback, or added by the user). */
export interface EndpointVM {
  /** `http://host:port` */
  origin: string;
  /** Where the endpoint came from. */
  source: "default-port" | "models-json" | "environment" | "user";
  status: EndpointStatus;
  kind?: ServerKind;
  /** llama.cpp router mode. */
  router?: boolean;
  models: DetectedModel[];
  warnings: ModelWarning[];
  /** A key for this endpoint is stored in SecretStorage. */
  hasKey: boolean;
  /** Ids of models.json providers that already point at this server. */
  existingProviderIds: string[];
  probedAt?: number;
}

export interface ModelsTab {
  file: ConfigFileInfo;
  detecting: boolean;
  endpoints: EndpointVM[];
  /** Models from models.json, flattened. */
  configured: ConfiguredModel[];
  /** `defaultProvider` / `defaultModel` from Pi's settings.json. */
  defaultModel?: { providerId: string; modelId: string };
  health: Record<ModelKey, ModelHealth>;
  deepChecks: Record<ModelKey, ModelDeepCheck>;
  /** Models for which a small-context compaction tuning is worth offering. */
  tuning: CompactionTuning[];
  /** Model keys with a deep check in progress. */
  checking: ModelKey[];
}

// ---------------------------------------------------------------------------------------------
// MCP tab
// ---------------------------------------------------------------------------------------------

export interface McpToolVM {
  name: string;
  /** Effective exposure of the tool. */
  exposure: McpExposure;
  /** True when a `toolExposure` entry overrides the server's exposure. */
  overridden: boolean;
}

/** A server as shown in the UI. Literal `env` / header values are never included. */
export interface McpServerVM extends McpServerCommon {
  name: string;
  scope: McpScope;
  /** File that defines the server. */
  source: string;
  /** Project file that overrides it, if any. */
  overriddenBy?: string;
  transport: "stdio" | "http";
  /** stdio: executable and arguments. */
  command?: string;
  args?: string[];
  cwd?: string;
  /** http: the URL. */
  url?: string;
  /** What each `env` / header value is (reference, command or redacted literal). */
  env?: Record<string, McpValueInfo>;
  headers?: Record<string, McpValueInfo>;
  usesOAuth?: boolean;
  /** Environment variables the entry refers to that are not set for Pi sessions. */
  missingEnv: string[];
  /** From the last `pi mcp list --json`; absent before the first status check. */
  state?: McpConnectionState;
  tools?: McpToolVM[];
  resources?: number | boolean;
  error?: string;
  /** Estimated tokens added to every request by directly declared tools. */
  directToolTokens?: number;
  /**
   * A user-level server that a package runner (npx, uvx, …) starts in each session's folder, where a project's own
   * packages or registry settings decide what runs. `fixable`: `mcp.proposeHomeCwd` runs it from the home folder.
   * `relative-paths`: its folder or arguments refer to the project's folder, so the user has to decide.
   */
  packageRunner?: "fixable" | "relative-paths";
}

export interface McpImportCandidate {
  id: string;
  source: McpImportSource;
  /** File the servers were found in. */
  path: string;
  servers: ImportedMcpServer[];
}

export interface McpPresetVM {
  id: string;
  name: string;
  installed: boolean;
  /** Required environment variables that are missing. */
  missingEnv: string[];
}

export interface McpTab {
  userFile: ConfigFileInfo;
  projectFile: ConfigFileInfo;
  servers: McpServerVM[];
  /** Problems found by our own validation of the files. */
  validationErrors: McpValidationError[];
  status: {
    state: "never" | "refreshing" | "done" | "failed";
    checkedAt?: number;
    /** `errors` from `pi mcp list --json`. */
    errors: string[];
    /** `note` from `pi mcp list --json` (for example: project configuration ignored, not trusted). */
    note?: string;
  };
  importCandidates: McpImportCandidate[];
  presets: McpPresetVM[];
  /** Another extension (such as pi-mcp-adapter) replaced Pi's built-in MCP: the tab is read-only. */
  replacedBy?: string;
  /** Context window of the active model, used for exposure recommendations. */
  contextWindow?: number;
}

// ---------------------------------------------------------------------------------------------
// Web tab
// ---------------------------------------------------------------------------------------------

export interface WebKeyStatus {
  /** A key is available. The value itself is never sent to the webview. */
  set: boolean;
  source: "secret-storage" | "environment" | null;
}

export interface WebTestResult {
  provider: WebProviderId;
  state: "running" | "ok" | "failed";
  at: number;
  latencyMs?: number;
  resultCount?: number;
  /** Error code or short provider message. Never contains the key. */
  message?: string;
}

export interface WebTab {
  enabled: boolean;
  provider: WebProviderId;
  braveMode: BraveMode;
  searxngUrl?: string;
  allowLocalFetch: LocalFetchPolicy;
  allowedDomains: string[];
  keys: Record<WebProviderId, WebKeyStatus>;
  test?: WebTestResult;
  /** The Brave MCP preset is also installed: two search tools would be declared. */
  duplicateOfMcpPreset: boolean;
  /** Another Pi extension already registers `web_search` / `web_fetch`: ours stays unregistered. */
  shadowedBy?: string;
}

// ---------------------------------------------------------------------------------------------
// Permissions tab
// ---------------------------------------------------------------------------------------------

export type PermissionRuleScope = "session" | "workspace" | "user";

/** Display form of an approval rule. The rule model itself lives in the approval contract. */
export interface PermissionRuleVM {
  id: string;
  scope: PermissionRuleScope;
  effect: "allow" | "deny";
  /** Tool name, e.g. `bash`, `edit`, `mcp__github__create_issue`. */
  tool: string;
  /** Command prefix, path glob or domain the rule is limited to. */
  pattern?: string;
}

export interface PermissionsTab {
  defaultMode: PermissionMode;
  /** Modes that may be selected. Untrusted workspaces are limited to `ask` and `plan`. */
  availableModes: PermissionMode[];
  rules: PermissionRuleVM[];
  /** Path globs that always ask, whatever the mode. */
  protectedPaths: string[];
  openDiffInEditor: "never" | "onRequest" | "always";
  notifyWhenHidden: boolean;
}

// ---------------------------------------------------------------------------------------------
// Advanced tab
// ---------------------------------------------------------------------------------------------

export interface AdvancedTab {
  /** `piAtelier.pi.path`; empty means auto-detect. */
  piPath: string;
  extraArgs: string[];
  checkpoints: { enabled: boolean; bytesUsed: number; limitBytes: number; retentionDays: number };
  /** Guard extension: cap tool results by context window. */
  guard: { enabled: boolean; capTokens?: number };
  /** Endpoints probed in addition to the default loopback ports. */
  extraEndpoints: string[];
  /** Names of the variables set in `piAtelier.pi.env`. The values are never sent (they may be secrets). */
  envNames?: string[];
}

// ---------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------

export interface SettingsSnapshot {
  schema: typeof SETTINGS_SCHEMA;
  /** Increases with every change. */
  rev: number;
  /** VS Code display language, e.g. `ja`. */
  locale: string;
  pi: PiInfo;
  workspace: WorkspaceInfo;
  models: ModelsTab;
  mcp: McpTab;
  web: WebTab;
  permissions: PermissionsTab;
  advanced: AdvancedTab;
  /** Changes computed but not yet applied. Each needs explicit consent before anything is written. */
  proposals: ConfigProposal[];
}

// ---------------------------------------------------------------------------------------------
// Intents (webview → host) with typed replies
// ---------------------------------------------------------------------------------------------

export interface McpServerDraft {
  name: string;
  scope: McpScope;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  /** New or changed values. A value is a reference (`${NAME}`), a `!command`, or a literal typed by the user. */
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Keys to keep exactly as they are in the file (their literals were never sent to the webview). */
  keepEnv?: string[];
  keepHeaders?: string[];
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  enabled?: boolean;
  timeout?: number;
  description?: string;
}

/** Every intent: its payload and the data returned on success. */
export interface SettingsIntentMap {
  // Models
  "models.detect": { req: Record<string, never>; res: { endpoints: EndpointVM[] } };
  "models.addEndpoint": { req: { url: string }; res: { endpoint: EndpointVM } };
  "models.removeEndpoint": { req: { origin: string }; res: Record<string, never> };
  /** Store a key for an endpoint in SecretStorage and probe again. */
  "models.setEndpointKey": { req: { origin: string; key: string }; res: { endpoint: EndpointVM } };
  "models.clearEndpointKey": { req: { origin: string }; res: { endpoint: EndpointVM } };
  "models.proposeAdd": {
    req: {
      origin: string;
      modelIds: string[];
      contextWindows?: Record<string, number>;
      providerId?: string;
      /**
       * How Pi gets the key of a key-protected endpoint: `$NAME` (environment variable) or `!command`. Without it
       * the entry gets the keyless placeholder.
       */
      apiKeyRef?: string;
    };
    res: { proposal?: ConfigProposal; missingContextWindow: string[] };
  };
  "models.proposeEdit": {
    req: {
      modelKey: ModelKey;
      contextWindow?: number;
      maxTokens?: number;
      name?: string;
      reasoning?: boolean;
      vision?: boolean;
    };
    res: { proposal: ConfigProposal };
  };
  "models.proposeRemove": { req: { modelKey: ModelKey }; res: { proposal: ConfigProposal } };
  "models.proposeDefault": { req: { modelKey: ModelKey }; res: { proposal: ConfigProposal } };
  "models.checkHealth": { req: { modelKey: ModelKey }; res: { health: ModelHealth } };
  /** Sends two tiny requests to the model (uses the GPU). Only on an explicit click. */
  "models.deepCheck": { req: { modelKey: ModelKey }; res: { result: ModelDeepCheck } };
  "models.proposeCompat": { req: { modelKey: ModelKey; fields: string[] }; res: { proposal: ConfigProposal } };
  /** `pi-settings` produces a proposal; `session-only` changes nothing on disk. */
  "models.proposeTuning": { req: { modelKey: ModelKey; scope: TuningScope }; res: { proposal?: ConfigProposal } };

  // MCP
  /** Runs `pi mcp list --json`, which connects to every enabled server. */
  "mcp.refresh": { req: Record<string, never>; res: Record<string, never> };
  "mcp.proposeAdd": { req: { draft: McpServerDraft }; res: { proposal?: ConfigProposal; error?: McpValidationError } };
  "mcp.proposeUpdate": {
    req: { name: string; scope: McpScope; draft: McpServerDraft };
    res: { proposal?: ConfigProposal; error?: McpValidationError };
  };
  "mcp.proposeRemove": { req: { name: string; scope: McpScope }; res: { proposal: ConfigProposal } };
  /** `cwd: "~"` for a user-level server whose `packageRunner` is `fixable`. */
  "mcp.proposeHomeCwd": { req: { name: string }; res: { proposal: ConfigProposal } };
  "mcp.proposeExposure": {
    req: {
      name: string;
      scope: McpScope;
      exposure?: McpExposure;
      toolExposure?: Record<string, McpExposure>;
      enabled?: boolean;
    };
    res: { proposal: ConfigProposal };
  };
  "mcp.scanImports": { req: Record<string, never>; res: { candidates: McpImportCandidate[] } };
  "mcp.proposeImport": {
    req: { candidateId: string; names: string[]; scope: McpScope; urlOverrides?: Record<string, string> };
    res: { proposal?: ConfigProposal; errors: McpValidationError[] };
  };
  "mcp.proposePreset": {
    /**
     * `keys`: values for the preset's required variables (for example `BRAVE_API_KEY`). The entry refers to them
     * as `${NAME}`; the values go to SecretStorage only when the proposal is applied, never into the file.
     */
    req: { presetId: string; keys?: Record<string, string> };
    res: { proposal: ConfigProposal };
  };
  "mcp.login": { req: { name: string }; res: { started: boolean } };
  "mcp.logout": { req: { name: string }; res: Record<string, never> };
  /**
   * Stores a value for an environment variable that configured servers refer to (`McpServerVM.missingEnv`,
   * `McpPresetVM.missingEnv`) in SecretStorage. Pi Atelier passes it to the Pi processes it starts.
   */
  "mcp.setSecret": { req: { variable: string; value: string }; res: Record<string, never> };

  // Proposals
  "proposal.apply": { req: { proposalId: string }; res: { result: ApplyResult } };
  "proposal.discard": { req: { proposalId: string }; res: Record<string, never> };
  /**
   * Discards every pending proposal after the host's modal confirmation. `drafts`: how many edits the view holds
   * (counted in the question; the view drops them when this succeeds). Fails with `cancelled` when declined.
   */
  "proposal.discardAll": { req: { drafts?: number }; res: Record<string, never> };
  /** Open the proposal as a native diff editor. */
  "proposal.openDiff": { req: { proposalId: string }; res: Record<string, never> };

  // Web (VS Code settings and SecretStorage: no Pi files involved)
  "web.update": {
    req: {
      enabled?: boolean;
      provider?: WebProviderId;
      braveMode?: BraveMode;
      searxngUrl?: string;
      allowLocalFetch?: LocalFetchPolicy;
      allowedDomains?: string[];
    };
    res: Record<string, never>;
  };
  /** The key goes webview → host only, straight into SecretStorage. */
  "web.setKey": { req: { provider: WebProviderId; key: string }; res: Record<string, never> };
  "web.clearKey": { req: { provider: WebProviderId }; res: Record<string, never> };
  "web.test": { req: { provider: WebProviderId }; res: { result: WebTestResult } };

  // Permissions
  "permissions.setDefaultMode": { req: { mode: PermissionMode }; res: Record<string, never> };
  "permissions.removeRule": { req: { id: string }; res: Record<string, never> };
  "permissions.setProtectedPaths": { req: { globs: string[] }; res: Record<string, never> };
  "permissions.update": {
    req: { openDiffInEditor?: PermissionsTab["openDiffInEditor"]; notifyWhenHidden?: boolean };
    res: Record<string, never>;
  };

  // Advanced
  "advanced.update": {
    req: {
      piPath?: string;
      extraArgs?: string[];
      checkpointsEnabled?: boolean;
      guardEnabled?: boolean;
      guardCapTokens?: number | null;
    };
    res: Record<string, never>;
  };
  "advanced.clearCheckpoints": { req: Record<string, never>; res: { bytesFreed: number } };

  // Misc
  "file.open": { req: { kind: ConfigFileKind }; res: Record<string, never> };
  "logs.show": { req: Record<string, never>; res: Record<string, never> };
  "tab.select": { req: { tab: SettingsTab }; res: Record<string, never> };
  /** Opens VS Code's settings editor at one `piAtelier.*` setting (machine-scoped ones are edited there). */
  "settings.openVsCode": { req: { key: string }; res: Record<string, never> };
}

export type SettingsIntentName = keyof SettingsIntentMap;
export type SettingsIntentRequest<K extends SettingsIntentName> = SettingsIntentMap[K]["req"];
export type SettingsIntentResponse<K extends SettingsIntentName> = SettingsIntentMap[K]["res"];

/** A failed intent. `code` is stable and localized by the webview; `message` is detail for logs. */
export interface SettingsError {
  code:
    | "pi-not-found"
    | "untrusted-workspace"
    | "file-parse-error"
    | "not-found"
    | "invalid-input"
    | "read-only"
    | "busy"
    | "timeout"
    /** The user declined the confirmation the host asked for (security audit B-7). */
    | "cancelled"
    | "internal";
  message?: string;
}

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

/** Webview → host. */
export type SettingsWebMsg =
  /** Sent once the webview can render. The host answers with a snapshot. */
  | { type: "ready"; schema: typeof SETTINGS_SCHEMA }
  | {
      [K in SettingsIntentName]: { type: "intent"; reqId: string; name: K; payload: SettingsIntentRequest<K> };
    }[SettingsIntentName];

/** Host → webview. */
export type SettingsHostMsg =
  | { type: "snapshot"; snapshot: SettingsSnapshot }
  /** Shallow replacement of top-level snapshot keys. `rev` is the revision after applying it. */
  | { type: "patch"; rev: number; patch: Partial<Omit<SettingsSnapshot, "schema" | "rev">> }
  | {
      [K in SettingsIntentName]: { type: "reply"; reqId: string; name: K; ok: true; data: SettingsIntentResponse<K> };
    }[SettingsIntentName]
  | { type: "reply"; reqId: string; name: SettingsIntentName; ok: false; error: SettingsError }
  /** Ask the webview to show a tab (for example from the "Manage MCP servers" command). */
  | { type: "reveal"; tab: SettingsTab };

/** Apply a `patch` message. A revision that does not follow the current one means: ask for a snapshot. */
export function applySettingsPatch(
  snapshot: SettingsSnapshot,
  message: Extract<SettingsHostMsg, { type: "patch" }>,
): SettingsSnapshot | undefined {
  if (message.rev !== snapshot.rev + 1) return undefined;
  return { ...snapshot, ...message.patch, rev: message.rev };
}
